import { PlaintextTestCipher } from "./storage/plaintext.js";
import { fakeStores } from "./storage/fakes.js";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AesGcmPayloadCipher,
  InMemoryObjectStore, ReconcileBusyError,
  InMemoryWitnessStore,
  PreconditionFailedError,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  sha256Hex,
} from "../src/ledger/wal.js";

function memoryStores() {
  const logA = new InMemoryObjectStore();
  const witnessB = new InMemoryWitnessStore();
  return {
    logA, witnessB,
    outage: (enabled: boolean) => { witnessB.unavailable = enabled; },
    remove: (key: string) => logA._chaosDelete(key),
  };
}

describe.each([
  { name: "memory", stores: memoryStores },
  { name: "R2 + B2", stores: () => fakeStores("drill/") },
])("TwoPhaseLedger — $name", ({ stores }) => {
  it("prevents aborted reinstatement resurrection under advancing witness (100 WITHDRAW X -> 101 PROPOSE+ABORT REINSTATE X -> 102 WITHDRAW Y)", async () => {
    const { logA, witnessB } = stores();
    const pendingHookCalls: string[] = [];
    const ledger = new TwoPhaseLedger(logA, witnessB, {
      cipher: new AesGcmPayloadCipher(randomBytes(32), "staging"),
      primaryHook: {
        async markPendingDurable(opType) {
          pendingHookCalls.push(`pending:${opType}`);
        },
        async finalizeRestriction(opType, _p, seq) {
          pendingHookCalls.push(`final:${opType}:${seq}`);
        },
      },
    });

    // seq 1: Withdraw X (dual-durable, PENDING_DURABLE invoked first)
    const wX = await ledger.recordRestriction({
      epoch: 1,
      op_id: "op-withdraw-x",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "date-book-v1" },
    });
    expect(wX.witnessed).toBe(true);
    expect(pendingHookCalls).toEqual(["pending:WITHDRAW_EDITION", "final:WITHDRAW_EDITION:1"]);

    // seq 2: PROPOSE Reinstate X -> explicitly aborted (seq 3)
    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-reinstate-x",
      op_type: "REINSTATE_EDITION",
      payload: { edition_id: "date-book-v1" },
    });
    await ledger.abortGrant({ epoch: 1, op_id: "op-reinstate-x", ref_seq: prop.entry.seq });

    // Also test a dangling unwitnessed/uncommitted PROPOSE under advancing witness!
    await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-reinstate-x-dangling",
      op_type: "REINSTATE_EDITION",
      payload: { edition_id: "date-book-v1" },
    });

    // Withdraw Y advances Witness B head past both proposals!
    const wY = await ledger.recordRestriction({
      epoch: 1,
      op_id: "op-withdraw-y",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "paper-garden-v1" },
    });
    expect(wY.witnessed).toBe(true);

    // Destroy primary DB -> reconstruct strictly from encrypted Log A + Witness B
    const state = await ledger.reconstruct();
    expect(state.withdrawnEditions.has("date-book-v1")).toBe(true); // X MUST STAY WITHDRAWN!
    expect(state.withdrawnEditions.has("paper-garden-v1")).toBe(true);
  });

  it("enforces mutually exclusive atomic decisions/<op_id>.json and repairs orphaned decisions", async () => {
    const { logA, witnessB } = stores();
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher() });

    // Pre-PROPOSE ABORT using ref_intent_id
    await ledger.abortGrant({
      epoch: 1,
      op_id: "op-pub-42",
      ref_intent_id: "intent-42",
    });

    // Delayed zombie COMMIT -> rejected with 412
    await expect(
      ledger.writeAtomicDecision({ op_id: "op-pub-42", decision: "COMMIT", ref_seq: 1 }),
    ).rejects.toBeInstanceOf(PreconditionFailedError);

    // Simulate crash AFTER atomic COMMIT mutex wrote to decisions/ but BEFORE sequenced Log A entry appended!
    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-orphan-commit",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "date-book-v1",
        bundle_sha256: sha256Hex("bundle-orphan"),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 1,
        approval_id: "appr-orphan",
      },
    });
    await ledger.writeAtomicDecision({
      op_id: "op-orphan-commit",
      decision: "COMMIT",
      ref_seq: prop.entry.seq,
    });

    const beforeRepair = await ledger.reconstruct();
    expect(beforeRepair.orphanedDecisions.has("op-orphan-commit")).toBe(true);
    expect(beforeRepair.pendingLogACommits.has("op-orphan-commit")).toBe(true);

    // Recovery repairs orphaned atomic decision into sequenced Log A + Witness B!
    const repaired = await ledger.reconcilePendingDecisions(1);
    expect(repaired.drivenCommits).toEqual(["op-orphan-commit"]);
    const afterRepair = await ledger.reconstruct();
    expect(afterRepair.orphanedDecisions.size).toBe(0);
    expect(afterRepair.editions.get("date-book-v1")?.approval_id).toBe("appr-orphan");
    expect(afterRepair.consumedApprovals.has("appr-orphan")).toBe(true);
  });

  it("writes and hydrates from encrypted Baseline Checkpoint + post-checkpoint batches/mappings/pointers", async () => {
    const { logA, witnessB } = stores();
    const cipher = new AesGcmPayloadCipher(randomBytes(32), "staging");
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });

    const b1 = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-batch-1",
      op_type: "BATCH_MINTED",
      payload: { batch_id: "val-2027-01", edition_id: "date-book-v1", kid: "k1", count: 500 },
    });
    await ledger.commitGrant({ epoch: 1, op_id: "op-batch-1", ref_seq: b1.entry.seq });
    await ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-1",
      op_type: "WITHDRAW_COPY",
      payload: { copy_id: "copy-001" },
    });

    // Anchor Baseline Checkpoint
    const cp = await ledger.writeBaselineCheckpoint(1, "op-checkpoint-1");
    expect(cp.snapshot.withdrawnCopies).toEqual(["copy-001"]);

    // Post-checkpoint credential mapping
    const c1 = await ledger.proposeGrant({
      epoch: 2,
      op_id: "op-cred-1",
      op_type: "CREDENTIAL_MAPPED",
      payload: { credential_hash: sha256Hex("hmac-card-1"), edition_id: "date-book-v1", batch_id: "val-2027-01" },
    });
    await ledger.commitGrant({ epoch: 2, op_id: "op-cred-1", ref_seq: c1.entry.seq });

    const state = await ledger.reconstruct();
    expect(state.withdrawnCopies.has("copy-001")).toBe(true);
    expect(state.batches.get("val-2027-01")).toMatchObject({ count: 500 });
    expect(state.credentialMappings.get(sha256Hex("hmac-card-1"))).toMatchObject({ edition_id: "date-book-v1" });
  });

  it("rejects invalid restriction payloads and fails closed on truncated Log A or unreachable Witness B", async () => {
    const { logA, witnessB, outage, remove } = stores();
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher() });

    await expect(
      ledger.recordRestriction({
        epoch: 1,
        op_id: "op-bad-wd",
        op_type: "WITHDRAW_EDITION",
        payload: {}, // missing edition_id!
      }),
    ).rejects.toThrow();

    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-ptr-fail",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "santa-v1",
        bundle_sha256: sha256Hex("bundle-santa"),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 1,
      },
    });
    await ledger.commitGrant({ epoch: 1, op_id: "op-ptr-fail", ref_seq: prop.entry.seq });

    outage(true);
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    outage(false);

    remove("log/seq-000000000002.json");
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
  });

  it("prevents concurrent reconcilers from appending duplicate COMMITs and rejects duplicate sequenced decisions", async () => {
    const { logA, witnessB } = stores();
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher() });

    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-concurrent-recon",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "date-book-v1",
        bundle_sha256: sha256Hex("bundle-conc"),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 1,
        approval_id: "appr-conc",
      },
    });
    await ledger.writeAtomicDecision({
      op_id: "op-concurrent-recon",
      decision: "COMMIT",
      ref_seq: prop.entry.seq,
    });

    // Fire two concurrent reconciliations — mutex ensures only ONE appends the sequenced COMMIT
    const results = await Promise.allSettled([
      ledger.reconcilePendingDecisions(1),
      ledger.reconcilePendingDecisions(1),
    ]);
    const winners = results.filter((r) => r.status === "fulfilled");
    const busy = results.filter((r) => r.status === "rejected");
    expect(busy).toHaveLength(1);
    expect(busy[0]!.reason).toBeInstanceOf(ReconcileBusyError);
    const totalDriven = winners[0]!.value.drivenCommits.length;
    expect(totalDriven).toBe(1);

    const state = await ledger.reconstruct();
    expect(state.editions.get("date-book-v1")?.approval_id).toBe("appr-conc");
    expect(state.logASeq).toBe(2); // 1 PROPOSE + 1 COMMIT (no duplicate!)
  });

  it("prevents a stale REINSTATE_EDITION proposed before a newer withdrawal from undoing that withdrawal", async () => {
    const { logA, witnessB } = stores();
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher() });

    // seq 1: initial withdrawal
    await ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-initial",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "date-book-v1" },
    });

    // seq 2: PROPOSE reinstate (proposed at seq 2)
    const staleReinstate = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-stale-reinstate",
      op_type: "REINSTATE_EDITION",
      payload: { edition_id: "date-book-v1" },
    });

    // seq 3: NEWER withdrawal arrives AFTER the reinstate was proposed!
    await ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-newer",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "date-book-v1" },
    });

    // seq 4: Delayed COMMIT of the stale seq-2 reinstate proposal lands AFTER seq-3 withdrawal
    await ledger.commitGrant({
      epoch: 1,
      op_id: "op-stale-reinstate",
      ref_seq: staleReinstate.entry.seq,
    });

    const state = await ledger.reconstruct();
    expect(state.withdrawnEditions.has("date-book-v1")).toBe(true); // Newer withdrawal MUST win!
  });
});

