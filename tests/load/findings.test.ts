/**
 * Regression tests for defects the load harness ran into, each a minimal deterministic
 * reproduction. Six tests that run identically in both modes. Witness suppression and the
 * in-process gate in the harness are simulation controls.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  AesGcmPayloadCipher,
  ConditionalObjectStore,
  PreconditionFailedError,
  RecoveryFailClosedError,
  StoredObject,
  TwoPhaseLedger,
} from "../../src/ledger/wal.js";
import {
  ChaosObjectStore,
  ChaosWitnessStore,
  InjectedFault,
  TOKENS,
  auditLedger,
  drillEvidence,
  makeApproval,
  makeWorld,
} from "../chaos/support/index.js";
import { LoadConfig, runLoad } from "./harness.js";
import { PlaintextTestCipher } from "../chaos/support/plaintext-cipher.js";
import { keepCapabilities } from "../chaos/support/stores.js";

const fixtureCipher = () =>
  new AesGcmPayloadCipher(createHash("sha256").update("rapt-load-findings-fixture").digest(), "staging");

/** Passes every call through, after giving the test a chance to hold it at a chosen point. */
class PausingStore implements ConditionalObjectStore {
  constructor(
    private readonly inner: ConditionalObjectStore,
    private readonly before: (op: string, key: string) => Promise<void> | void,
  ) {
    keepCapabilities(this, inner, (name, args, call) => {
      if (name !== "listObjects") return call();
      return Promise.resolve(before("list", String(args[0]))).then(call);
    });
  }
  async get(key: string): Promise<StoredObject | null> {
    await this.before("get", key);
    return this.inner.get(key);
  }
  async list(prefix: string): Promise<string[]> {
    await this.before("list", prefix);
    return this.inner.list(prefix);
  }
  async putIfAbsent(key: string, body: string): Promise<StoredObject> {
    await this.before("putIfAbsent", key);
    return this.inner.putIfAbsent(key, body);
  }
  async putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject> {
    await this.before("putIfMatch", key);
    return this.inner.putIfMatch(key, body, expectedEtag);
  }
  async deleteIfMatch(key: string, expectedEtag: string): Promise<void> {
    await this.before("deleteIfMatch", key);
    return this.inner.deleteIfMatch(key, expectedEtag);
  }
}

// F1: two concurrent proposeGrant calls for one op_id. Matching calls reuse one PROPOSE.
async function duplicatePropose() {
  const store = new ChaosObjectStore();
  const witness = new ChaosWitnessStore();
  const ledger = new TwoPhaseLedger(store, witness, { cipher: fixtureCipher() });
  const args = {
    epoch: 1,
    op_id: "op-f1",
    op_type: "CREDENTIAL_MAPPED" as const,
    payload: { credential_hash: "synthetic-hash-f1" },
  };
  const calls = await Promise.allSettled([ledger.proposeGrant(args), ledger.proposeGrant(args)]);
  const audit = await auditLedger(store, await witness.peekHead());
  return { ledger, calls, audit };
}

