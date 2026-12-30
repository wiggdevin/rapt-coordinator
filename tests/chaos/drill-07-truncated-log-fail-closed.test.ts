/**
 * Chaos Drill 7 (Target Architecture v2.7 section 6):
 * "Truncated Log A tail behind Witness B -> verify recovery stays fail-closed
 * (temporarily unavailable)."
 *
 * The drill truncates Log A behind the witness by every possible depth, then walks every other
 * corruption class of Log A, the decision mutexes, the payload blobs and Witness B. Each one
 * must surface as RecoveryFailClosedError and never as a reconstructed state. It also checks
 * that mutating entry points (reconcile, plain writes, coordinator publication and takeover)
 * do not turn a corrupted ledger back into one that grants access, and that the availability
 * side still holds: a Log A tail AHEAD of the witness reconstructs, restricts from it apply and
 * unwitnessed COMMITs grant nothing.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { LogAEntry } from "../../src/contract/jan-v1-contract.js";
import {
  PreconditionFailedError,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  canonicalJson,
  decisionKey,
  sha256Hex,
} from "../../src/ledger/wal.js";
import {
  ChaosObjectStore,
  ChaosWitnessStore,
  TOKENS,
  auditLedger,
  grant,
  makeApproval,
  makeWorld,
  pointerPayload,
  readLog,
  recordEvidence,
  resolvePlay,
} from "./support/index.js";
import type { CardScan, ChaosWorld, PlayReason } from "./support/index.js";

const ED = { a: "edition-aster", b: "edition-birch", c: "edition-cedar" } as const;
const COPY_A3 = "copy-aster-0003";
const ORDER_9 = "order-0009";
const GENESIS_HASH = "0".repeat(64);
const BASE_HEAD_SEQ = 12;

const evidence: Record<string, number | string> = {};
const count = (key: string, by = 1): void => {
  evidence[key] = Number(evidence[key] ?? 0) + by;
};

// ---- Local helpers (not in the shared support layer) ----

/** Log A object key for a sequence number (mirrors the private key layout in wal.ts). */
function logKey(seq: number): string {
  return `log/seq-${String(seq).padStart(12, "0")}.json`;
}

