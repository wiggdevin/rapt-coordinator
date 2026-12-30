/**
 * Defects in src/ that the load harness ran into, each reduced to a minimal deterministic
 * reproduction. Every test asserts the CORRECT behaviour and is marked `it.fails`, so the suite
 * stays green today and turns red the moment a defect is fixed (then delete the `.fails`).
 *
 * The harness works around F1, F2 and F4 only in ways a production caller could; see README.md.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  AesGcmPayloadCipher,
  ConditionalObjectStore,
  StoredObject,
  TwoPhaseLedger,
} from "../../src/ledger/wal.js";
import {
  ChaosObjectStore,
  ChaosWitnessStore,
  InjectedFault,
  TOKENS,
  auditLedger,
  makeApproval,
  makeWorld,
} from "../chaos/support/index.js";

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

describe("findings from the load harness (src defects, minimal reproductions)", () => {
  // FINDING: F1. proposeGrant is check-then-append with no mutex. Two concurrent calls for the
  // same op_id (a client retry, a double click, two workers picking up one job) both pass
  // findProposalForOp() and both append a PROPOSE. From then on reconstruct() throws
  // RecoveryFailClosedError("Duplicate PROPOSE for op_id ...") on every call, for the whole
  // ledger, permanently: no API removes or supersedes the second PROPOSE. With the production
  // AES-GCM cipher (random IV) nothing stops it. With the plaintext test cipher the second
  // caller happens to collide on the payload blob key instead, which hides the race.
  // No seed or interleaving is needed: two plain concurrent calls are enough.
  it.fails("F1: concurrent duplicate proposeGrant for one op_id yields exactly one PROPOSE", async () => {
    const store = new ChaosObjectStore();
    const witness = new ChaosWitnessStore();
    const ledger = new TwoPhaseLedger(store, witness, { cipher: fixtureCipher() });
    const args = {
      epoch: 1,
      op_id: "op-f1",
      op_type: "CREDENTIAL_MAPPED" as const,
      payload: { credential_hash: "synthetic-hash-f1" },
    };

    await Promise.allSettled([ledger.proposeGrant(args), ledger.proposeGrant(args)]);

    const audit = auditLedger(store, witness.peekHead());
    expect(audit.duplicateProposals).toEqual([]); // actual: ["op-f1"]
    await ledger.reconstruct(); // actual: rejects, the ledger is bricked fail-closed
  });

  // FINDING: F2. reconcilePendingDecisions treats every decisions/<op>.json without a sequenced
  // entry as orphaned. A healthy commitGrant (or abortGrant) is in exactly that state between
  // its mutex write and its Log A append. If the reconciler runs in that window it appends the
  // COMMIT, and then the committer appends its own: two sequenced COMMITs for one op_id, and
  // reconstruct() throws RecoveryFailClosedError("Duplicate sequenced decision ...") forever.
  // The reconcile lock only excludes other reconcilers, not in-flight committers, and
  // recoverOrEmergencyRollback calls the reconciler too. src offers no cross-process way to
  // exclude them (no decision age threshold, no shared lock), so the harness runs the
  // reconciler only while no commitGrant/abortGrant is in flight.
  it.fails("F2: a reconciler overlapping an in-flight commitGrant does not duplicate its COMMIT", async () => {
    const store = new ChaosObjectStore();
    const witness = new ChaosWitnessStore();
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
    const committer = new TwoPhaseLedger(committerStore, witness);
    const reconciler = new TwoPhaseLedger(store, witness);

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

    expect(reconciled.drivenCommits).toEqual(["op-f2"]); // the reconciler did act on a live commit
    const audit = auditLedger(store, witness.peekHead());
    expect(audit.duplicateCommits).toEqual([]); // actual: ["op-f2"]
    await reconciler.reconstruct(); // actual: rejects, the ledger is bricked fail-closed
  });

  // FINDING: F3. With a deterministic payload cipher (PlaintextTestCipher, which is also what
  // TwoPhaseLedger silently uses when no cipher is configured) proposeGrant cannot be retried.
  // It writes payloads/<op>-<sha>.json before appending to Log A. If the append then fails
  // (a transient provider error, or simply losing maxAppendRetries rounds of sequence
  // contention under load), the retry computes the same blob key and dies on
  // "Object already exists: payloads/..." every time. No PROPOSE exists, so findProposalForOp
  // gives the caller nothing to resume from, and no API deletes the blob: the op_id is dead.
  // The harness uses AesGcmPayloadCipher, where a retry leaks an unreferenced blob instead.
  it.fails("F3: proposeGrant can be retried after its Log A append failed", async () => {
    const world = makeWorld();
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
    const first = await world.ledger.proposeGrant(args).then(
      () => "appended",
      () => "failed",
    );
    expect(first).toBe("failed");
    expect(await world.ledger.findProposalForOp("op-f3")).toBeNull();

    await world.ledger.proposeGrant(args); // actual: rejects with a 412 on the payload blob, forever
  });

  // FINDING: F4. recoverOrEmergencyRollback replaces the shell lease with the ROLLBACK intent
  // (step 6) before it appends EPOCH_INCREMENT. If Witness B misses that one write it throws
  // SettlementFreezeError and keeps the lease, as designed. But the lease now names a rollback
  // that was never sent to Vercel, and every later takeover starts by waiting for that intent
  // to settle positively, which can never happen: "did not settle within 10 polls", forever.
  // One Witness B hiccup at the wrong moment leaves the shell coordinator with no API-level
  // way out (the lease object has to be edited by hand). The EPOCH_INCREMENT is also already in
  // Log A, so the epoch has moved although the rollback did not happen. The harness therefore
  // runs takeovers with Witness B faults suppressed and all ledger writers quiesced.
  it.fails("F4: a takeover that lost its EPOCH_INCREMENT witness can be retried", async () => {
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
    const publication = await world.coordinator
      .executeForwardPublication({
        holderId: "release-f4",
        tokenId: "release",
        token: TOKENS.release,
        opId: "publish-f4",
        intentId: "intent-f4",
        approval: makeApproval({ edition_id: "edition-f4", deployment_id: "dpl-B" }),
        minShellVersion: "1.0.0",
        publicationRev: 1,
        primary: world.primary,
        pollIntervalMs: 0,
        retryBackoffMs: 0,
      })
      .then(
        () => "live",
        () => "died",
      );
    expect(publication).toBe("died");
    expect(await world.coordinator.readLease()).not.toBeNull();

    // First takeover: Witness B drops exactly the EPOCH_INCREMENT head.
    const markPendingDurable = world.primary.markPendingDurable.bind(world.primary);
    world.primary.markPendingDurable = async (opType, payload) => {
      if (opType === "EPOCH_INCREMENT") world.witness.failNextCommits(1);
      return markPendingDurable(opType, payload);
    };
    const firstTakeover = await takeover().then(
      (r) => r.status,
      (err: Error) => err.name,
    );
    expect(firstTakeover).toBe("SettlementFreezeError");
    world.primary.markPendingDurable = markPendingDurable;

    // Witness B is healthy again. The retried takeover should now finish the rollback.
    const second = await takeover(); // actual: rejects with SettlementFreezeError, on every retry
    expect(second.status).toBe("rolled_back");
  });
});