// F2: a reconciler runs between a committer's decision write and its Log A append. Only one
// COMMIT is sequenced.
async function reconcileDuringCommit() {
  const store = new ChaosObjectStore();
  const witness = new ChaosWitnessStore();
  const cipher = fixtureCipher();
  let decisionWritten = false;
  let reached: () => void = () => undefined;
  let release: () => void = () => undefined;
  const atAppend = new Promise<void>((resolve) => (reached = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const committerStore = new PausingStore(store, async (op, key) => {
    if (op === "putIfAbsent" && key.startsWith("decisions/")) decisionWritten = true;
    else if (decisionWritten && op === "putIfAbsent" && key.startsWith("log/seq-")) {
      reached();
      await gate; // the committer is now between its mutex write and its Log A append
    }
  });
  const committer = new TwoPhaseLedger(committerStore, witness, { cipher });
  const reconciler = new TwoPhaseLedger(store, witness, { cipher });

  const prop = await committer.proposeGrant({
    epoch: 1,
    op_id: "op-f2",
    op_type: "CREDENTIAL_MAPPED",
    payload: { credential_hash: "synthetic-hash-f2" },
  });
  const commit = committer.commitGrant({ epoch: 1, op_id: "op-f2", ref_seq: prop.entry.seq });
  await atAppend;
  const reconciled = await reconciler.reconcilePendingDecisions(1);
  release();
  await commit;
  const audit = await auditLedger(store, await witness.peekHead());
  return { reconciler, reconciled, audit };
}

// F3: proposeGrant is retried after its Log A append failed. An identical payload blob is
// reused. With AES-GCM the retry writes a new blob and leaves the first one unreferenced.
async function failedFirstAppend(cipher: AesGcmPayloadCipher | PlaintextTestCipher) {
  const world = makeWorld({ cipher });
  const args = {
    epoch: 1,
    op_id: "op-f3",
    op_type: "CREDENTIAL_MAPPED" as const,
    payload: { credential_hash: "synthetic-hash-f3" },
  };
  world.logA.inject({
    op: "putIfAbsent",
    keyPrefix: "log/seq-",
    when: "before",
    error: () => new InjectedFault("transient provider error"),
  });
  await expect(world.ledger.proposeGrant(args)).rejects.toThrow("transient provider error");
  expect(await world.ledger.findProposalForOp("op-f3")).toBeNull();
  return { world, retry: () => world.ledger.proposeGrant(args) };
}

// F4, fixed on main: a takeover that lost the Witness B write for its EPOCH_INCREMENT keeps the
// original intent in the shell lease, so a later takeover can finish.
async function takeoverThatLostItsEpochWitness() {
  const world = makeWorld();
  const takeover = () =>
    world.coordinator.recoverOrEmergencyRollback({
      newHolderId: "takeover-f4",
      newTokenId: "takeover",
      newToken: TOKENS.takeover,
      rollbackTargetDeploymentId: "dpl-A",
      rollbackTargetShellVersion: "1.0.0",
      primaryDbRecovered: true,
      primary: world.primary,
      activeEditionMinShellVersions: ["1.0.0"],
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    });

  // A publication dies holding the lease: Witness B drops the PROPOSE head.
  world.witness.failNextCommits(1);
  await expect(
    world.coordinator.executeForwardPublication({
      holderId: "release-f4",
      tokenId: "release",
      token: TOKENS.release,
      opId: "publish-f4",
      intentId: "intent-f4",
      approval: makeApproval({
        edition_id: "edition-f4",
        deployment_id: "dpl-B",
        issued_at: world.clock.now().toISOString(),
      }),
      minShellVersion: "1.0.0",
      publicationRev: 1,
      primary: world.primary,
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    }),
  ).rejects.toThrow("Witness B commit lost");
  expect(await world.coordinator.readLease()).not.toBeNull();

  // First takeover: Witness B drops exactly the EPOCH_INCREMENT head.
  const markPendingDurable = world.primary.markPendingDurable.bind(world.primary);
  world.primary.markPendingDurable = async (opType, payload) => {
    if (opType === "EPOCH_INCREMENT") world.witness.failNextCommits(1);
    return markPendingDurable(opType, payload);
  };
  await expect(takeover()).rejects.toThrow(/NOT confirmed by Witness B/);
  world.primary.markPendingDurable = markPendingDurable;

  // Witness B is healthy again from here on.
  return { world, takeover };
}

/** The harness's own takeover path with Witness B faults left on. Concurrency 1: fully ordered. */
const failingTakeoverDay: Partial<LoadConfig> = {
  customers: 40,
  seed: 4242,
  concurrency: 1,
  witnessFaultRate: 0,
  publications: 3,
  raceWithdrawRate: 0,
  lateEditionWithdrawalRate: 0,
  reconcileEvery: 0,
  checkpointEvery: 0,
  sampleEvery: 0,
  takeoverWitnessFaults: true,
};

describe("findings from the load harness (src defects, minimal reproductions)", () => {
  it("F1: concurrent duplicate proposeGrant for one op_id yields exactly one PROPOSE", async () => {
      const { ledger, calls, audit } = await duplicatePropose();
      expect(calls.map((c) => c.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(audit.proposals).toBe(1);
      await ledger.reconstruct();
    });

  it("F2: a reconciler overlapping an in-flight commitGrant does not duplicate its COMMIT", async () => {
      const { reconciler, audit } = await reconcileDuringCommit();
      expect(audit.commits).toBe(1);
      expect(audit.duplicateCommits).toEqual([]);
      await reconciler.reconstruct();
    });

  it("F3: proposeGrant can be retried after its Log A append failed (deterministic cipher)", async () => {
      const { world, retry } = await failedFirstAppend(new PlaintextTestCipher());
      await retry();
      expect((await auditLedger(world.logA, await world.witness.peekHead())).proposals).toBe(1);
    });

  it("F3 does not affect AES-GCM: the retry appends one PROPOSE and leaks one payload blob", async () => {
    const { world, retry } = await failedFirstAppend(fixtureCipher());
    await retry();
    expect((await auditLedger(world.logA, await world.witness.peekHead())).proposals).toBe(1);
    expect(await world.logA.keys("payloads/op-f3-")).toHaveLength(2);
  });

  it("F4: a takeover that lost its EPOCH_INCREMENT witness can be retried", async () => {
    const { takeover } = await takeoverThatLostItsEpochWitness();
    expect((await takeover()).status).toBe("rolled_back");
  });

  it("F4 under load: a takeover with Witness B faults on recovers the shell lease", async () => {
    const report = await runLoad(failingTakeoverDay);
    expect(report.violations).toEqual([]);
    expect(report.counts.publicationsEmergencyRolledBack).toBeGreaterThan(0);
    expect(report.counts.publicationsSkipped).toBe(0);
  }, 120_000);
});

drillEvidence("load-findings", () => ({ simulated: true }));