/** Recompute entry_hash for a set of entry fields, exactly as the ledger does. */
function seal(fields: Omit<LogAEntry, "entry_hash">): LogAEntry {
  return { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
}

/**
 * Hostile rewrite: apply `mutate` to every entry from `fromSeq` on and re-link the hash chain
 * so that it is internally consistent again. Returns the new last entry.
 */
function relinkFrom(store: ChaosObjectStore, fromSeq: number, mutate: (e: LogAEntry) => LogAEntry): LogAEntry {
  const entries = readLog(store);
  let prevHash = fromSeq > 1 ? entries[fromSeq - 2]!.entry_hash : GENESIS_HASH;
  let last: LogAEntry | undefined;
  for (const original of entries.slice(fromSeq - 1)) {
    const { entry_hash: _stale, ...rest } = mutate(original);
    last = seal({ ...rest, prev_hash: prevHash });
    store.tamper(logKey(last.seq), JSON.stringify(last));
    prevHash = last.entry_hash;
  }
  if (!last) throw new Error(`nothing to relink from seq ${fromSeq}`);
  return last;
}

/** Append a correctly chained raw entry, bypassing every ledger-side check. */
function appendRaw(
  store: ChaosObjectStore,
  partial: Omit<LogAEntry, "seq" | "prev_hash" | "entry_hash" | "ts">,
): LogAEntry {
  const entries = readLog(store);
  const prev = entries[entries.length - 1];
  const entry = seal({
    ...partial,
    seq: (prev?.seq ?? 0) + 1,
    prev_hash: prev?.entry_hash ?? GENESIS_HASH,
    ts: "2027-01-05T12:00:00.000Z",
  });
  store.tamper(logKey(entry.seq), JSON.stringify(entry));
  return entry;
}

/** Point Witness B at an entry, as if that entry had been witnessed normally. */
function forceWitnessTo(witness: ChaosWitnessStore, entry: LogAEntry): void {
  witness.forceHead({
    epoch: entry.epoch,
    seq: entry.seq,
    head_hash: entry.entry_hash,
    updated_at: "2027-01-05T12:00:00.000Z",
  });
}

/** Destroy the last k Log A entries (bucket data loss behind the witness). */
function truncateTail(store: ChaosObjectStore, k: number): void {
  const keys = store.keys("log/seq-");
  for (const key of keys.slice(keys.length - k)) store.destroy(key);
}

/**
 * Model of the public play endpoint. Any RecoveryFailClosedError is answered as
 * "temporarily unavailable"; nothing else is swallowed.
 */
async function publicPlay(ledger: TwoPhaseLedger, scan: CardScan): Promise<{ allowed: boolean; reason: PlayReason }> {
  try {
    return resolvePlay(await ledger.reconstruct(), scan);
  } catch (err) {
    if (err instanceof RecoveryFailClosedError) return { allowed: false, reason: "unavailable" };
    throw err;
  }
}

const ALL_SCANS: CardScan[] = [
  { editionId: ED.a },
  { editionId: ED.a, copyId: COPY_A3 },
  { editionId: ED.a, orderId: ORDER_9 },
  { editionId: ED.b },
  { editionId: ED.c },
];

/** reconstruct() must throw RecoveryFailClosedError, must not yield a state, and nothing plays. */
async function expectFailClosed(ledger: TwoPhaseLedger, pattern?: RegExp): Promise<void> {
  let state: unknown = "no-state-returned";
  let error: unknown;
  try {
    state = await ledger.reconstruct();
  } catch (err) {
    error = err;
  }
  expect(state).toBe("no-state-returned");
  expect(error).toBeInstanceOf(RecoveryFailClosedError);
  if (pattern) expect((error as Error).message).toMatch(pattern);
  for (const scan of ALL_SCANS) {
    expect(await publicPlay(ledger, scan)).toEqual({ allowed: false, reason: "unavailable" });
  }
  count("fail_closed_assertions");
}

interface Host {
  logA: ChaosObjectStore;
  witness: ChaosWitnessStore;
  ledger: TwoPhaseLedger;
}

/** Independent copy of a world's Log A and Witness B, with a fresh ledger over them. */
function fork(w: ChaosWorld): Host {
  const logA = ChaosObjectStore.fromSnapshot(w.logA.snapshot());
  const witness = w.witness.clone();
  return { logA, witness, ledger: new TwoPhaseLedger(logA, witness, { now: w.clock.now }) };
}

/**
 * Twelve fully witnessed entries:
 *  1-2  publish A          3-4  publish B        5  WITHDRAW B
 *  6-7  REINSTATE B proposed then ABORTed         8-9 BATCH_MINTED
 *  10   WITHDRAW_COPY      11   PROPOSE pointer C (never decided)   12 DELETE_ORDER
 */
async function buildBase(): Promise<ChaosWorld> {
  const w = makeWorld();
  const L = w.ledger;
  await grant(L, "op-pub-a", "EDITION_POINTER_SET", pointerPayload(ED.a));
  await grant(L, "op-pub-b", "EDITION_POINTER_SET", pointerPayload(ED.b));
  await L.recordRestriction({ epoch: 1, op_id: "op-wd-b", op_type: "WITHDRAW_EDITION", payload: { edition_id: ED.b } });
  const re = await L.proposeGrant({
    epoch: 1,
    op_id: "op-re-b",
    op_type: "REINSTATE_EDITION",
    payload: { edition_id: ED.b },
  });
  await L.abortGrant({ epoch: 1, op_id: "op-re-b", ref_seq: re.entry.seq });
  await grant(L, "op-batch-1", "BATCH_MINTED", { batch_id: "batch-0001", edition_id: ED.a, size: 50 });
  await L.recordRestriction({ epoch: 1, op_id: "op-wd-copy", op_type: "WITHDRAW_COPY", payload: { copy_id: COPY_A3 } });
  await L.proposeGrant({ epoch: 1, op_id: "op-pending-c", op_type: "EDITION_POINTER_SET", payload: pointerPayload(ED.c) });
  await L.recordRestriction({ epoch: 1, op_id: "op-del-9", op_type: "DELETE_ORDER", payload: { order_id: ORDER_9 } });
  return w;
}

function proposalOf(store: ChaosObjectStore, opId: string): LogAEntry {
  const p = readLog(store).find((e) => e.kind === "PROPOSE" && e.op_id === opId);
  if (!p) throw new Error(`no PROPOSE for ${opId}`);
  return p;
}

afterAll(() => {
  recordEvidence("drill-07-truncated-log-fail-closed", { status: "completed", ...evidence });
});

describe("Drill 7: truncated Log A tail behind Witness B stays fail-closed", () => {
  it("baseline: the intact ledger reconstructs and serves the expected play decisions", async () => {
    const w = await buildBase();
    const state = await w.ledger.reconstruct();
    expect(state.logASeq).toBe(BASE_HEAD_SEQ);
    expect(state.witnessedSeq).toBe(BASE_HEAD_SEQ);
    expect(await publicPlay(w.ledger, { editionId: ED.a })).toEqual({ allowed: true, reason: "active" });
    expect(await publicPlay(w.ledger, { editionId: ED.a, copyId: COPY_A3 })).toEqual({
      allowed: false,
      reason: "withdrawn_copy",
    });
    expect(await publicPlay(w.ledger, { editionId: ED.a, orderId: ORDER_9 })).toEqual({
      allowed: false,
      reason: "deleted_order",
    });
    expect(await publicPlay(w.ledger, { editionId: ED.b })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    expect(await publicPlay(w.ledger, { editionId: ED.c })).toEqual({ allowed: false, reason: "unavailable" });
    expect(auditLedger(w.logA, w.witness.peekHead()).chainViolations).toEqual([]);
  });

  it("fails closed for every truncation depth k = 1..head, including a completely empty Log A", async () => {
    const w = await buildBase();
    for (let k = 1; k <= BASE_HEAD_SEQ; k++) {
      const host = fork(w);
      truncateTail(host.logA, k);
      expect(host.logA.keys("log/seq-")).toHaveLength(BASE_HEAD_SEQ - k);
      await expectFailClosed(host.ledger, /truncated behind Witness B/);
      // The independent audit sees the same break.
      expect(auditLedger(host.logA, host.witness.peekHead()).chainViolations.join("|")).toMatch(/ahead of Log A/);
      count("truncation_depths_checked");
    }
  });

  it("fails closed when the whole Log A prefix (entries, decisions and payloads) is destroyed", async () => {
    const w = await buildBase();
    const host = fork(w);
    host.logA.destroyPrefix("");
    expect(host.logA.keys()).toEqual([]);
    await expectFailClosed(host.ledger, /truncated behind Witness B/);
  });

  it("reconcilePendingDecisions does not repair a truncated tail and grants nothing", async () => {
    const w = await buildBase();
    for (const k of [1, 2, 5]) {
      const host = fork(w);
      truncateTail(host.logA, k);
      const before = host.logA.keys("log/seq-").length;
      // Depending on what was cut, reconcile either finds nothing to do or tries to re-drive an
      // orphaned decision and is refused by the witness. It must never leave a usable ledger.
      let drivenCommits: string[] = [];
      try {
        drivenCommits = (await host.ledger.reconcilePendingDecisions(1)).drivenCommits;
      } catch {
        // Refused by the witness (sequence regression): nothing was made dual-durable.
      }
      expect(drivenCommits).toEqual([]);
      expect(host.witness.peekHead()?.seq).toBe(BASE_HEAD_SEQ);
      expect(host.logA.keys("log/seq-").length).toBeLessThan(BASE_HEAD_SEQ);
      expect(host.logA.keys("log/seq-").length).toBeGreaterThanOrEqual(before);
      await expectFailClosed(host.ledger, /truncated behind Witness B/);
      count("reconcile_non_repair_checks");
    }
  });

  it("a write that lands short of the witness head cannot move the witness back (k >= 2)", async () => {
    const w = await buildBase();
    const host = fork(w);
    truncateTail(host.logA, 3);
    const res = await host.ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-after-truncation",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: ED.a },
    });
    expect(res.witnessed).toBe(false);
    expect(host.witness.regressionsRejected).toBe(1);
    expect(host.witness.peekHead()?.seq).toBe(BASE_HEAD_SEQ);
    await expectFailClosed(host.ledger, /truncated behind Witness B/);
    await expect(
      host.ledger.proposeGrant({
        epoch: 1,
        op_id: "op-pub-after-truncation",
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(ED.c),
      }),
    ).rejects.toBeInstanceOf(PreconditionFailedError);
    await expectFailClosed(host.ledger, /truncated behind Witness B/);
  });

  // FINDING: a truncated Log A tail is silently "healed" by the next ordinary write, and the
  // lost withdrawal becomes playable. appendLogA() never compares the Log A tail with the
  // Witness B head, and the witness accepts a head at the SAME seq with a DIFFERENT head_hash
  // (only seq < head.seq is rejected). Repro: publish X (seq 1-2), WITHDRAW X (seq 3, witnessed);
  // destroy log/seq-...3; reconstruct() fails closed as required; then any writer records an
  // unrelated restriction, which is appended at seq 3 and overwrites the witness head at seq 3.
  // reconstruct() now succeeds and X is "active". Expected: still fail closed (the witness must
  // refuse to replace a head at an equal seq with a different hash, or the writer must verify
  // the witnessed prefix before appending).
  it.fails("FINDING: an ordinary write after a 1-entry truncation must not heal the log and resurrect the lost withdrawal", async () => {
    const w = makeWorld({ withPrimaryHook: false });
    await grant(w.ledger, "op-pub-x", "EDITION_POINTER_SET", pointerPayload("edition-x"));
    await w.ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-x",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "edition-x" },
    });
    expect(resolvePlay(await w.ledger.reconstruct(), { editionId: "edition-x" }).reason).toBe("withdrawn_edition");

    truncateTail(w.logA, 1);
    await expect(w.ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);

    await w.ledger
      .recordRestriction({
        epoch: 1,
        op_id: "op-wd-unrelated",
        op_type: "WITHDRAW_EDITION",
        payload: { edition_id: "edition-unrelated" },
      })
      .catch(() => undefined);

    const play = await publicPlay(w.newLedger(), { editionId: "edition-x" });
    expect(play).toEqual({ allowed: false, reason: "unavailable" });
  });

  // FINDING (same root cause, reached through reconcile): when the truncated tail entry is a
  // WITHDRAW and an orphaned decisions/<op_id>.json exists, reconcilePendingDecisions() appends
  // the orphan's sequenced entry at the lost seq and re-witnesses at that seq, so the "repair"
  // both erases the withdrawal and (for an orphaned COMMIT) grants. Repro: publish X; PROPOSE
  // pointer Z, write the COMMIT mutex and crash before the sequenced COMMIT; WITHDRAW X
  // (witnessed); destroy that last entry; reconcile. X and Z both play afterwards.
  it.fails("FINDING: reconcilePendingDecisions must not heal a truncated tail by re-driving an orphaned decision into the lost seq", async () => {
    const w = makeWorld({ withPrimaryHook: false });
    await grant(w.ledger, "op-pub-x", "EDITION_POINTER_SET", pointerPayload("edition-x"));
    const prop = await w.ledger.proposeGrant({
      epoch: 1,
      op_id: "op-pub-z",
      op_type: "EDITION_POINTER_SET",
      payload: pointerPayload("edition-z"),
    });
    await w.ledger.writeAtomicDecision({ op_id: "op-pub-z", decision: "COMMIT", ref_seq: prop.entry.seq });
    await w.ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-x",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "edition-x" },
    });
    truncateTail(w.logA, 1);
    await expect(w.ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);

    await w.ledger.reconcilePendingDecisions(1).catch(() => undefined);

    expect(await publicPlay(w.newLedger(), { editionId: "edition-x" })).toEqual({
      allowed: false,
      reason: "unavailable",
    });
    expect(await publicPlay(w.newLedger(), { editionId: "edition-z" })).toEqual({
      allowed: false,
      reason: "unavailable",
    });
  });
});

