/**
 * Defects in src/ that the load harness ran into, each reduced to a minimal deterministic
 * reproduction and registered with unresolved(): the normal run asserts today's behaviour
 * precisely, the deployment gate (RAPT_LIVE_STAGING=1) asserts the required guarantee.
 *
 * The harness works around F1, F2 and F4 only in ways a production caller could; see README.md.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  AesGcmPayloadCipher,
  ConditionalObjectStore,
  PlaintextTestCipher,
  PreconditionFailedError,
  RecoveryFailClosedError,
  StoredObject,
  TwoPhaseLedger,
} from "../../src/ledger/wal.js";
import { SettlementFreezeError } from "../../src/coordinator/vercel.js";
import {
  ChaosObjectStore,
  ChaosWitnessStore,
  InjectedFault,
  TOKENS,
  auditLedger,
  drillEvidence,
  makeApproval,
  makeWorld,
  unresolved,
} from "../chaos/support/index.js";
import { LoadConfig, runLoad } from "./harness.js";

const fixtureCipher = () =>
  new AesGcmPayloadCipher(createHash("sha256").update("rapt-load-findings-fixture").digest());

/** Passes every call through, after giving the test a chance to hold it at a chosen point. */
class PausingStore implements ConditionalObjectStore {
  constructor(
    private readonly inner: ConditionalObjectStore,
    private readonly before: (op: string, key: string) => Promise<void> | void,
  ) {}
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

// FINDING: F1. proposeGrant is check-then-append with no mutex. Two concurrent calls for the
// same op_id (a client retry, a double click, two workers picking up one job) both pass
// findProposalForOp() and both append a PROPOSE. From then on reconstruct() throws for the
// whole ledger, permanently: no API removes or supersedes the second PROPOSE. With the AES-GCM
// cipher (random IV) nothing stops it. With the plaintext test cipher the second caller happens
// to collide on the payload blob key instead, which hides the race.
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

// FINDING: F2. reconcilePendingDecisions treats every decisions/<op>.json without a sequenced
// entry as orphaned. A healthy commitGrant (or abortGrant) is in exactly that state between
// its mutex write and its Log A append. If the reconciler runs in that window it appends the
// COMMIT, and then the committer appends its own: two sequenced COMMITs for one op_id, and
// reconstruct() throws forever. The reconcile lock only excludes other reconcilers, not
// in-flight committers, and recoverOrEmergencyRollback calls the reconciler too.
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
    else if (decisionWritten && op === "list" && key === "log/seq-") {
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

// FINDING: F3. With a deterministic payload cipher (PlaintextTestCipher, which is also what
// TwoPhaseLedger silently uses when no cipher is configured) proposeGrant cannot be retried.
// It writes payloads/<op>-<sha>.json before appending to Log A. If the append then fails, the
// retry computes the same blob key and dies on the existing blob every time. No PROPOSE exists,
// so findProposalForOp gives the caller nothing to resume from, and no API deletes the blob.
// With AES-GCM a retry leaks an unreferenced blob instead.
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

// FINDING: F4. recoverOrEmergencyRollback replaces the shell lease with the ROLLBACK intent
// before it appends EPOCH_INCREMENT. If Witness B misses that one write it throws
// SettlementFreezeError and keeps the lease, as designed. But the lease now names a rollback
// that was never sent to Vercel, and every later takeover starts by waiting for that intent to
// settle, which can never happen. The EPOCH_INCREMENT is also already in Log A, so the epoch has
// moved although the rollback did not happen.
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
  unresolved({
    guarantee: "F1: concurrent duplicate proposeGrant for one op_id yields exactly one PROPOSE",
    today: "F1: concurrent duplicate proposeGrant appends two PROPOSEs and bricks reconstruct()",
    holds: async () => {
      const { ledger, audit } = await duplicatePropose();
      expect(audit.duplicateProposals).toEqual([]);
      await ledger.reconstruct();
    },
    observed: async () => {
      const { ledger, calls, audit } = await duplicatePropose();
      expect(calls.map((c) => c.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(audit.duplicateProposals).toEqual(["op-f1"]);
      const rebuilt = ledger.reconstruct();
      await expect(rebuilt).rejects.toThrow(RecoveryFailClosedError);
      await expect(rebuilt).rejects.toThrow(/Duplicate PROPOSE for op_id op-f1/);
    },
  });

  unresolved({
    guarantee: "F2: a reconciler overlapping an in-flight commitGrant does not duplicate its COMMIT",
    today: "F2: a reconciler overlapping commitGrant appends a second COMMIT and bricks reconstruct()",
    holds: async () => {
      const { reconciler, audit } = await reconcileDuringCommit();
      expect(audit.duplicateCommits).toEqual([]);
      await reconciler.reconstruct();
    },
    observed: async () => {
      const { reconciler, reconciled, audit } = await reconcileDuringCommit();
      expect(reconciled.drivenCommits).toEqual(["op-f2"]);
      expect(audit.duplicateCommits).toEqual(["op-f2"]);
      const rebuilt = reconciler.reconstruct();
      await expect(rebuilt).rejects.toThrow(RecoveryFailClosedError);
      await expect(rebuilt).rejects.toThrow(/Duplicate sequenced decision for op_id op-f2/);
    },
  });

  unresolved({
    guarantee: "F3: proposeGrant can be retried after its Log A append failed (deterministic cipher)",
    today: "F3: with a deterministic cipher every retry dies on the payload blob left behind",
    holds: async () => {
      const { world, retry } = await failedFirstAppend(new PlaintextTestCipher());
      await retry();
      expect((await auditLedger(world.logA, await world.witness.peekHead())).proposals).toBe(1);
    },
    observed: async () => {
      const { world, retry } = await failedFirstAppend(new PlaintextTestCipher());
      for (let i = 0; i < 2; i++) {
        const again = retry();
        await expect(again).rejects.toThrow(PreconditionFailedError);
        await expect(again).rejects.toThrow(/payloads\/op-f3-/);
      }
      expect(await world.ledger.findProposalForOp("op-f3")).toBeNull();
    },
  });

  it("F3 does not affect AES-GCM: the retry appends one PROPOSE and leaks one payload blob", async () => {
    const { world, retry } = await failedFirstAppend(fixtureCipher());
    await retry();
    expect((await auditLedger(world.logA, await world.witness.peekHead())).proposals).toBe(1);
    expect(await world.logA.keys("payloads/op-f3-")).toHaveLength(2);
  });

  unresolved({
    guarantee: "F4: a takeover that lost its EPOCH_INCREMENT witness can be retried",
    today: "F4: every retry of that takeover freezes on a rollback that was never sent",
    holds: async () => {
      const { takeover } = await takeoverThatLostItsEpochWitness();
      expect((await takeover()).status).toBe("rolled_back");
    },
    observed: async () => {
      const { world, takeover } = await takeoverThatLostItsEpochWitness();
      for (let i = 0; i < 2; i++) {
        const retried = takeover();
        await expect(retried).rejects.toThrow(SettlementFreezeError);
        await expect(retried).rejects.toThrow(/did not settle within 10 polls/);
      }
      expect((await world.coordinator.readLease())?.lease.intent.action).toBe("ROLLBACK");
      expect(world.vercel.mutationCalls().filter((c) => c.method === "rollback")).toEqual([]);
    },
  });

  unresolved(
    {
      guarantee: "F4 under load: a takeover with Witness B faults on recovers the shell lease",
      today: "F4 under load: one lost EPOCH_INCREMENT witness leaves the shell lease stuck for the day",
      holds: async () => {
        const report = await runLoad(failingTakeoverDay);
        expect(report.violations).toEqual([]);
        expect(report.counts.publicationsEmergencyRolledBack).toBeGreaterThan(0);
        expect(report.counts.publicationsSkipped).toBe(0);
      },
      observed: async () => {
        const report = await runLoad(failingTakeoverDay);
        expect([...report.violations].sort()).toEqual([
          expect.stringMatching(
            /^callerRecoverable: shell lease for edition-load-0 could not be recovered: SettlementFreezeError: .* did not settle within 10 polls/,
          ),
          "restrictionsFinalized: EPOCH_INCREMENT:2 still PENDING_DURABLE before the primary was destroyed",
        ]);
        expect(report.counts.publicationsEmergencyRolledBack).toBe(0);
        expect(report.counts.publicationsSkipped).toBe(2);
      },
    },
    120_000,
  );
});

drillEvidence("load-findings", () => ({ simulated: true }));
