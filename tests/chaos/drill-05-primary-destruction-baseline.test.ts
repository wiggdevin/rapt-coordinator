/**
 * Chaos Drill 5 (Target Architecture v2.7 section 6):
 * "Total primary DB destruction & full baseline reconstruction: destroy primary DB right after
 * withdrawal + post-checkpoint batch mint/mapping/pointer commit; restore from Baseline
 * Checkpoint + Log A + Witness B + offline recovery kit; verify active cards play and withdrawn
 * stays blocked."
 *
 * Every restore in this file happens on a "fresh host": a byte copy of the Log A bucket, a copy
 * of the Witness B head and a brand-new TwoPhaseLedger. Nothing from the destroyed primary and
 * no in-memory state of the original process is reused.
 */
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { GrantingOpType, RestrictingOpType, WitnessHead } from "../../src/contract/jan-v1-contract.js";
import {
  AesGcmPayloadCipher,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  decisionKey,
  sha256Hex,
} from "../../src/ledger/wal.js";
import type {
  PayloadCipher,
  ReconstructedEdition,
  ReconstructedLedgerState,
  SerializedBaselineSnapshot,
} from "../../src/ledger/wal.js";
import {
  ChaosObjectStore,
  ChaosWitnessStore,
  FakePrimaryDb,
  InjectedFault,
  ManualClock,
  auditLedger,
  auditViolations,
  grant,
  makeApproval,
  makeWorld,
  pointerPayload,
  readLog,
  recordEvidence,
  resolvePlay,
  seededRandom,
  stateDigest,
} from "./support/index.js";

const ED = {
  alpha: "edition-alpha",
  bravo: "edition-bravo",
  charlie: "edition-charlie",
  delta: "edition-delta",
} as const;
const COPY_ALPHA_7 = "copy-alpha-0007";
const ORDER_3 = "order-0003";
const BATCH_1 = "batch-0001";
const CREDENTIAL_1 = sha256Hex("synthetic-credential-1");

const evidence: Record<string, number | string> = {};
const count = (key: string, by = 1): void => {
  evidence[key] = Number(evidence[key] ?? 0) + by;
};

afterAll(() => {
  recordEvidence("drill-05-primary-destruction-baseline", { status: "completed", ...evidence });
});

// ---- Local helpers (not in the shared support layer) ----

interface Host {
  logA: ChaosObjectStore;
  witness: ChaosWitnessStore;
  ledger: TwoPhaseLedger;
}

/** Restore target: copied bucket + copied witness head + new ledger (optionally with a cipher). */
function freshHost(
  source: { logA: ChaosObjectStore; witness: ChaosWitnessStore },
  cipher?: PayloadCipher,
): Host {
  const logA = ChaosObjectStore.fromSnapshot(source.logA.snapshot());
  const witness = source.witness.clone();
  return { logA, witness, ledger: new TwoPhaseLedger(logA, witness, { now: new ManualClock().now, cipher }) };
}

async function restrict(
  ledger: TwoPhaseLedger,
  opId: string,
  opType: RestrictingOpType,
  payload: Record<string, unknown>,
  epoch = 1,
): Promise<{ seq: number; witnessed: boolean }> {
  const r = await ledger.recordRestriction({ epoch, op_id: opId, op_type: opType, payload });
  return { seq: r.entry.seq, witnessed: r.witnessed };
}

/** Publish an edition revision in the ledger and, when a primary is given, activate it there. */
async function publish(
  ledger: TwoPhaseLedger,
  primary: FakePrimaryDb | null,
  editionId: string,
  rev = 1,
): Promise<string> {
  const approvalId = `appr-${editionId}-r${rev}`;
  await grant(
    ledger,
    `op-pub-${editionId}-r${rev}`,
    "EDITION_POINTER_SET",
    pointerPayload(editionId, { approval_id: approvalId, publication_rev: rev }),
  );
  await primary?.activatePointerAndConsumeApproval({
    editionId,
    bundleSha256: sha256Hex(`bundle-${editionId}`),
    minShellVersion: "1.0.0",
    publicationRev: rev,
    releaseEpoch: 1,
    approvalId,
  });
  return approvalId;
}

/**
 * The drill history. Before the checkpoint: three editions published, one edition, one copy
 * and one order restricted. After the checkpoint: BATCH_MINTED, CREDENTIAL_MAPPED, two
 * EDITION_POINTER_SET commits (a new edition and a new revision) and one more withdrawal, which
 * is the last thing written before the primary is destroyed.
 */
async function buildDrillHistory(
  ledger: TwoPhaseLedger,
  primary: FakePrimaryDb | null,
): Promise<{ checkpointSeq: number; checkpointCoveredSeq: number }> {
  await publish(ledger, primary, ED.alpha);
  await publish(ledger, primary, ED.bravo);
  await publish(ledger, primary, ED.charlie);
  await restrict(ledger, "op-wd-bravo", "WITHDRAW_EDITION", { edition_id: ED.bravo });
  await restrict(ledger, "op-wd-copy-alpha-7", "WITHDRAW_COPY", { copy_id: COPY_ALPHA_7 });
  await restrict(ledger, "op-del-order-3", "DELETE_ORDER", { order_id: ORDER_3 });

  const ckpt = await ledger.writeBaselineCheckpoint(1, "op-ckpt-1");

  await grant(ledger, "op-batch-1", "BATCH_MINTED", { batch_id: BATCH_1, edition_id: ED.alpha, size: 250 });
  await grant(ledger, "op-cred-1", "CREDENTIAL_MAPPED", {
    credential_hash: CREDENTIAL_1,
    batch_id: BATCH_1,
    copy_id: "copy-alpha-0001",
    edition_id: ED.alpha,
  });
  await publish(ledger, primary, ED.delta);
  await publish(ledger, primary, ED.alpha, 2);
  await restrict(ledger, "op-wd-charlie", "WITHDRAW_EDITION", { edition_id: ED.charlie });
  return { checkpointSeq: ckpt.seq, checkpointCoveredSeq: ckpt.snapshot.checkpoint_seq };
}