describe("Drill 7: every other corruption class also fails closed", () => {
  it("missing middle entry (sequence gap), for every interior position", async () => {
    const w = await buildBase();
    for (let seq = 1; seq < BASE_HEAD_SEQ; seq++) {
      const host = fork(w);
      expect(host.logA.destroy(logKey(seq))).toBe(true);
      await expectFailClosed(host.ledger, /Sequence gap in Log A/);
      await host.ledger.reconcilePendingDecisions(1).catch(() => undefined);
      await expectFailClosed(host.ledger, /Sequence gap in Log A/);
      count("sequence_gap_positions_checked");
    }
  });

  it("tampered entry body (entry_hash mismatch): un-withdrawing by editing the RESTRICT payload", async () => {
    const w = await buildBase();
    const host = fork(w);
    const wd = readLog(host.logA).find((e) => e.op_id === "op-wd-b")!;
    // Redirect the withdrawal of B to a harmless id, keeping the recorded entry_hash.
    host.logA.tamper(logKey(wd.seq), JSON.stringify({ ...wd, payload: { edition_id: "edition-nobody" } }));
    await expectFailClosed(host.ledger, /Corrupt entry_hash/);

    // Flipping the kind of an ABORT to COMMIT in place is caught the same way.
    const host2 = fork(w);
    const abort = readLog(host2.logA).find((e) => e.kind === "ABORT" && e.op_id === "op-re-b")!;
    host2.logA.tamper(logKey(abort.seq), JSON.stringify({ ...abort, kind: "COMMIT" }));
    await expectFailClosed(host2.ledger, /Corrupt entry_hash/);
  });

  it("entry rewritten with a fresh entry_hash but not re-linked (hash-chain fork)", async () => {
    const w = await buildBase();
    const host = fork(w);
    const wd = readLog(host.logA).find((e) => e.op_id === "op-wd-b")!;
    const { entry_hash: _old, ...rest } = wd;
    host.logA.tamper(logKey(wd.seq), JSON.stringify(seal({ ...rest, payload: { edition_id: "edition-nobody" } })));
    await expectFailClosed(host.ledger, new RegExp(`Hash-chain fork at seq ${wd.seq + 1}`));
  });

  it("fully re-linked fork of the witnessed prefix is caught by the Witness B head_hash", async () => {
    const w = await buildBase();
    const host = fork(w);
    const wd = readLog(host.logA).find((e) => e.op_id === "op-wd-b")!;
    relinkFrom(host.logA, wd.seq, (e) =>
      e.seq === wd.seq ? { ...e, payload: { edition_id: "edition-nobody" } } : e,
    );
    // The forged chain is internally perfect: only the witness disagrees.
    const audit = auditLedger(host.logA, host.witness.peekHead());
    expect(audit.chainViolations).toEqual([`witness head_hash mismatch at seq ${BASE_HEAD_SEQ}`]);
    await expectFailClosed(host.ledger, /Witness B head_hash mismatch/);
    await host.ledger.reconcilePendingDecisions(1).catch(() => undefined);
    await expectFailClosed(host.ledger, /Witness B head_hash mismatch/);
  });

  it("re-linked fork that also drops the withdrawal entirely (shorter forged log)", async () => {
    const w = await buildBase();
    const host = fork(w);
    // Rebuild Log A without the WITHDRAW B entry and with every later entry renumbered.
    const kept = readLog(host.logA).filter((e) => e.op_id !== "op-wd-b" && e.op_id !== "op-re-b");
    host.logA.destroyPrefix("log/seq-");
    let prevHash = GENESIS_HASH;
    kept.forEach((e, i) => {
      const { entry_hash: _old, ...rest } = e;
      const forged = seal({ ...rest, seq: i + 1, prev_hash: prevHash });
      host.logA.tamper(logKey(forged.seq), JSON.stringify(forged));
      prevHash = forged.entry_hash;
    });
    await expectFailClosed(host.ledger);
  });

  it("Witness B head_hash mismatch and a witness seq beyond Log A", async () => {
    const w = await buildBase();
    const head = w.witness.peekHead()!;

    const host = fork(w);
    host.witness.forceHead({ ...head, head_hash: sha256Hex("some-other-history") });
    await expectFailClosed(host.ledger, /Witness B head_hash mismatch/);

    const host2 = fork(w);
    host2.witness.forceHead({ ...head, seq: head.seq + 1 });
    await expectFailClosed(host2.ledger, /truncated behind Witness B/);

    // A witness head that points at an earlier entry with the wrong hash is rejected too.
    const host3 = fork(w);
    host3.witness.forceHead({ ...head, seq: head.seq - 4 });
    await expectFailClosed(host3.ledger, /Witness B head_hash mismatch/);
  });

  it("epoch regression inside an otherwise valid chain, and stale-epoch writes are refused up front", async () => {
    const w = await buildBase();
    const host = fork(w);
    const bump = await host.ledger.recordRestriction({
      epoch: 2,
      op_id: "op-epoch-2",
      op_type: "EPOCH_INCREMENT",
      payload: { new_epoch: 2 },
    });
    expect(bump.witnessed).toBe(true);
    expect((await host.ledger.reconstruct()).epoch).toBe(2);

    // The writer refuses a stale epoch outright.
    await expect(
      host.ledger.proposeGrant({
        epoch: 1,
        op_id: "op-stale-epoch",
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(ED.c),
      }),
    ).rejects.toBeInstanceOf(PreconditionFailedError);
    expect((await host.ledger.reconstruct()).logASeq).toBe(BASE_HEAD_SEQ + 1);

    // A hostile, correctly chained and "witnessed" epoch-1 entry after epoch 2 fails closed.
    const forged = appendRaw(host.logA, {
      epoch: 1,
      kind: "RESTRICT",
      op_id: "op-forged-old-epoch",
      op_type: "DELETE_ORDER",
      payload: { order_id: "order-forged" },
    });
    forceWitnessTo(host.witness, forged);
    await expectFailClosed(host.ledger, /Epoch regression at seq 14/);
  });

  it("missing or tampered payload blob for a PROPOSE (committed, aborted and undecided)", async () => {
    const w = await buildBase();
    for (const opId of ["op-pub-a", "op-re-b", "op-pending-c", "op-batch-1"]) {
      const missing = fork(w);
      const prop = proposalOf(missing.logA, opId);
      expect(missing.logA.destroy(prop.payload_blob_key!)).toBe(true);
      await expectFailClosed(missing.ledger, /Missing replayable payload blob/);
      await missing.ledger.reconcilePendingDecisions(1).catch(() => undefined);
      await expectFailClosed(missing.ledger, /Missing replayable payload blob/);

      const tampered = fork(w);
      const body = tampered.logA.peek(prop.payload_blob_key!)!.body;
      // Hostile but well-formed JSON: retarget the grant at another edition.
      tampered.logA.tamper(prop.payload_blob_key!, body.replace(/edition-[a-z]+/, "edition-hijack"));
      expect(tampered.logA.peek(prop.payload_blob_key!)!.body).not.toBe(body);
      await expectFailClosed(tampered.ledger, /Corrupt payload blob digest/);
      count("payload_blob_cases_checked", 2);
    }
  });

  it("all payload blobs destroyed at once (payloads/ prefix lost)", async () => {
    const w = await buildBase();
    const host = fork(w);
    expect(host.logA.destroyPrefix("payloads/")).toBe(5);
    await expectFailClosed(host.ledger, /Missing replayable payload blob/);
  });

  it("deleted or tampered decisions/<op_id>.json for a sequenced COMMIT", async () => {
    const w = await buildBase();
    for (const opId of ["op-pub-a", "op-pub-b", "op-batch-1"]) {
      const deleted = fork(w);
      expect(deleted.logA.destroy(decisionKey(opId))).toBe(true);
      await expectFailClosed(deleted.ledger, /Atomic decision mutex mismatch/);
      const r = await deleted.ledger.reconcilePendingDecisions(1);
      expect(r).toEqual({ drivenCommits: [], drivenAborts: [] });
      await expectFailClosed(deleted.ledger, /Atomic decision mutex mismatch/);

      const tampered = fork(w);
      const body = JSON.parse(tampered.logA.peek(decisionKey(opId))!.body) as Record<string, unknown>;
      // Same decision, different bytes: the sequenced decision_hash no longer matches.
      tampered.logA.tamper(decisionKey(opId), canonicalJson({ ...body, decided_at: "2027-02-01T00:00:00.000Z" }));
      await expectFailClosed(tampered.ledger, /Atomic decision mutex mismatch/);
      count("decision_mutex_cases_checked", 2);
    }
  });

  it("deleting a COMMIT mutex and then sealing an ABORT for the same op cannot produce a usable ledger", async () => {
    const w = await buildBase();
    const host = fork(w);
    const prop = proposalOf(host.logA, "op-pub-a");
    host.logA.destroy(decisionKey("op-pub-a"));
    // With the mutex gone the If-None-Match guard no longer protects the op.
    await host.ledger.abortGrant({ epoch: 1, op_id: "op-pub-a", ref_seq: prop.seq });
    // The sequenced COMMIT now disagrees with the mutex (and a second sequenced decision exists).
    await expectFailClosed(host.ledger, /Atomic decision mutex mismatch for op-pub-a/);
    expect(auditLedger(host.logA, host.witness.peekHead()).duplicateDecisions).toEqual(["op-pub-a"]);
  });

  it("forged decision flipping a sequenced ABORT to COMMIT", async () => {
    const w = await buildBase();
    const host = fork(w);
    const original = JSON.parse(host.logA.peek(decisionKey("op-re-b"))!.body) as Record<string, unknown>;
    expect(original.decision).toBe("ABORT");
    host.logA.tamper(decisionKey("op-re-b"), canonicalJson({ ...original, decision: "COMMIT" }));
    await expectFailClosed(host.ledger, /Atomic decision mutex mismatch for op-re-b/);

    const commitsBefore = auditLedger(host.logA, host.witness.peekHead()).commits;
    const r = await host.ledger.reconcilePendingDecisions(1);
    expect(r.drivenCommits).toEqual([]);
    expect(auditLedger(host.logA, host.witness.peekHead()).commits).toBe(commitsBefore);
    await expectFailClosed(host.ledger, /Atomic decision mutex mismatch for op-re-b/);

    // A late commitGrant for the aborted reinstatement is still refused by the mutex.
    const prop = proposalOf(host.logA, "op-re-b");
    await expect(host.ledger.commitGrant({ epoch: 1, op_id: "op-re-b", ref_seq: prop.seq })).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );
    await expectFailClosed(host.ledger);
  });

  it("forged decision flipping a sequenced COMMIT to ABORT also fails closed (no silent state change)", async () => {
    const w = await buildBase();
    const host = fork(w);
    const original = JSON.parse(host.logA.peek(decisionKey("op-pub-a"))!.body) as Record<string, unknown>;
    host.logA.tamper(decisionKey("op-pub-a"), canonicalJson({ ...original, decision: "ABORT" }));
    await expectFailClosed(host.ledger, /Atomic decision mutex mismatch for op-pub-a/);
  });

  it("duplicate sequenced decision (COMMIT+COMMIT, ABORT+COMMIT, COMMIT+ABORT), even when witnessed", async () => {
    const w = await buildBase();
    const cases: Array<{ opId: string; kind: "COMMIT" | "ABORT" }> = [
      { opId: "op-batch-1", kind: "COMMIT" },
      { opId: "op-re-b", kind: "COMMIT" },
      { opId: "op-pub-a", kind: "ABORT" },
    ];
    for (const c of cases) {
      const host = fork(w);
      const prop = proposalOf(host.logA, c.opId);
      const forged = appendRaw(host.logA, {
        epoch: 1,
        kind: c.kind,
        op_id: c.opId,
        ref_seq: prop.seq,
        decision_hash: sha256Hex(host.logA.peek(decisionKey(c.opId))!.body),
      });
      // Unwitnessed forged tail: fails closed.
      await expectFailClosed(host.ledger, /Duplicate sequenced decision/);
      // Even if the forger got it witnessed: fails closed.
      forceWitnessTo(host.witness, forged);
      await expectFailClosed(host.ledger, /Duplicate sequenced decision/);
      expect(auditLedger(host.logA, host.witness.peekHead()).duplicateDecisions).toEqual([c.opId]);
      count("duplicate_decision_cases_checked");
    }
  });

  it("forged COMMIT with no PROPOSE, or pointing at the wrong PROPOSE, fails closed", async () => {
    const w = await buildBase();

    const host = fork(w);
    const ghost = await host.ledger.writeAtomicDecision({ op_id: "op-ghost", decision: "COMMIT", ref_seq: 1 });
    appendRaw(host.logA, { epoch: 1, kind: "COMMIT", op_id: "op-ghost", ref_seq: 1, decision_hash: ghost.hash });
    await expectFailClosed(host.ledger, /COMMIT op-ghost invalid proposal association/);

    const host2 = fork(w);
    const pending = proposalOf(host2.logA, "op-pending-c");
    const dec = await host2.ledger.writeAtomicDecision({ op_id: "op-pending-c", decision: "COMMIT", ref_seq: 1 });
    appendRaw(host2.logA, { epoch: 1, kind: "COMMIT", op_id: "op-pending-c", ref_seq: 1, decision_hash: dec.hash });
    expect(pending.seq).not.toBe(1);
    await expectFailClosed(host2.ledger, /COMMIT op-pending-c invalid proposal association/);
  });

  it("duplicate PROPOSE for one op_id fails closed", async () => {
    const w = await buildBase();
    const host = fork(w);
    const prop = proposalOf(host.logA, "op-pub-a");
    appendRaw(host.logA, {
      epoch: 1,
      kind: "PROPOSE",
      op_id: "op-pub-a",
      op_type: "EDITION_POINTER_SET",
      payload_sha256: prop.payload_sha256,
      payload_blob_key: prop.payload_blob_key,
    });
    await expectFailClosed(host.ledger, /Duplicate PROPOSE/);
  });

  it("Witness B unreachable: fail closed, reconcile cannot proceed, and service returns intact afterwards", async () => {
    const w = await buildBase();
    const host = fork(w);
    const digestBefore = JSON.stringify(readLog(host.logA));
    host.witness.unavailable = true;
    await expectFailClosed(host.ledger, /Witness B unreachable/);
    await expect(host.ledger.reconcilePendingDecisions(1)).rejects.toThrow(/Witness B unavailable/);
    // Reconcile released its lock and wrote nothing.
    expect(host.logA.keys("locks/")).toEqual([]);
    expect(JSON.stringify(readLog(host.logA))).toBe(digestBefore);
    await expectFailClosed(host.ledger, /Witness B unreachable/);

    // A transient read failure behaves the same and clears by itself.
    host.witness.unavailable = false;
    host.witness.failNextReads(1);
    await expect(host.ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    const state = await host.ledger.reconstruct();
    expect(state.witnessedSeq).toBe(BASE_HEAD_SEQ);
    expect(resolvePlay(state, { editionId: ED.a })).toEqual({ allowed: true, reason: "active" });
    expect(resolvePlay(state, { editionId: ED.b }).allowed).toBe(false);
  });

  it("orphaned-decision repair during a witness outage leaves only an unwitnessed COMMIT, which grants nothing", async () => {
    const w = await buildBase();
    const host = fork(w);
    const pending = proposalOf(host.logA, "op-pending-c");
    await host.ledger.writeAtomicDecision({ op_id: "op-pending-c", decision: "COMMIT", ref_seq: pending.seq });
    host.witness.unavailable = true;
    await expect(host.ledger.reconcilePendingDecisions(1)).rejects.toThrow(/Witness B unavailable/);
    await expectFailClosed(host.ledger, /Witness B unreachable/);
    host.witness.unavailable = false;

    const state = await host.ledger.reconstruct();
    expect(state.logASeq).toBe(BASE_HEAD_SEQ + 1);
    expect(state.witnessedSeq).toBe(BASE_HEAD_SEQ);
    expect(state.pendingLogACommits.has("op-pending-c")).toBe(true);
    expect(resolvePlay(state, { editionId: ED.c })).toEqual({ allowed: false, reason: "unavailable" });
  });

  // FINDING (low severity, error typing only): unparseable bytes in a Log A entry do make
  // reconstruct() throw and no state is returned, but the error is a raw SyntaxError (or a
  // ZodError for well-formed JSON with a wrong shape), not RecoveryFailClosedError. A caller that
  // maps RecoveryFailClosedError to "temporarily unavailable", as the architecture describes,
  // would answer these corruptions with an unhandled 500 instead. Repro: overwrite any
  // log/seq-*.json (or decisions/*.json) with "not json" and call reconstruct().
  it.fails("FINDING: unparseable Log A entry or decision bytes should surface as RecoveryFailClosedError", async () => {
    const w = await buildBase();
    const host = fork(w);
    host.logA.tamper(logKey(4), "\u0000\u0000 not json");
    await expectFailClosed(host.ledger);
  });

  it("unparseable or wrongly shaped entry, decision or payload bytes still throw and never yield a state", async () => {
    const w = await buildBase();
    const corruptions: Array<(h: Host) => void> = [
      (h) => h.logA.tamper(logKey(4), "\u0000\u0000 not json"),
      (h) => h.logA.tamper(logKey(4), JSON.stringify({ seq: 4, kind: "COMMIT" })),
      (h) => h.logA.tamper(decisionKey("op-pub-a"), "{"),
      (h) => h.logA.tamper(decisionKey("op-pub-a"), JSON.stringify({ op_id: "op-pub-a", decision: "MAYBE" })),
      (h) => h.logA.tamper(logKey(BASE_HEAD_SEQ), ""),
    ];
    for (const corrupt of corruptions) {
      const host = fork(w);
      corrupt(host);
      let state: unknown = "no-state-returned";
      await host.ledger.reconstruct().then(
        (s) => {
          state = s;
        },
        () => undefined,
      );
      expect(state).toBe("no-state-returned");
      await expect(host.ledger.reconstruct()).rejects.toThrow();
      count("unparseable_cases_checked");
    }
  });
});