describe("offline emergency rollback epoch", () => {
  const request = { epoch: 1, op_id: "epoch-inc-emergency", primaryDbRecovered: false as const };

  it.each([
    { primaryDbRecovered: undefined }, { primaryDbRecovered: true }, { epoch: 0 },
    { op_type: "WITHDRAW_EDITION" }, { decision: "COMMIT" }, { kind: "COMMIT" },
    { payload: { new_epoch: 2 } },
  ])("accepts only an explicit offline epoch request, rejecting %j", async fields => {
    const { logA, witnessB } = memoryStores();
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher() });
    await expect(ledger.recordOfflineRollbackEpoch({ ...request, ...fields } as typeof request)).rejects.toThrow();
    expect(await ledger.reconstruct()).toMatchObject({ logASeq: 0, witnessedSeq: 0 });
  });

  it("witnesses exactly one rollback epoch and keeps the primary hook installed for ordinary restrictions", async () => {
    const { logA, witnessB } = memoryStores();
    const calls: string[] = [];
    const ledger = new TwoPhaseLedger(logA, witnessB, {
      cipher: new PlaintextTestCipher(),
      primaryHook: {
        async markPendingDurable(op) {
          expect((await ledger.reconstruct()).logASeq).toBe(1);
          calls.push("pending " + op);
        },
        async finalizeRestriction(op, _, seq) {
          expect((await ledger.reconstruct()).witnessedSeq).toBe(seq);
          calls.push("final " + op);
        },
      },
    });
    const result = await ledger.recordOfflineRollbackEpoch(request);
    expect(result).toMatchObject({
      witnessed: true,
      entry: { seq: 1, kind: "RESTRICT", op_type: "EPOCH_INCREMENT", epoch: 1,
        payload: { new_epoch: 1, reason: "emergency_rollback" } },
    });
    expect((await ledger.recordOfflineRollbackEpoch(request)).entry.seq).toBe(1);
    expect(calls).toEqual([]);
    await ledger.recordRestriction({
      epoch: 2, op_type: "EPOCH_INCREMENT", op_id: "online", payload: { new_epoch: 2, reason: "emergency_rollback" },
    });
    expect(calls).toEqual(["pending EPOCH_INCREMENT", "final EPOCH_INCREMENT"]);
  });
});