function expectDrillPlayDecisions(state: ReconstructedLedgerState): void {
  // Active cards play.
  expect(resolvePlay(state, { editionId: ED.alpha })).toEqual({ allowed: true, reason: "active" });
  expect(resolvePlay(state, { editionId: ED.alpha, copyId: "copy-alpha-0001" })).toEqual({
    allowed: true,
    reason: "active",
  });
  expect(resolvePlay(state, { editionId: ED.delta })).toEqual({ allowed: true, reason: "active" });
  // Withdrawn stays blocked: one withdrawn before the checkpoint, one after it.
  expect(resolvePlay(state, { editionId: ED.bravo })).toEqual({ allowed: false, reason: "withdrawn_edition" });
  expect(resolvePlay(state, { editionId: ED.charlie })).toEqual({ allowed: false, reason: "withdrawn_edition" });
  expect(resolvePlay(state, { editionId: ED.alpha, copyId: COPY_ALPHA_7 })).toEqual({
    allowed: false,
    reason: "withdrawn_copy",
  });
  expect(resolvePlay(state, { editionId: ED.alpha, orderId: ORDER_3 })).toEqual({
    allowed: false,
    reason: "deleted_order",
  });
  // Unknown editions never become playable through a restore.
  expect(resolvePlay(state, { editionId: "edition-never-published" })).toEqual({
    allowed: false,
    reason: "unavailable",
  });
}

/** reconstruct() must throw and must not hand back any state object. */
async function expectNoState(ledger: TwoPhaseLedger): Promise<unknown> {
  let state: unknown = "no-state-returned";
  let error: unknown;
  try {
    state = await ledger.reconstruct();
  } catch (err) {
    error = err;
  }
  expect(state).toBe("no-state-returned");
  expect(error).toBeInstanceOf(Error);
  return error;
}

function checkpointProposal(store: ChaosObjectStore, opId: string) {
  const p = readLog(store).find((e) => e.kind === "PROPOSE" && e.op_id === opId);
  if (!p?.payload_blob_key) throw new Error(`no checkpoint PROPOSE for ${opId}`);
  return { seq: p.seq, blobKey: p.payload_blob_key };
}