describe("Drill 7: mutating entry points do not repair a corrupted ledger into granting access", () => {
  const publication = (w: ChaosWorld, opId: string) => ({
    holderId: "holder-release",
    tokenId: "token-release",
    token: TOKENS.release,
    opId,
    intentId: `intent-${opId}`,
    approval: makeApproval({ edition_id: ED.c }),
    minShellVersion: "1.0.0",
    publicationRev: 1,
    primary: w.primary,
    pollIntervalMs: 0,
    retryBackoffMs: 0,
  });

  it("coordinator forward publication over a truncated log never reaches LIVE_VERIFIED", async () => {
    const w = await buildBase();
    truncateTail(w.logA, 2);
    await expectFailClosed(w.newLedger(), /truncated behind Witness B/);

    await expect(w.coordinator.executeForwardPublication(publication(w, "op-fwd-c"))).rejects.toThrow();
    expect(w.primary.pointers.has(ED.c)).toBe(false);
    expect(w.primary.trace).not.toContain("activate");
    expect(await w.ledger.getDecision("op-fwd-c")).toBeNull();
    await expectFailClosed(w.newLedger(), /truncated behind Witness B/);
  });

  it("coordinator forward publication over a decision-mutex corruption never reaches LIVE_VERIFIED", async () => {
    const w = await buildBase();
    w.logA.destroy(decisionKey("op-pub-a"));
    await expect(w.coordinator.executeForwardPublication(publication(w, "op-fwd-c"))).rejects.toBeInstanceOf(
      RecoveryFailClosedError,
    );
    expect(w.primary.pointers.has(ED.c)).toBe(false);
    expect(await w.ledger.getDecision("op-fwd-c")).toBeNull();
    await expectFailClosed(w.newLedger(), /Atomic decision mutex mismatch/);
  });

  // FINDING (same root cause as the write-heals-truncation finding, reached through the
  // coordinator): after a 2-entry truncation a failed publication leaves its PROPOSE at
  // head-1; the takeover's abortGrant then appends at exactly the witness seq and replaces the
  // witness head. The ledger reconstructs again with the two lost entries erased (here the
  // undecided PROPOSE at seq 11 and the DELETE_ORDER at seq 12). Expected: still fail closed.
  it.fails("FINDING: a coordinator takeover after truncation must not re-witness a forked tail", async () => {
    const w = await buildBase();
    truncateTail(w.logA, 2);
    await w.coordinator.executeForwardPublication(publication(w, "op-fwd-c")).catch(() => undefined);
    expect(await w.coordinator.readLease()).not.toBeNull();

    await w
      .newCoordinator()
      .recoverOrEmergencyRollback({
        newHolderId: "holder-takeover",
        newTokenId: "token-takeover",
        newToken: TOKENS.takeover,
        rollbackTargetDeploymentId: "dpl-A",
        rollbackTargetShellVersion: "1.0.0",
        primaryDbRecovered: true,
        primary: w.primary,
        activeEditionMinShellVersions: ["1.0.0"],
        pollIntervalMs: 0,
        retryBackoffMs: 0,
      })
      .catch(() => undefined);

    // The order deleted at the lost seq 12 must not become playable again.
    expect(await publicPlay(w.newLedger(), { editionId: ED.a, orderId: ORDER_9 })).toEqual({
      allowed: false,
      reason: "unavailable",
    });
  });
});

describe("Drill 7: availability side, a Log A tail AHEAD of Witness B", () => {
  it("reconstructs, applies restricts from the unwitnessed tail and grants nothing from unwitnessed COMMITs", async () => {
    const w = await buildBase();
    const L = w.ledger;

    // Proposals are witnessed while the witness is healthy.
    const pubC = await L.proposeGrant({
      epoch: 1,
      op_id: "op-pub-c",
      op_type: "EDITION_POINTER_SET",
      payload: pointerPayload(ED.c),
    });
    const reB = await L.proposeGrant({
      epoch: 1,
      op_id: "op-re-b-2",
      op_type: "REINSTATE_EDITION",
      payload: { edition_id: ED.b },
    });
    const witnessedAt = w.witness.peekHead()!.seq;
    expect(witnessedAt).toBe(BASE_HEAD_SEQ + 2);

    // Witness outage: everything from here lands in Log A only.
    w.witness.unavailable = true;
    const c1 = await L.commitGrant({ epoch: 1, op_id: "op-pub-c", ref_seq: pubC.entry.seq });
    const c2 = await L.commitGrant({ epoch: 1, op_id: "op-re-b-2", ref_seq: reB.entry.seq });
    const wd = await L.recordRestriction({
      epoch: 1,
      op_id: "op-wd-a",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: ED.a },
    });
    expect([c1.witnessed, c2.witnessed, wd.witnessed]).toEqual([false, false, false]);
    // The primary blocked playback before Log A was written and still holds it as pending.
    expect(w.primary.withdrawnEditions.has(ED.a)).toBe(true);
    expect(w.primary.pendingDurable.has(`WITHDRAW_EDITION:${ED.a}`)).toBe(true);

    await expectFailClosed(w.newLedger(), /Witness B unreachable/);
    w.witness.unavailable = false;

    const state = await w.newLedger().reconstruct();
    expect(state.witnessedSeq).toBe(witnessedAt);
    expect(state.logASeq).toBe(witnessedAt + 3);
    // Restrict from the unwitnessed tail applies.
    expect(resolvePlay(state, { editionId: ED.a })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    // Unwitnessed COMMITs grant nothing: C is not published, B is not reinstated.
    expect(resolvePlay(state, { editionId: ED.c })).toEqual({ allowed: false, reason: "unavailable" });
    expect(resolvePlay(state, { editionId: ED.b })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    expect([...state.pendingLogACommits].sort()).toEqual(["op-pub-c", "op-re-b-2"]);
    expect(auditLedger(w.logA, w.witness.peekHead()).unwitnessedDecisions.sort()).toEqual(["op-pub-c", "op-re-b-2"]);
    expect(auditLedger(w.logA, w.witness.peekHead()).chainViolations).toEqual([]);

    // Once the witness is back, reconcile makes the COMMITs dual-durable and only then do they grant.
    const r = await w.newLedger().reconcilePendingDecisions(1);
    expect(r.drivenCommits.sort()).toEqual(["op-pub-c", "op-re-b-2"]);
    const after = await w.newLedger().reconstruct();
    expect(after.pendingLogACommits.size).toBe(0);
    expect(resolvePlay(after, { editionId: ED.c })).toEqual({ allowed: true, reason: "active" });
    expect(resolvePlay(after, { editionId: ED.b })).toEqual({ allowed: true, reason: "active" });
    // The withdrawal that rode the unwitnessed tail is still in force.
    expect(resolvePlay(after, { editionId: ED.a })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    count("unwitnessed_tail_checks");
  });

  it("an unwitnessed tail on an otherwise empty witness (no head yet) reconstructs restrict-only", async () => {
    const w = makeWorld({ withPrimaryHook: false });
    w.witness.failNextCommits(1);
    const wd = await w.ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-first",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: ED.a },
    });
    expect(wd.witnessed).toBe(false);
    expect(w.witness.peekHead()).toBeNull();
    const state = await w.ledger.reconstruct();
    expect(state.witnessedSeq).toBe(0);
    expect(state.logASeq).toBe(1);
    expect(state.withdrawnEditions.has(ED.a)).toBe(true);
  });

  it("corruption inside the unwitnessed tail still fails closed", async () => {
    const w = await buildBase();
    const host = fork(w);
    host.witness.failNextCommits(1);
    const wd = await host.ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-a",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: ED.a },
    });
    expect(wd.witnessed).toBe(false);
    host.logA.tamper(logKey(wd.entry.seq), JSON.stringify({ ...wd.entry, payload: { edition_id: "edition-nobody" } }));
    await expectFailClosed(host.ledger, /Corrupt entry_hash/);
  });
});