describe("Drill 5: total primary DB destruction and full baseline reconstruction", () => {
  it("restores the exact pre-destruction state on a fresh host; active cards play, withdrawn stay blocked", async () => {
    const w = makeWorld();
    const { checkpointSeq, checkpointCoveredSeq } = await buildDrillHistory(w.ledger, w.primary);

    const before = await w.ledger.reconstruct();
    const digestBefore = stateDigest(before);
    expectDrillPlayDecisions(before);
    expect(checkpointCoveredSeq).toBeLessThan(checkpointSeq);
    expect(before.logASeq).toBeGreaterThan(checkpointSeq);
    // The last entry before destruction is the post-checkpoint withdrawal, and it is witnessed.
    const lastEntry = readLog(w.logA).at(-1)!;
    expect(lastEntry.kind).toBe("RESTRICT");
    expect(lastEntry.op_id).toBe("op-wd-charlie");
    expect(before.witnessedSeq).toBe(lastEntry.seq);
    // The live primary agrees with the ledger before the disaster.
    expect([...w.primary.withdrawnEditions].sort()).toEqual([ED.bravo, ED.charlie]);
    expect([...w.primary.pointers.keys()].sort()).toEqual([ED.alpha, ED.bravo, ED.charlie, ED.delta]);
    expect(w.primary.pendingDurable.size).toBe(0);

    // --- Disaster: the primary database is gone. ---
    w.primary.destroy();
    await expect(w.primary.validatePreconditions(makeApproval({ edition_id: ED.alpha }))).rejects.toBeInstanceOf(
      InjectedFault,
    );
    expect(w.primary.pointers.size).toBe(0);
    expect(w.primary.withdrawnEditions.size).toBe(0);

    // --- Restore on a fresh host from Baseline Checkpoint + Log A + Witness B. ---
    const host = freshHost(w);
    const keysBefore = host.logA.keys();
    const restored = await host.ledger.reconstruct();
    // Recovery is read-only: it must not write to the restored bucket or move the witness.
    expect(host.logA.keys()).toEqual(keysBefore);
    expect(host.witness.history).toEqual([]);

    expect(stateDigest(restored)).toBe(digestBefore);
    expect(restored.logASeq).toBe(before.logASeq);
    expect(restored.witnessedSeq).toBe(before.witnessedSeq);
    expect(restored.pendingLogACommits.size).toBe(0);
    expect(restored.orphanedDecisions.size).toBe(0);
    expectDrillPlayDecisions(restored);

    // Post-checkpoint commits survive: batch, credential mapping, new edition, new revision.
    expect(restored.batches.get(BATCH_1)).toEqual({ batch_id: BATCH_1, edition_id: ED.alpha, size: 250 });
    expect(restored.credentialMappings.get(CREDENTIAL_1)).toMatchObject({
      credential_hash: CREDENTIAL_1,
      batch_id: BATCH_1,
      copy_id: "copy-alpha-0001",
    });
    expect(restored.editions.get(ED.delta)?.publication_rev).toBe(1);
    expect(restored.editions.get(ED.alpha)?.publication_rev).toBe(2);
    expect(restored.editions.get(ED.alpha)?.approval_id).toBe(`appr-${ED.alpha}-r2`);

    // Consumed approvals survive, both from before and from after the checkpoint.
    expect([...restored.consumedApprovals].sort()).toEqual(
      [
        `appr-${ED.alpha}-r1`,
        `appr-${ED.alpha}-r2`,
        `appr-${ED.bravo}-r1`,
        `appr-${ED.charlie}-r1`,
        `appr-${ED.delta}-r1`,
      ].sort(),
    );

    // --- Rebuild the primary purely from the reconstruction. ---
    w.primary.restoreFrom(restored);
    expect(w.primary.alive).toBe(true);
    expect([...w.primary.withdrawnEditions].sort()).toEqual([ED.bravo, ED.charlie]);
    expect([...w.primary.withdrawnCopies]).toEqual([COPY_ALPHA_7]);
    expect([...w.primary.deletedOrders]).toEqual([ORDER_3]);
    expect([...w.primary.pointers.keys()].sort()).toEqual([ED.alpha, ED.bravo, ED.charlie, ED.delta]);
    expect(w.primary.pointers.get(ED.alpha)?.publicationRev).toBe(2);

    // An approval consumed before the disaster cannot be replayed against the restored primary.
    for (const approvalId of [`appr-${ED.alpha}-r1`, `appr-${ED.alpha}-r2`, `appr-${ED.delta}-r1`]) {
      const replay = makeApproval({ approval_id: approvalId, edition_id: approvalId.includes("delta") ? ED.delta : ED.alpha });
      expect(await w.primary.validatePreconditions(replay)).toEqual({ ok: false, reason: "approval_consumed" });
      expect(await w.primary.isPointerActivatedAndApprovalConsumed(approvalId)).toBe(approvalId !== `appr-${ED.alpha}-r1`);
    }
    // A fresh approval for a withdrawn edition is refused; one for an active edition is fine.
    expect(await w.primary.validatePreconditions(makeApproval({ approval_id: "appr-new-bravo", edition_id: ED.bravo }))).toEqual({
      ok: false,
      reason: "edition_withdrawn",
    });
    expect(await w.primary.validatePreconditions(makeApproval({ approval_id: "appr-new-alpha", edition_id: ED.alpha }))).toEqual({
      ok: true,
    });

    // The restored bucket is structurally clean according to the independent audit.
    const audit = auditLedger(host.logA, host.witness.peekHead());
    expect(auditViolations(audit)).toEqual([]);
    expect(audit.unwitnessedDecisions).toEqual([]);

    // The restored host keeps working: a new withdrawal lands and blocks.
    await restrict(host.ledger, "op-wd-delta-after-restore", "WITHDRAW_EDITION", { edition_id: ED.delta });
    expect(resolvePlay(await host.ledger.reconstruct(), { editionId: ED.delta }).allowed).toBe(false);

    evidence.main_log_entries = audit.entries;
    evidence.main_checkpoint_seq = checkpointSeq;
    evidence.main_restored_matches_pre_destruction = "yes";
    count("restores_verified");
  });

  it("two independent fresh hosts restore to the same state, and restoring twice is idempotent", async () => {
    const w = makeWorld();
    await buildDrillHistory(w.ledger, w.primary);
    const digestBefore = stateDigest(await w.ledger.reconstruct());
    w.primary.destroy();

    const hostA = freshHost(w);
    const hostB = freshHost(w);
    expect(stateDigest(await hostA.ledger.reconstruct())).toBe(digestBefore);
    expect(stateDigest(await hostB.ledger.reconstruct())).toBe(digestBefore);
    expect(stateDigest(await hostA.ledger.reconstruct())).toBe(digestBefore);

    const primaryA = new FakePrimaryDb();
    primaryA.destroy();
    primaryA.restoreFrom(await hostA.ledger.reconstruct());
    primaryA.restoreFrom(await hostA.ledger.reconstruct());
    expect([...primaryA.withdrawnEditions].sort()).toEqual([ED.bravo, ED.charlie]);
    expect(primaryA.consumedApprovals.size).toBe(5);
    count("restores_verified", 3);
  });

  it("a withdrawal that was still unwitnessed (PENDING_DURABLE) at destruction stays blocked after restore", async () => {
    const w = makeWorld();
    await buildDrillHistory(w.ledger, w.primary);

    // Witness B drops out; a pointer COMMIT and a withdrawal reach Log A only, then the primary dies.
    const prop = await w.ledger.proposeGrant({
      epoch: 1,
      op_id: "op-pub-echo",
      op_type: "EDITION_POINTER_SET",
      payload: pointerPayload("edition-echo", { approval_id: "appr-echo" }),
    });
    w.witness.unavailable = true;
    const commit = await w.ledger.commitGrant({ epoch: 1, op_id: "op-pub-echo", ref_seq: prop.entry.seq });
    const wd = await restrict(w.ledger, "op-wd-alpha-late", "WITHDRAW_EDITION", { edition_id: ED.alpha });
    expect(commit.witnessed).toBe(false);
    expect(wd.witnessed).toBe(false);
    expect(w.primary.pendingDurable.has(`WITHDRAW_EDITION:${ED.alpha}`)).toBe(true);
    w.primary.destroy();

    // While the witness is down, the fresh host refuses to serve anything.
    const host = freshHost(w);
    host.witness.unavailable = true;
    await expect(host.ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    host.witness.unavailable = false;

    const restored = await host.ledger.reconstruct();
    expect(restored.logASeq).toBe(restored.witnessedSeq + 2);
    // Restrict from the unwitnessed tail applies; the unwitnessed COMMIT grants nothing.
    expect(resolvePlay(restored, { editionId: ED.alpha })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    expect(resolvePlay(restored, { editionId: "edition-echo" })).toEqual({ allowed: false, reason: "unavailable" });
    expect(restored.consumedApprovals.has("appr-echo")).toBe(false);
    expect([...restored.pendingLogACommits]).toEqual(["op-pub-echo"]);
    expect(resolvePlay(restored, { editionId: ED.bravo }).allowed).toBe(false);
    expect(resolvePlay(restored, { editionId: ED.charlie }).allowed).toBe(false);
    expect(resolvePlay(restored, { editionId: ED.delta })).toEqual({ allowed: true, reason: "active" });

    w.primary.restoreFrom(restored);
    expect(w.primary.withdrawnEditions.has(ED.alpha)).toBe(true);
    expect(w.primary.pointers.has("edition-echo")).toBe(false);
    count("restores_verified");
  });
});

describe("Drill 5: checkpoint variants", () => {
  it("multiple stacked checkpoints: restore equals a checkpoint-free control history", async () => {
    // The same operations are applied to two worlds; only one of them takes checkpoints.
    const withCkpt = makeWorld({ withPrimaryHook: false });
    const control = makeWorld({ withPrimaryHook: false });
    const both = [withCkpt.ledger, control.ledger];
    const covered: number[] = [];
    let n = 0;
    const checkpoint = async () => {
      n += 1;
      const c = await withCkpt.ledger.writeBaselineCheckpoint(1, `op-ckpt-${n}`);
      covered[covered.length] = c.snapshot.checkpoint_seq;
    };

    for (const L of both) await publish(L, null, ED.alpha);
    for (const L of both) await publish(L, null, ED.bravo);
    await checkpoint();
    for (const L of both) await restrict(L, "op-wd-bravo", "WITHDRAW_EDITION", { edition_id: ED.bravo });
    for (const L of both) await grant(L, "op-batch-1", "BATCH_MINTED", { batch_id: BATCH_1, edition_id: ED.alpha });
    await checkpoint();
    // Back-to-back checkpoints with nothing in between.
    await checkpoint();
    for (const L of both) await publish(L, null, ED.charlie);
    for (const L of both) {
      await grant(L, "op-re-bravo", "REINSTATE_EDITION", { edition_id: ED.bravo });
    }
    for (const L of both) await restrict(L, "op-wd-copy", "WITHDRAW_COPY", { copy_id: COPY_ALPHA_7 });
    await checkpoint();
    for (const L of both) await restrict(L, "op-wd-charlie", "WITHDRAW_EDITION", { edition_id: ED.charlie });
    for (const L of both) await publish(L, null, ED.alpha, 2);

    expect(covered).toHaveLength(4);
    expect([...covered].sort((a, b) => a - b)).toEqual(covered);
    expect(new Set(covered).size).toBe(4);

    const expected = await control.ledger.reconstruct();
    const host = freshHost(withCkpt);
    const restored = await host.ledger.reconstruct();
    expect(stateDigest(restored)).toBe(stateDigest(expected));
    expect(resolvePlay(restored, { editionId: ED.alpha })).toEqual({ allowed: true, reason: "active" });
    // Bravo was withdrawn then legitimately reinstated between checkpoints 3 and 4.
    expect(resolvePlay(restored, { editionId: ED.bravo })).toEqual({ allowed: true, reason: "active" });
    expect(resolvePlay(restored, { editionId: ED.charlie })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    expect(resolvePlay(restored, { editionId: ED.alpha, copyId: COPY_ALPHA_7 }).reason).toBe("withdrawn_copy");
    expect(restored.editions.get(ED.alpha)?.publication_rev).toBe(2);
    expect(auditViolations(auditLedger(host.logA, host.witness.peekHead()))).toEqual([]);
    evidence.stacked_checkpoints = covered.length;
    count("restores_verified");
  });

  it("writeBaselineCheckpoint fails closed when its COMMIT cannot be witnessed, and that checkpoint is not a baseline", async () => {
    const w = makeWorld({ withPrimaryHook: false });
    const control = makeWorld({ withPrimaryHook: false });
    for (const L of [w.ledger, control.ledger]) {
      await publish(L, null, ED.alpha);
      await publish(L, null, ED.bravo);
      await restrict(L, "op-wd-bravo", "WITHDRAW_EDITION", { edition_id: ED.bravo });
    }
    const digestBefore = stateDigest(await w.ledger.reconstruct());

    // The PROPOSE is witnessed (1st commitHead); the COMMIT's witness write is lost (2nd).
    const realCommitHead = w.witness.commitHead.bind(w.witness);
    let calls = 0;
    w.witness.commitHead = async (head: WitnessHead) => {
      calls += 1;
      if (calls === 2) throw new InjectedFault("Witness B commit lost");
      return realCommitHead(head);
    };
    await expect(w.ledger.writeBaselineCheckpoint(1, "op-ckpt-lost")).rejects.toBeInstanceOf(RecoveryFailClosedError);
    w.witness.commitHead = realCommitHead;

    const host = freshHost(w);
    const restored = await host.ledger.reconstruct();
    expect(restored.logASeq).toBe(restored.witnessedSeq + 1);
    expect([...restored.pendingLogACommits]).toEqual(["op-ckpt-lost"]);
    expect(stateDigest(restored)).toBe(digestBefore);
    expect(resolvePlay(restored, { editionId: ED.bravo }).allowed).toBe(false);

    // Later witnessed traffic covers the checkpoint COMMIT; the state must still equal the control.
    for (const L of [w.ledger, control.ledger]) {
      await restrict(L, "op-wd-alpha", "WITHDRAW_EDITION", { edition_id: ED.alpha });
      await publish(L, null, ED.charlie);
    }
    const later = await freshHost(w).ledger.reconstruct();
    expect(later.pendingLogACommits.size).toBe(0);
    expect(stateDigest(later)).toBe(stateDigest(await control.ledger.reconstruct()));
    count("restores_verified", 2);
  });

  it("a checkpoint whose COMMIT is not witnessed is never hydrated (proved with a divergent snapshot)", async () => {
    const w = makeWorld({ withPrimaryHook: false });
    const L = w.ledger;
    await publish(L, null, ED.alpha);
    await publish(L, null, ED.bravo);
    await restrict(L, "op-wd-bravo", "WITHDRAW_EDITION", { edition_id: ED.bravo });
    const honest = await L.writeBaselineCheckpoint(1, "op-ckpt-honest");
    await publish(L, null, ED.charlie);
    const cur = await L.reconstruct();
    const digestBefore = stateDigest(cur);

    // A second checkpoint whose snapshot deliberately diverges from the log: it forgets the
    // withdrawal of bravo and carries a marker that exists nowhere else.
    const MARKER = "edition-marker-only-in-unwitnessed-checkpoint";
    const divergent: SerializedBaselineSnapshot = {
      checkpoint_seq: cur.witnessedSeq,
      epoch: cur.epoch,
      withdrawnEditions: [MARKER],
      withdrawnCopies: [],
      deletedOrders: [],
      consumedApprovals: [...cur.consumedApprovals].sort(),
      editions: [...cur.editions.values()],
      batches: [],
      credentialMappings: [],
    };
    const prop = await L.proposeGrant({
      epoch: 1,
      op_id: "op-ckpt-unwitnessed",
      op_type: "BASELINE_CHECKPOINT",
      payload: divergent as unknown as Record<string, unknown>,
    });
    w.witness.failNextCommits(1);
    const commit = await L.commitGrant({ epoch: 1, op_id: "op-ckpt-unwitnessed", ref_seq: prop.entry.seq });
    expect(commit.witnessed).toBe(false);

    const host = freshHost(w);
    const restored = await host.ledger.reconstruct();
    // Hydrated from the older, witnessed checkpoint + replay: bravo still withdrawn, no marker.
    expect(stateDigest(restored)).toBe(digestBefore);
    expect(restored.withdrawnEditions.has(MARKER)).toBe(false);
    expect(resolvePlay(restored, { editionId: ED.bravo })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    expect(resolvePlay(restored, { editionId: ED.charlie })).toEqual({ allowed: true, reason: "active" });
    expect([...restored.pendingLogACommits]).toEqual(["op-ckpt-unwitnessed"]);
    expect(honest.seq).toBeLessThan(prop.entry.seq);

    // Control: the same holds for an ABORTed checkpoint proposal.
    const w2 = makeWorld({ withPrimaryHook: false });
    await publish(w2.ledger, null, ED.alpha);
    await restrict(w2.ledger, "op-wd-alpha", "WITHDRAW_EDITION", { edition_id: ED.alpha });
    const digest2 = stateDigest(await w2.ledger.reconstruct());
    const p2 = await w2.ledger.proposeGrant({
      epoch: 1,
      op_id: "op-ckpt-aborted",
      op_type: "BASELINE_CHECKPOINT",
      payload: { ...divergent, checkpoint_seq: 3, editions: [], consumedApprovals: [] } as unknown as Record<string, unknown>,
    });
    await w2.ledger.abortGrant({ epoch: 1, op_id: "op-ckpt-aborted", ref_seq: p2.entry.seq });
    const restored2 = await freshHost(w2).ledger.reconstruct();
    expect(stateDigest(restored2)).toBe(digest2);
    expect(restored2.withdrawnEditions.has(MARKER)).toBe(false);
    expect(resolvePlay(restored2, { editionId: ED.alpha }).allowed).toBe(false);
    count("restores_verified", 2);
  });

  it("corrupted, missing or mutex-less checkpoint fails closed instead of falling back to a partial state", async () => {
    const w = makeWorld();
    await buildDrillHistory(w.ledger, w.primary);
    w.primary.destroy();
    const { blobKey } = checkpointProposal(w.logA, "op-ckpt-1");

    // Bit rot inside the checkpoint payload.
    const rotted = freshHost(w);
    const body = rotted.logA.peek(blobKey)!.body;
    rotted.logA.tamper(blobKey, body.replace(ED.bravo, "edition-nobody"));
    expect(rotted.logA.peek(blobKey)!.body).not.toBe(body);
    expect(await expectNoState(rotted.ledger)).toBeInstanceOf(RecoveryFailClosedError);

    // Hostile rewrite that empties the withdrawn list.
    const emptied = freshHost(w);
    const snap = JSON.parse(body) as SerializedBaselineSnapshot;
    emptied.logA.tamper(blobKey, JSON.stringify({ ...snap, withdrawnEditions: [], withdrawnCopies: [] }));
    expect(await expectNoState(emptied.ledger)).toBeInstanceOf(RecoveryFailClosedError);

    // Truncated blob and missing blob.
    const truncated = freshHost(w);
    truncated.logA.tamper(blobKey, body.slice(0, Math.floor(body.length / 2)));
    expect(await expectNoState(truncated.ledger)).toBeInstanceOf(RecoveryFailClosedError);
    const missing = freshHost(w);
    missing.logA.destroy(blobKey);
    expect(await expectNoState(missing.ledger)).toBeInstanceOf(RecoveryFailClosedError);

    // The checkpoint's decision mutex is gone.
    const noMutex = freshHost(w);
    noMutex.logA.destroy(decisionKey("op-ckpt-1"));
    expect(await expectNoState(noMutex.ledger)).toBeInstanceOf(RecoveryFailClosedError);

    // None of the damaged hosts can be used to rebuild the primary.
    expect(w.primary.alive).toBe(false);
    count("corrupt_checkpoint_cases", 5);
  });
});

describe("Drill 5: offline recovery kit (AES-256-GCM payload key)", () => {
  /** A world whose replayable payloads are really encrypted. The key never leaves the test. */
  function encryptedWorld() {
    const recoveryKitKey = randomBytes(32);
    const logA = new ChaosObjectStore();
    const witness = new ChaosWitnessStore();
    const ledger = new TwoPhaseLedger(logA, witness, {
      now: new ManualClock().now,
      cipher: new AesGcmPayloadCipher(recoveryKitKey),
    });
    return { recoveryKitKey, logA, witness, ledger };
  }

  it("restores from encrypted checkpoint + log with the recovery-kit key; blobs at rest are opaque", async () => {
    const w = encryptedWorld();
    await buildDrillHistory(w.ledger, null);
    const digestBefore = stateDigest(await w.ledger.reconstruct());

    // Nothing replayable is stored in the clear.
    const blobKeys = w.logA.keys("payloads/");
    expect(blobKeys.length).toBeGreaterThanOrEqual(8);
    for (const key of blobKeys) {
      const blob = w.logA.peek(key)!.body;
      expect(JSON.parse(blob)).toMatchObject({ alg: "aes-256-gcm" });
      for (const needle of [ED.alpha, ED.bravo, ED.charlie, ED.delta, BATCH_1, CREDENTIAL_1, "withdrawnEditions"]) {
        expect(blob.includes(needle)).toBe(false);
      }
    }

    // The fresh host gets a NEW cipher instance built from the offline kit's key bytes.
    const host = freshHost(w, new AesGcmPayloadCipher(Buffer.from(w.recoveryKitKey)));
    const restored = await host.ledger.reconstruct();
    expect(stateDigest(restored)).toBe(digestBefore);
    expectDrillPlayDecisions(restored);
    expect(restored.batches.has(BATCH_1)).toBe(true);
    expect(restored.credentialMappings.has(CREDENTIAL_1)).toBe(true);

    const primary = new FakePrimaryDb();
    primary.destroy();
    primary.restoreFrom(restored);
    expect([...primary.withdrawnEditions].sort()).toEqual([ED.bravo, ED.charlie]);
    evidence.encrypted_payload_blobs = blobKeys.length;
    evidence.encrypted_restore = "ok";
    count("restores_verified");
  });

  it("the WRONG key fails closed: reconstruct throws and never returns a partial state", async () => {
    const w = encryptedWorld();
    await buildDrillHistory(w.ledger, null);

    for (let attempt = 0; attempt < 3; attempt++) {
      const host = freshHost(w, new AesGcmPayloadCipher(randomBytes(32)));
      await expectNoState(host.ledger);
      // Mutating entry points are just as blind with the wrong key and must not grant either.
      await expect(host.ledger.writeBaselineCheckpoint(1, `op-ckpt-wrong-key-${attempt}`)).rejects.toThrow();
      expect(readLog(host.logA)).toHaveLength(readLog(w.logA).length);
    }
    // A key of the wrong length is rejected before any I/O.
    expect(() => new AesGcmPayloadCipher(randomBytes(16))).toThrow(/32-byte key/);
    evidence.wrong_key_restore = "failed_closed";
    count("wrong_key_attempts", 3);
  });

  it("the wrong key fails closed even without any checkpoint in the log", async () => {
    const w = encryptedWorld();
    await publish(w.ledger, null, ED.alpha);
    await restrict(w.ledger, "op-wd-alpha", "WITHDRAW_EDITION", { edition_id: ED.alpha });
    await expectNoState(freshHost(w, new AesGcmPayloadCipher(randomBytes(32))).ledger);
  });

  it("a flipped ciphertext byte under the RIGHT key fails closed (digest, then GCM tag)", async () => {
    const w = encryptedWorld();
    await buildDrillHistory(w.ledger, null);
    const { blobKey } = checkpointProposal(w.logA, "op-ckpt-1");
    const cipher = () => new AesGcmPayloadCipher(Buffer.from(w.recoveryKitKey));

    const host = freshHost(w, cipher());
    const envelope = JSON.parse(host.logA.peek(blobKey)!.body) as { alg: string; iv: string; tag: string; ct: string };
    const ct = Buffer.from(envelope.ct, "base64");
    ct[0] = ct[0]! ^ 0x01;
    host.logA.tamper(blobKey, JSON.stringify({ ...envelope, ct: ct.toString("base64") }));
    expect(await expectNoState(host.ledger)).toBeInstanceOf(RecoveryFailClosedError);

    // The GCM tag is a second, independent line of defence behind the Log A digest.
    const forgedBlob = JSON.stringify({ ...envelope, ct: ct.toString("base64") });
    expect(() => cipher().decrypt(forgedBlob)).toThrow();
    expect(() => cipher().decrypt(JSON.stringify({ alg: "none", ct: envelope.ct }))).toThrow(RecoveryFailClosedError);
  });

  // FINDING (low severity, error typing only): with the wrong recovery key reconstruct() does
  // throw and returns nothing, but the error is the raw node:crypto "Unsupported state or unable
  // to authenticate data" Error, not RecoveryFailClosedError. A caller that maps
  // RecoveryFailClosedError to the public "temporarily unavailable" answer would treat a wrong or
  // rotated key as an unhandled internal error. Repro: write any PROPOSE with
  // AesGcmPayloadCipher(keyA), then reconstruct() with AesGcmPayloadCipher(keyB).
  it.fails("FINDING: a wrong recovery key should surface as RecoveryFailClosedError", async () => {
    const w = encryptedWorld();
    await buildDrillHistory(w.ledger, null);
    const host = freshHost(w, new AesGcmPayloadCipher(randomBytes(32)));
    expect(await expectNoState(host.ledger)).toBeInstanceOf(RecoveryFailClosedError);
  });

  // FINDING: restoring an ENCRYPTED log on a host that was given no key at all does not fail
  // closed. TwoPhaseLedger falls back to PlaintextTestCipher when options.cipher is omitted, so
  // each encrypted blob "decrypts" to its own JSON envelope {alg, iv, tag, ct}; granting payloads
  // are never schema-checked, so reconstruct() RETURNS a state: every real edition, batch,
  // mapping and consumed approval is silently missing and a junk edition keyed "undefined" is
  // present. Access does not expand (restrictions are plaintext RESTRICT entries and still
  // apply), but consumed approvals are lost, so a primary rebuilt from this state would accept
  // a replayed approval. Repro: publish an edition with AesGcmPayloadCipher, then reconstruct on
  // new TwoPhaseLedger(logA, witness) with no cipher. (With a checkpoint in the log the same
  // setup throws a TypeError instead, by accident.) Expected: throw.
  it.fails("FINDING: restoring an encrypted log with NO key must fail closed, not return a partial state", async () => {
    const w = encryptedWorld();
    await publish(w.ledger, null, ED.alpha);
    await restrict(w.ledger, "op-wd-bravo", "WITHDRAW_EDITION", { edition_id: ED.bravo });
    const host = freshHost(w);
    await expectNoState(host.ledger);
  });
});

// ---- Independent reference model for the property check ----

type RefOp =
  | { t: "restrict"; opType: RestrictingOpType; payload: Record<string, unknown> }
  | { t: "propose"; opId: string; opType: GrantingOpType; payload: Record<string, unknown> }
  | { t: "commit"; opId: string }
  | { t: "abort"; opId: string }
  | { t: "checkpoint" };

/**
 * Pure fold of an operation history into the access-relevant ledger state. It knows nothing
 * about sequence numbers, hashes, witnesses or checkpoints; it only encodes the rules:
 *  - restrictions apply immediately;
 *  - a grant takes effect at its COMMIT, never at its PROPOSE, and never if ABORTed;
 *  - withdrawal precedence: a pointer or reinstatement proposed BEFORE the latest withdrawal of
 *    its target has no effect on that target (a consumed approval stays consumed regardless);
 *  - checkpoints change nothing access-relevant.
 */
function referenceReplay(history: RefOp[]): ReconstructedLedgerState {
  const state: ReconstructedLedgerState = {
    epoch: 0,
    witnessedSeq: 0,
    logASeq: 0,
    withdrawnEditions: new Set(),
    withdrawnCopies: new Set(),
    deletedOrders: new Set(),
    consumedApprovals: new Set(),
    editions: new Map(),
    batches: new Map(),
    credentialMappings: new Map(),
    pendingLogACommits: new Set(),
    orphanedDecisions: new Map(),
  };
  const proposals = new Map<string, { at: number; opType: GrantingOpType; payload: Record<string, unknown> }>();
  const editionWithdrawnAt = new Map<string, number>();
  const copyWithdrawnAt = new Map<string, number>();

  history.forEach((op, index) => {
    const at = index + 1;
    // Every operation, a checkpoint included, is written at epoch >= 1.
    state.epoch = Math.max(state.epoch, 1);
    if (op.t === "checkpoint") return;
    if (op.t === "restrict") {
      if (op.opType === "WITHDRAW_EDITION") {
        const id = String(op.payload.edition_id);
        state.withdrawnEditions.add(id);
        editionWithdrawnAt.set(id, at);
      } else if (op.opType === "WITHDRAW_COPY") {
        const id = String(op.payload.copy_id);
        state.withdrawnCopies.add(id);
        copyWithdrawnAt.set(id, at);
      } else if (op.opType === "DELETE_ORDER") {
        state.deletedOrders.add(String(op.payload.order_id));
      } else {
        state.epoch = Math.max(state.epoch, Number(op.payload.new_epoch));
      }
      return;
    }
    if (op.t === "propose") {
      proposals.set(op.opId, { at, opType: op.opType, payload: op.payload });
      return;
    }
    if (op.t === "abort") {
      proposals.delete(op.opId);
      return;
    }
    const prop = proposals.get(op.opId);
    if (!prop) throw new Error(`reference model: COMMIT without live PROPOSE ${op.opId}`);
    proposals.delete(op.opId);
    const p = prop.payload;
    if (prop.opType === "EDITION_POINTER_SET") {
      const id = String(p.edition_id);
      if (prop.at > (editionWithdrawnAt.get(id) ?? 0)) {
        const edition: ReconstructedEdition = {
          edition_id: id,
          bundle_sha256: String(p.bundle_sha256),
          min_shell_version: String(p.min_shell_version),
          publication_rev: Number(p.publication_rev),
          release_epoch: Number(p.release_epoch),
          approval_id: typeof p.approval_id === "string" ? p.approval_id : undefined,
        };
        state.editions.set(id, edition);
      }
      if (typeof p.approval_id === "string") state.consumedApprovals.add(p.approval_id);
    } else if (prop.opType === "REINSTATE_EDITION") {
      const id = String(p.edition_id);
      if (prop.at > (editionWithdrawnAt.get(id) ?? 0)) state.withdrawnEditions.delete(id);
    } else if (prop.opType === "REINSTATE_COPY") {
      const id = String(p.copy_id);
      if (prop.at > (copyWithdrawnAt.get(id) ?? 0)) state.withdrawnCopies.delete(id);
    } else if (prop.opType === "BATCH_MINTED") {
      state.batches.set(String(p.batch_id), p);
    } else if (prop.opType === "CREDENTIAL_MAPPED") {
      state.credentialMappings.set(String(p.credential_hash), p);
    }
  });
  return state;
}

describe("Drill 5: reconstruct-from-latest-checkpoint equals an independent full replay", () => {
  const EDITIONS = ["ed-0", "ed-1", "ed-2", "ed-3", "ed-4"];
  const COPIES = ["copy-0", "copy-1", "copy-2", "copy-3"];
  const ORDERS = ["order-0", "order-1", "order-2"];
  const STEPS = 70;

  /** Drive one seeded random history into a real ledger and record it for the reference model. */
  async function runSeed(seed: number) {
    const rnd = seededRandom(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const w = makeWorld({ withPrimaryHook: false });
    const L = w.ledger;
    const history: RefOp[] = [];
    const pending = new Map<string, number>(); // op_id -> PROPOSE seq
    let epoch = 1;
    let opCounter = 0;
    let checkpoints = 0;
    let comparisons = 0;

    const propose = async (opType: GrantingOpType, payload: Record<string, unknown>): Promise<string> => {
      const opId = `op-${seed}-${++opCounter}`;
      const r = await L.proposeGrant({ epoch, op_id: opId, op_type: opType, payload });
      pending.set(opId, r.entry.seq);
      history[history.length] = { t: "propose", opId, opType, payload };
      return opId;
    };
    const commit = async (opId: string): Promise<void> => {
      const r = await L.commitGrant({ epoch, op_id: opId, ref_seq: pending.get(opId)! });
      expect(r.witnessed).toBe(true);
      pending.delete(opId);
      history[history.length] = { t: "commit", opId };
    };
    const abort = async (opId: string): Promise<void> => {
      await L.abortGrant({ epoch, op_id: opId, ref_seq: pending.get(opId)! });
      pending.delete(opId);
      history[history.length] = { t: "abort", opId };
    };
    const restrictOp = async (opType: RestrictingOpType, payload: Record<string, unknown>): Promise<void> => {
      const r = await L.recordRestriction({ epoch, op_id: `op-${seed}-${++opCounter}`, op_type: opType, payload });
      expect(r.witnessed).toBe(true);
      history[history.length] = { t: "restrict", opType, payload };
    };
    const randomGrant = (): [GrantingOpType, Record<string, unknown>] => {
      const r = rnd();
      if (r < 0.4) {
        const ed = pick(EDITIONS);
        return [
          "EDITION_POINTER_SET",
          pointerPayload(ed, { approval_id: `appr-${seed}-${opCounter + 1}`, publication_rev: opCounter + 1 }),
        ];
      }
      if (r < 0.62) return ["REINSTATE_EDITION", { edition_id: pick(EDITIONS) }];
      if (r < 0.76) return ["REINSTATE_COPY", { copy_id: pick(COPIES) }];
      if (r < 0.88) return ["BATCH_MINTED", { batch_id: `batch-${Math.floor(rnd() * 4)}`, minted: opCounter + 1 }];
      return [
        "CREDENTIAL_MAPPED",
        { credential_hash: sha256Hex(`cred-${Math.floor(rnd() * 4)}`), copy_id: pick(COPIES), mapped: opCounter + 1 },
      ];
    };
    const compare = async (): Promise<void> => {
      const expected = referenceReplay(history);
      const restored = await freshHost(w).ledger.reconstruct();
      expect(stateDigest(restored), `seed ${seed} after ${history.length} ops`).toBe(stateDigest(expected));
      for (const ed of EDITIONS) {
        for (const copyId of COPIES) {
          expect(resolvePlay(restored, { editionId: ed, copyId })).toEqual(resolvePlay(expected, { editionId: ed, copyId }));
        }
      }
      comparisons += 1;
    };

    for (let step = 0; step < STEPS; step++) {
      const r = rnd();
      const pendingIds = [...pending.keys()];
      if (step === Math.floor(STEPS * 0.55) || r < 0.07) {
        await L.writeBaselineCheckpoint(epoch, `op-ckpt-${seed}-${++opCounter}`);
        history[history.length] = { t: "checkpoint" };
        checkpoints += 1;
        await compare();
      } else if (r < 0.3) {
        const [opType, payload] = randomGrant();
        await propose(opType, payload);
      } else if (r < 0.52 && pendingIds.length > 0) {
        await commit(pick(pendingIds));
      } else if (r < 0.58 && pendingIds.length > 0) {
        await abort(pick(pendingIds));
      } else if (r < 0.7) {
        await restrictOp("WITHDRAW_EDITION", { edition_id: pick(EDITIONS) });
      } else if (r < 0.78) {
        await restrictOp("WITHDRAW_COPY", { copy_id: pick(COPIES) });
      } else if (r < 0.83) {
        await restrictOp("DELETE_ORDER", { order_id: pick(ORDERS) });
      } else if (r < 0.85) {
        epoch += 1;
        await restrictOp("EPOCH_INCREMENT", { new_epoch: epoch });
      } else {
        const [opType, payload] = randomGrant();
        await commit(await propose(opType, payload));
      }
    }
    await compare();

    const audit = auditLedger(w.logA, w.witness.peekHead());
    expect(auditViolations(audit)).toEqual([]);
    const final = referenceReplay(history);
    return { checkpoints, comparisons, entries: audit.entries, final, stillPending: pending.size };
  }

  it("holds over seeded random histories with stale grants, aborts, epoch bumps and stacked checkpoints", async () => {
    const seeds = [5, 17, 29, 101, 2027, 4242, 90001, 123456];
    let totalEntries = 0;
    let totalComparisons = 0;
    let totalCheckpoints = 0;
    let withdrawnSomewhere = 0;
    let activeSomewhere = 0;
    for (const seed of seeds) {
      const r = await runSeed(seed);
      expect(r.checkpoints).toBeGreaterThanOrEqual(1);
      totalEntries += r.entries;
      totalComparisons += r.comparisons;
      totalCheckpoints += r.checkpoints;
      withdrawnSomewhere += r.final.withdrawnEditions.size;
      activeSomewhere += [...r.final.editions.keys()].filter((id) => !r.final.withdrawnEditions.has(id)).length;
    }
    // The generator must actually exercise both outcomes, or the comparison proves little.
    expect(withdrawnSomewhere).toBeGreaterThan(0);
    expect(activeSomewhere).toBeGreaterThan(0);
    evidence.property_seeds = seeds.length;
    evidence.property_log_entries = totalEntries;
    evidence.property_checkpoints = totalCheckpoints;
    evidence.property_state_comparisons = totalComparisons;
    evidence.property_mismatches = 0;
  });

  it("the reference model itself encodes withdrawal precedence (sanity check of the oracle)", () => {
    const ptr = (id: string) => pointerPayload(id, { approval_id: `appr-${id}` });
    const stale = referenceReplay([
      { t: "propose", opId: "p1", opType: "EDITION_POINTER_SET", payload: ptr("ed-x") },
      { t: "commit", opId: "p1" },
      { t: "propose", opId: "r1", opType: "REINSTATE_EDITION", payload: { edition_id: "ed-x" } },
      { t: "restrict", opType: "WITHDRAW_EDITION", payload: { edition_id: "ed-x" } },
      { t: "checkpoint" },
      { t: "commit", opId: "r1" },
    ]);
    expect(resolvePlay(stale, { editionId: "ed-x" })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    const legit = referenceReplay([
      { t: "propose", opId: "p1", opType: "EDITION_POINTER_SET", payload: ptr("ed-x") },
      { t: "commit", opId: "p1" },
      { t: "restrict", opType: "WITHDRAW_EDITION", payload: { edition_id: "ed-x" } },
      { t: "propose", opId: "r1", opType: "REINSTATE_EDITION", payload: { edition_id: "ed-x" } },
      { t: "commit", opId: "r1" },
    ]);
    expect(resolvePlay(legit, { editionId: "ed-x" })).toEqual({ allowed: true, reason: "active" });
    const aborted = referenceReplay([
      { t: "restrict", opType: "WITHDRAW_EDITION", payload: { edition_id: "ed-x" } },
      { t: "propose", opId: "r1", opType: "REINSTATE_EDITION", payload: { edition_id: "ed-x" } },
      { t: "abort", opId: "r1" },
    ]);
    expect(aborted.withdrawnEditions.has("ed-x")).toBe(true);
  });
});
