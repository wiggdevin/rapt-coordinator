/**
 * Chaos Drill 7 (Target Architecture v2.7 section 6):
 * "Truncated Log A tail behind Witness B -> verify recovery stays fail-closed
 * (temporarily unavailable)."
 *
 * The drill truncates Log A behind the witness by every possible depth, then walks every other
 * corruption class of Log A, the decision mutexes, the payload blobs and Witness B. None may
 * produce a reconstructed state or anything playable; most cases also require
 * RecoveryFailClosedError. It also checks
 * that mutating entry points (reconcile, plain writes, coordinator publication and takeover)
 * do not turn a corrupted ledger back into one that grants access, and that the availability
 * side still holds: a Log A tail AHEAD of the witness reconstructs, restricts from it apply and
 * unwitnessed COMMITs grant nothing.
 */
import { DecisionProof } from "../../../src/ledger/decision.js";
import { describe, expect, it } from "vitest";
import type { LogAEntry } from "../../../src/contract/jan-v1-contract.js";
import {
  PreconditionFailedError,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  canonicalJson,
  decisionKey,
  sha256Hex,
} from "../../../src/ledger/wal.js";
import {
  TOKENS,
  auditLedger,
  grant,
  makeApproval,
  makeWorld,
  pointerPayload,
  readLog,
  drillEvidence,
  unresolved,
  resolvePlay,
  decisionRecord,
  editDecision,
} from "../support/index.js";
import type { CardScan, ChaosWorld, PlayReason, DrillStore, DrillWitness, StoreFactory } from "../support/index.js";

export function defineDrill07(stores: StoreFactory): void {
  const ED = { a: "edition-aster", b: "edition-birch", c: "edition-cedar" } as const;
  const COPY_A3 = "copy-aster-0003";
  const ORDER_9 = "order-0009";
  const GENESIS_HASH = "0".repeat(64);
  const BASE_HEAD_SEQ = 12;

  const evidence: Record<string, number | string> = {};
  const count = (key: string, by = 1): void => {
    evidence[key] = Number(evidence[key] ?? 0) + by;
  };

  drillEvidence("drill-07-truncated-log-fail-closed", () => evidence, [
    "tail loss on a real R2 bucket with the real B2 Witness B, including its version history",
    "the public endpoint's actual response while recovery fails: src/ has no such endpoint",
  ]);

  /**
   * Every sequenced COMMIT/ABORT carries decision_hash, it equals the SHA-256 of the raw mutex
   * bytes, the mutex agrees on the decision and the entry references the op's PROPOSE.
   */
  async function expectDecisionHashes(store: DrillStore): Promise<void> {
    const entries = await readLog(store);
    const decided = entries.filter((e) => e.kind === "COMMIT" || e.kind === "ABORT");
    expect(decided.length).toBeGreaterThan(0);
    for (const e of decided) {
      const raw = (await store.peek(decisionKey(e.op_id)))!.body;
      expect(e.decision_hash, `${e.kind} ${e.op_id} decision_hash`).toBe(sha256Hex(raw));
      expect(decisionRecord(raw)).toMatchObject({ op_id: e.op_id, decision: e.kind });
      const proposal = entries.find((p) => p.kind === "PROPOSE" && p.op_id === e.op_id);
      if (proposal) expect(e.ref_seq).toBe(proposal.seq);
    }
  }

  // ---- Local helpers (not in the shared support layer) ----

  /**
   * A correctly signed decision that the ledger itself would refuse to write: what a
   * compromised signer could store. Returns its hash. These ledgers use the process-local key.
   */
  async function forgeDecision(
    host: Host,
    opId: string,
    decision: "COMMIT" | "ABORT",
    ref: { ref_seq?: number; ref_intent_id?: string },
  ): Promise<string> {
    const proposalHash = ref.ref_seq ? (await readLog(host.logA))[ref.ref_seq - 1]!.entry_hash : undefined;
    const body = new DecisionProof().seal({
      record: { op_id: opId, decision, ...ref, decided_at: "2027-02-01T00:00:00.000Z" },
      epoch: 1,
      proposalHash,
    });
    await host.logA.putIfAbsent(decisionKey(opId), body);
    return sha256Hex(body);
  }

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
  async function relinkFrom(store: DrillStore, fromSeq: number, mutate: (e: LogAEntry) => LogAEntry): Promise<LogAEntry> {
    const entries = await readLog(store);
    let prevHash = fromSeq > 1 ? entries[fromSeq - 2]!.entry_hash : GENESIS_HASH;
    let last: LogAEntry | undefined;
    for (const original of entries.slice(fromSeq - 1)) {
      const { entry_hash: _stale, ...rest } = mutate(original);
      last = seal({ ...rest, prev_hash: prevHash });
      await store.tamper(logKey(last.seq), JSON.stringify(last));
      prevHash = last.entry_hash;
    }
    if (!last) throw new Error(`nothing to relink from seq ${fromSeq}`);
    return last;
  }

  /** Append a correctly chained raw entry, bypassing every ledger-side check. */
  async function appendRaw(
    store: DrillStore,
    partial: Omit<LogAEntry, "seq" | "prev_hash" | "entry_hash" | "ts">,
  ): Promise<LogAEntry> {
    const entries = await readLog(store);
    const prev = entries[entries.length - 1];
    const entry = seal({
      ...partial,
      seq: (prev?.seq ?? 0) + 1,
      prev_hash: prev?.entry_hash ?? GENESIS_HASH,
      ts: "2027-01-05T12:00:00.000Z",
    });
    await store.tamper(logKey(entry.seq), JSON.stringify(entry));
    return entry;
  }

  /** Point Witness B at an entry, as if that entry had been witnessed normally. */
  async function forceWitnessTo(witness: DrillWitness, entry: LogAEntry): Promise<void> {
    await witness.forceHead({
      epoch: entry.epoch,
      seq: entry.seq,
      head_hash: entry.entry_hash,
      updated_at: "2027-01-05T12:00:00.000Z",
    });
  }

  /** Destroy the last k Log A entries (bucket data loss behind the witness). */
  async function truncateTail(store: DrillStore, k: number): Promise<void> {
    const keys = await store.keys("log/seq-");
    for (const key of keys.slice(keys.length - k)) await store.destroy(key);
  }

  /**
   * Model of the public play endpoint. Any RecoveryFailClosedError is answered as
   * "temporarily unavailable"; nothing else is swallowed.
   */
  async function publicPlay(ledger: TwoPhaseLedger, scan: CardScan, anyError = false): Promise<{ allowed: boolean; reason: PlayReason }> {
    try {
      return resolvePlay(await ledger.reconstruct(), scan);
    } catch (err) {
      if (anyError || err instanceof RecoveryFailClosedError) return { allowed: false, reason: "unavailable" };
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

  /**
   * Denial without prescribing the error class, which the architecture leaves open: no state is
   * returned and nothing plays. For forged logs that a stricter entry schema also rejects.
   */
  async function expectDenied(ledger: TwoPhaseLedger): Promise<void> {
    await expect(ledger.reconstruct()).rejects.toThrow();
    for (const scan of ALL_SCANS) {
      expect(await publicPlay(ledger, scan, true)).toEqual({ allowed: false, reason: "unavailable" });
    }
    count("fail_closed_assertions");
  }

  interface Host {
    logA: DrillStore;
    witness: DrillWitness;
    ledger: TwoPhaseLedger;
  }

  /** Independent copy of a world's Log A and Witness B, with a fresh ledger over them. */
  async function fork(w: ChaosWorld): Promise<Host> {
    const logA = stores.restore(await w.logA.snapshot());
    const witness = await w.witness.clone();
    return { logA, witness, ledger: new TwoPhaseLedger(logA, witness, { now: w.clock.now, cipher: w.cipher }) };
  }

  /**
   * Twelve fully witnessed entries:
   *  1-2  publish A          3-4  publish B        5  WITHDRAW B
   *  6-7  REINSTATE B proposed then ABORTed         8-9 BATCH_MINTED
   *  10   WITHDRAW_COPY      11   PROPOSE pointer C (never decided)   12 DELETE_ORDER
   */
  async function buildBase(): Promise<ChaosWorld> {
    const w = makeWorld({ stores });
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

  async function proposalOf(store: DrillStore, opId: string): Promise<LogAEntry> {
    const p = (await readLog(store)).find((e) => e.kind === "PROPOSE" && e.op_id === opId);
    if (!p) throw new Error(`no PROPOSE for ${opId}`);
    return p;
  }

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
      expect((await auditLedger(w.logA, await w.witness.peekHead())).chainViolations).toEqual([]);
      await expectDecisionHashes(w.logA);
    });

    it("fails closed for every truncation depth k = 1..head, including a completely empty Log A", async () => {
      const w = await buildBase();
      for (let k = 1; k <= BASE_HEAD_SEQ; k++) {
        const host = await fork(w);
        await truncateTail(host.logA, k);
        expect(await host.logA.keys("log/seq-")).toHaveLength(BASE_HEAD_SEQ - k);
        await expectFailClosed(host.ledger);
        // The independent audit sees the same break.
        expect((await auditLedger(host.logA, await host.witness.peekHead())).chainViolations.join("|")).toMatch(/ahead of Log A/);
        count("truncation_depths_checked");
      }
    });

    it("fails closed when the whole Log A prefix (entries, decisions and payloads) is destroyed", async () => {
      const w = await buildBase();
      const host = await fork(w);
      await host.logA.destroyPrefix("");
      expect(await host.logA.keys()).toEqual([]);
      await expectFailClosed(host.ledger);
    });

    it("reconcilePendingDecisions does not repair a truncated tail and grants nothing", async () => {
      const w = await buildBase();
      for (const k of [1, 2, 5]) {
        const host = await fork(w);
        await truncateTail(host.logA, k);
        const before = (await host.logA.keys("log/seq-")).length;
        // Depending on what was cut, reconcile either finds nothing to do or tries to re-drive an
        // orphaned decision and is refused by the witness. It must never leave a usable ledger.
        let drivenCommits: string[] = [];
        try {
          drivenCommits = (await host.ledger.reconcilePendingDecisions(1)).drivenCommits;
        } catch {
          // Refused by the witness (sequence regression): nothing was made dual-durable.
        }
        expect(drivenCommits).toEqual([]);
        expect((await host.witness.peekHead())?.seq).toBe(BASE_HEAD_SEQ);
        expect((await host.logA.keys("log/seq-")).length).toBeLessThan(BASE_HEAD_SEQ);
        expect((await host.logA.keys("log/seq-")).length).toBeGreaterThanOrEqual(before);
        await expectDenied(host.ledger);
        count("reconcile_non_repair_checks");
      }
    });

    it("a write refused at truncation depth 3 lands nothing and leaves Witness B unchanged", async () => {
      const w = await buildBase();
      const host = await fork(w);
      await truncateTail(host.logA, 3);
      const logBefore = await readLog(host.logA);
      const headBefore = await host.witness.peekHead();
      await expect(
        host.ledger.recordRestriction({
          epoch: 1,
          op_id: "op-wd-after-truncation",
          op_type: "WITHDRAW_EDITION",
          payload: { edition_id: ED.a },
        }),
      ).rejects.toThrow("Log A truncated behind Witness B");
      expect(await readLog(host.logA)).toEqual(logBefore);
      expect(headBefore?.seq).toBe(BASE_HEAD_SEQ);
      expect(await host.witness.peekHead()).toEqual(headBefore);
      await expectFailClosed(host.ledger);
      await expect(
        host.ledger.proposeGrant({
          epoch: 1,
          op_id: "op-pub-after-truncation",
          op_type: "EDITION_POINTER_SET",
          payload: pointerPayload(ED.c),
        }),
      ).rejects.toBeInstanceOf(RecoveryFailClosedError);
      await expectFailClosed(host.ledger);
    });

    /** Publish X, withdraw it (witnessed at seq 3), then lose that one entry. */
    async function truncatedWithdrawal(orphanedPublication: boolean): Promise<ChaosWorld> {
      const w = makeWorld({ stores, withPrimaryHook: false });
      await grant(w.ledger, "op-pub-x", "EDITION_POINTER_SET", pointerPayload("edition-x"));
      if (orphanedPublication) {
        const prop = await w.ledger.proposeGrant({
          epoch: 1,
          op_id: "op-pub-z",
          op_type: "EDITION_POINTER_SET",
          payload: pointerPayload("edition-z"),
        });
        await w.ledger.writeAtomicDecision({ op_id: "op-pub-z", decision: "COMMIT", ref_seq: prop.entry.seq });
      }
      await w.ledger.recordRestriction({
        epoch: 1,
        op_id: "op-wd-x",
        op_type: "WITHDRAW_EDITION",
        payload: { edition_id: "edition-x" },
      });
      expect(resolvePlay(await w.ledger.reconstruct(), { editionId: "edition-x" }).reason).toBe("withdrawn_edition");
      await truncateTail(w.logA, 1);
      await expectFailClosed(w.newLedger());
      return w;
    }

    const writeUnrelated = (w: ChaosWorld) =>
      w.ledger.recordRestriction({
        epoch: 1,
        op_id: "op-wd-unrelated",
        op_type: "WITHDRAW_EDITION",
        payload: { edition_id: "edition-unrelated" },
      });
    const DENIED = { allowed: false, reason: "unavailable" };
    const ACTIVE = { allowed: true, reason: "active" };

    // Guards against a write at the lost sequence passing the witness and bringing the edition back.
    it("an ordinary write after a 1-entry truncation does not resurrect the lost withdrawal", async () => {
        const w = await truncatedWithdrawal(false);
        await writeUnrelated(w).catch(() => undefined);
        expect(await publicPlay(w.newLedger(), { editionId: "edition-x" })).toEqual(DENIED);
      });

    // The same root cause through reconcile: it must not append the orphan's COMMIT at the lost seq.
    it("reconcile does not heal a truncated tail by re-driving an orphaned decision into the lost seq", async () => {
        const w = await truncatedWithdrawal(true);
        const logBefore = await readLog(w.logA);
        const headBefore = await w.witness.peekHead();
        expect(logBefore.some((e) => e.seq === headBefore!.seq), "the witnessed slot is lost").toBe(false);
        await w.ledger.reconcilePendingDecisions(1).catch(() => undefined);
        expect(await readLog(w.logA)).toEqual(logBefore);
        expect(await w.witness.peekHead()).toEqual(headBefore);
        expect(await publicPlay(w.newLedger(), { editionId: "edition-x" })).toEqual(DENIED);
        expect(await publicPlay(w.newLedger(), { editionId: "edition-z" })).toEqual(DENIED);
      });
  });

  describe("Drill 7: every other corruption class also fails closed", () => {
    it("missing middle entry (sequence gap), for every interior position", async () => {
      const w = await buildBase();
      for (let seq = 1; seq < BASE_HEAD_SEQ; seq++) {
        const host = await fork(w);
        expect(await host.logA.destroy(logKey(seq))).toBe(true);
        await expectFailClosed(host.ledger, /Sequence gap in Log A/);
        await host.ledger.reconcilePendingDecisions(1).catch(() => undefined);
        await expectFailClosed(host.ledger, /Sequence gap in Log A/);
        count("sequence_gap_positions_checked");
      }
    });

    it("tampered entry body (entry_hash mismatch): un-withdrawing by editing the RESTRICT payload", async () => {
      const w = await buildBase();
      const host = await fork(w);
      const wd = (await readLog(host.logA)).find((e) => e.op_id === "op-wd-b")!;
      // Redirect the withdrawal of B to a harmless id, keeping the recorded entry_hash.
      await host.logA.tamper(logKey(wd.seq), JSON.stringify({ ...wd, payload: { edition_id: "edition-nobody" } }));
      await expectFailClosed(host.ledger, /Corrupt entry_hash/);

      // Flipping the kind of an ABORT to COMMIT in place is caught the same way.
      const host2 = await fork(w);
      const abort = (await readLog(host2.logA)).find((e) => e.kind === "ABORT" && e.op_id === "op-re-b")!;
      await host2.logA.tamper(logKey(abort.seq), JSON.stringify({ ...abort, kind: "COMMIT" }));
      await expectFailClosed(host2.ledger, /Corrupt entry_hash/);
    });

    it("entry rewritten with a fresh entry_hash but not re-linked (hash-chain fork)", async () => {
      const w = await buildBase();
      const host = await fork(w);
      const wd = (await readLog(host.logA)).find((e) => e.op_id === "op-wd-b")!;
      const { entry_hash: _old, ...rest } = wd;
      await host.logA.tamper(logKey(wd.seq), JSON.stringify(seal({ ...rest, payload: { edition_id: "edition-nobody" } })));
      await expectFailClosed(host.ledger, new RegExp(`Hash-chain fork at seq ${wd.seq + 1}`));
    });

    it("fully re-linked fork of the witnessed prefix is caught by the Witness B head_hash", async () => {
      const w = await buildBase();
      const host = await fork(w);
      const wd = (await readLog(host.logA)).find((e) => e.op_id === "op-wd-b")!;
      await relinkFrom(host.logA, wd.seq, (e) =>
        e.seq === wd.seq ? { ...e, payload: { edition_id: "edition-nobody" } } : e,
      );
      // The forged chain is internally perfect: only the witness disagrees.
      const audit = await auditLedger(host.logA, await host.witness.peekHead());
      expect(audit.chainViolations).toEqual([`witness head_hash mismatch at seq ${BASE_HEAD_SEQ}`]);
      await expectFailClosed(host.ledger, /Witness B head_hash mismatch/);
      await host.ledger.reconcilePendingDecisions(1).catch(() => undefined);
      await expectFailClosed(host.ledger, /Witness B head_hash mismatch/);
    });

    it("re-linked fork that also drops the withdrawal entirely (shorter forged log)", async () => {
      const w = await buildBase();
      const host = await fork(w);
      // Rebuild Log A without the WITHDRAW B entry and with every later entry renumbered.
      const kept = (await readLog(host.logA)).filter((e) => e.op_id !== "op-wd-b" && e.op_id !== "op-re-b");
      await host.logA.destroyPrefix("log/seq-");
      let prevHash = GENESIS_HASH;
      for (const [i, e] of kept.entries()) {
        const { entry_hash: _old, ...rest } = e;
        const forged = seal({ ...rest, seq: i + 1, prev_hash: prevHash });
        await host.logA.tamper(logKey(forged.seq), JSON.stringify(forged));
        prevHash = forged.entry_hash;
      }
      await expectDenied(host.ledger);
    });

    it("Witness B head_hash mismatch and a witness seq beyond Log A", async () => {
      const w = await buildBase();
      const head = (await w.witness.peekHead())!;

      const host = await fork(w);
      await host.witness.forceHead({ ...head, head_hash: sha256Hex("some-other-history") });
      await expectFailClosed(host.ledger, /Witness B head_hash mismatch/);

      const host2 = await fork(w);
      await host2.witness.forceHead({ ...head, seq: head.seq + 1 });
      await expectFailClosed(host2.ledger);

      // A witness head that points at an earlier entry with the wrong hash is rejected too.
      const host3 = await fork(w);
      await host3.witness.forceHead({ ...head, seq: head.seq - 4 });
      await expectFailClosed(host3.ledger, /Witness B head_hash mismatch/);
    });

    it("epoch regression inside an otherwise valid chain, and stale-epoch writes are refused up front", async () => {
      const w = await buildBase();
      const host = await fork(w);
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
      const forged = await appendRaw(host.logA, {
        epoch: 1,
        kind: "RESTRICT",
        op_id: "op-forged-old-epoch",
        op_type: "DELETE_ORDER",
        payload: { order_id: "order-forged" },
      });
      await forceWitnessTo(host.witness, forged);
      await expectFailClosed(host.ledger, /Epoch regression at seq 14/);
    });

    it("missing or tampered payload blob for a PROPOSE (committed, aborted and undecided)", async () => {
      const w = await buildBase();
      for (const opId of ["op-pub-a", "op-re-b", "op-pending-c", "op-batch-1"]) {
        const missing = await fork(w);
        const prop = await proposalOf(missing.logA, opId);
        expect(await missing.logA.destroy(prop.payload_blob_key!)).toBe(true);
        await expectFailClosed(missing.ledger, /Missing replayable payload blob/);
        await missing.ledger.reconcilePendingDecisions(1).catch(() => undefined);
        await expectFailClosed(missing.ledger, /Missing replayable payload blob/);

        const tampered = await fork(w);
        const body = (await tampered.logA.peek(prop.payload_blob_key!))!.body;
        // Hostile but well-formed: retarget the grant and re-encrypt it with the real key, so
        // only the Log A payload digest can catch it.
        const context = { op_id: prop.op_id, op_type: prop.op_type!, epoch: prop.epoch };
        const payload = JSON.parse(w.cipher.decrypt(body, context)) as Record<string, unknown>;
        const retargeted = w.cipher.encrypt(canonicalJson({ ...payload, edition_id: "edition-hijack" }), context);
        await tampered.logA.tamper(prop.payload_blob_key!, retargeted);
        await expectFailClosed(tampered.ledger, /Corrupt payload blob digest/);
        count("payload_blob_cases_checked", 2);
      }
    });

    it("all payload blobs destroyed at once (payloads/ prefix lost)", async () => {
      const w = await buildBase();
      const host = await fork(w);
      expect(await host.logA.destroyPrefix("payloads/")).toBe(5);
      await expectFailClosed(host.ledger, /Missing replayable payload blob/);
    });

    it("deleted or tampered decisions/<op_id>.json for a sequenced COMMIT", async () => {
      const w = await buildBase();
      for (const opId of ["op-pub-a", "op-pub-b", "op-batch-1"]) {
        const deleted = await fork(w);
        expect(await deleted.logA.destroy(decisionKey(opId))).toBe(true);
        await expectFailClosed(deleted.ledger, /Atomic decision mutex mismatch/);
        await expect(deleted.ledger.reconcilePendingDecisions(1)).rejects.toThrow(/Atomic decision mutex mismatch/);
        await expectFailClosed(deleted.ledger, /Atomic decision mutex mismatch/);

        const tampered = await fork(w);
        const body = (await tampered.logA.peek(decisionKey(opId)))!.body;
        // Same decision, different bytes: the sequenced decision_hash no longer matches.
        await tampered.logA.tamper(decisionKey(opId), editDecision(body, { decided_at: "2027-02-01T00:00:00.000Z" }));
        await expectFailClosed(tampered.ledger, /Atomic decision mutex mismatch/);
        count("decision_mutex_cases_checked", 2);
      }
    });

    it("deleting a COMMIT mutex and then attempting to seal an ABORT for the same op cannot produce a usable ledger", async () => {
      const w = await buildBase();
      const host = await fork(w);
      const prop = await proposalOf(host.logA, "op-pub-a");
      await host.logA.destroy(decisionKey("op-pub-a"));
      // With the mutex gone, the sequenced COMMIT alone still refuses a second decision.
      await expect(host.ledger.abortGrant({ epoch: 1, op_id: "op-pub-a", ref_seq: prop.seq })).rejects.toThrow(
        "Log A contains a COMMIT entry",
      );
      // The sequenced COMMIT has no mutex; no second decision was sequenced.
      await expectFailClosed(host.ledger, /Atomic decision mutex mismatch for op-pub-a/);
      expect((await auditLedger(host.logA, await host.witness.peekHead())).duplicateDecisions).toEqual([]);
    });

    it("forged decision flipping a sequenced ABORT to COMMIT", async () => {
      const w = await buildBase();
      const host = await fork(w);
      const original = (await host.logA.peek(decisionKey("op-re-b")))!.body;
      expect(decisionRecord(original).decision).toBe("ABORT");
      await host.logA.tamper(decisionKey("op-re-b"), editDecision(original, { decision: "COMMIT" }));
      await expectFailClosed(host.ledger, /Atomic decision mutex mismatch for op-re-b/);

      const commitsBefore = (await auditLedger(host.logA, await host.witness.peekHead())).commits;
      await expect(host.ledger.reconcilePendingDecisions(1)).rejects.toThrow(/Atomic decision mutex mismatch/);
      expect((await auditLedger(host.logA, await host.witness.peekHead())).commits).toBe(commitsBefore);
      await expectFailClosed(host.ledger, /Atomic decision mutex mismatch for op-re-b/);

      // A late commitGrant for the aborted reinstatement is still refused by the mutex.
      const prop = await proposalOf(host.logA, "op-re-b");
      await expect(host.ledger.commitGrant({ epoch: 1, op_id: "op-re-b", ref_seq: prop.seq })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );
      await expectFailClosed(host.ledger);
    });

    it("forged decision flipping a sequenced COMMIT to ABORT also fails closed (no silent state change)", async () => {
      const w = await buildBase();
      const host = await fork(w);
      const original = (await host.logA.peek(decisionKey("op-pub-a")))!.body;
      await host.logA.tamper(decisionKey("op-pub-a"), editDecision(original, { decision: "ABORT" }));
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
        const host = await fork(w);
        const prop = await proposalOf(host.logA, c.opId);
        const forged = await appendRaw(host.logA, {
          epoch: 1,
          kind: c.kind,
          op_id: c.opId,
          ref_seq: prop.seq,
          decision_hash: sha256Hex((await host.logA.peek(decisionKey(c.opId)))!.body),
        });
        // Unwitnessed forged tail: fails closed.
        await expectFailClosed(host.ledger, /Duplicate sequenced decision/);
        // Even if the forger got it witnessed: fails closed.
        await forceWitnessTo(host.witness, forged);
        await expectFailClosed(host.ledger, /Duplicate sequenced decision/);
        expect((await auditLedger(host.logA, await host.witness.peekHead())).duplicateDecisions).toEqual([c.opId]);
        count("duplicate_decision_cases_checked");
      }
    });

    it("forged COMMIT with no PROPOSE, or pointing at the wrong PROPOSE, fails closed", async () => {
      const w = await buildBase();

      const host = await fork(w);
      const ghost = await forgeDecision(host, "op-ghost", "COMMIT", { ref_seq: 1 });
      await appendRaw(host.logA, { epoch: 1, kind: "COMMIT", op_id: "op-ghost", ref_seq: 1, decision_hash: ghost });
      await expectFailClosed(host.ledger, /Atomic decision mutex mismatch for op-ghost/);

      const host2 = await fork(w);
      const pending = await proposalOf(host2.logA, "op-pending-c");
      const dec = await forgeDecision(host2, "op-pending-c", "COMMIT", { ref_seq: 1 });
      await appendRaw(host2.logA, { epoch: 1, kind: "COMMIT", op_id: "op-pending-c", ref_seq: 1, decision_hash: dec });
      expect(pending.seq).not.toBe(1);
      await expectFailClosed(host2.ledger, /Atomic decision mutex mismatch for op-pending-c/);
    });

    // The entry and its decision_hash are right; only what the mutex itself points at is wrong.
    it.each(["COMMIT", "ABORT", "ABORT of a pre-PROPOSE intent"] as const)(
      "a %s whose mutex references something else than its entry fails closed and is audited",
      async (form) => {
        const w = await buildBase();
        const host = await fork(w);
        const intent = form === "ABORT of a pre-PROPOSE intent";
        const kind = form === "COMMIT" ? "COMMIT" : "ABORT";
        const opId = intent ? "op-intent-only" : "op-pending-c";
        const ref = intent ? { ref_intent_id: "intent-a" } : { ref_seq: (await proposalOf(host.logA, opId)).seq };
        const wrong = intent ? { ref_intent_id: "intent-b" } : { ref_seq: 1 };
        expect(ref).not.toEqual(wrong);
        const mutex = await forgeDecision(host, opId, kind, wrong);
        const forged = await appendRaw(host.logA, { epoch: 1, kind, op_id: opId, ...ref, decision_hash: mutex });
        await forceWitnessTo(host.witness, forged);
        await expectFailClosed(host.ledger, /Atomic decision mutex mismatch/);
        expect((await auditLedger(host.logA, await host.witness.peekHead())).mutexMismatches).toEqual([opId]);
        count("decision_reference_cases_checked");
      },
    );

    it("duplicate PROPOSE for one op_id fails closed", async () => {
      const w = await buildBase();
      const host = await fork(w);
      const prop = await proposalOf(host.logA, "op-pub-a");
      await appendRaw(host.logA, {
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
      const host = await fork(w);
      const digestBefore = JSON.stringify(await readLog(host.logA));
      host.witness.unavailable = true;
      await expectFailClosed(host.ledger, /Witness B (unavailable|unreachable)/);
      await expect(host.ledger.reconcilePendingDecisions(1)).rejects.toThrow(/Witness B (unavailable|unreachable)/);
      // Reconcile released its lock and wrote nothing.
      for (const key of await host.logA.keys("locks/")) {
        expect(JSON.parse((await host.logA.peek(key))!.body)).toMatchObject({ state: "released" });
      }
      expect(JSON.stringify(await readLog(host.logA))).toBe(digestBefore);
      await expectFailClosed(host.ledger, /Witness B (unavailable|unreachable)/);

      // A transient read failure behaves the same and clears by itself.
      host.witness.unavailable = false;
      host.witness.failNextReads(1);
      await expect(host.ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
      const state = await host.ledger.reconstruct();
      expect(state.witnessedSeq).toBe(BASE_HEAD_SEQ);
      expect(resolvePlay(state, { editionId: ED.a })).toEqual({ allowed: true, reason: "active" });
      expect(resolvePlay(state, { editionId: ED.b }).allowed).toBe(false);
    });

    it("orphaned-decision repair during a witness outage appends no ledger entry and grants nothing", async () => {
      const w = await buildBase();
      const host = await fork(w);
      const pending = await proposalOf(host.logA, "op-pending-c");
      await host.ledger.writeAtomicDecision({ op_id: "op-pending-c", decision: "COMMIT", ref_seq: pending.seq });
      const logBefore = await readLog(host.logA);
      host.witness.unavailable = true;
      await expect(host.ledger.reconcilePendingDecisions(1)).rejects.toThrow(/Witness B (unavailable|unreachable)/);
      await expectFailClosed(host.ledger, /Witness B (unavailable|unreachable)/);
      host.witness.unavailable = false;
      expect(await readLog(host.logA)).toEqual(logBefore);

      const state = await host.ledger.reconstruct();
      expect(state.logASeq).toBe(BASE_HEAD_SEQ);
      expect(state.witnessedSeq).toBe(BASE_HEAD_SEQ);
      expect(state.pendingLogACommits.has("op-pending-c")).toBe(true);
      expect(state.orphanedDecisions.get("op-pending-c")?.decision).toBe("COMMIT");
      expect(resolvePlay(state, { editionId: ED.c })).toEqual({ allowed: false, reason: "unavailable" });
    });

    /** reconstruct() yields no state and every scan is answered as unavailable, whatever it threw. */
    async function expectUnavailable(ledger: TwoPhaseLedger): Promise<void> {
      let state: unknown = "no-state-returned";
      await ledger.reconstruct().then(
        (s) => {
          state = s;
        },
        () => undefined,
      );
      expect(state).toBe("no-state-returned");
      for (const scan of ALL_SCANS) {
        const answer = await ledger.reconstruct().then(
          (s) => resolvePlay(s, scan),
          () => ({ allowed: false, reason: "unavailable" }),
        );
        expect(answer).toEqual({ allowed: false, reason: "unavailable" });
      }
      count("unparseable_cases_checked");
    }

    it("unparseable or wrongly shaped Log A entry bytes leave the service unavailable", async () => {
      const w = await buildBase();
      for (const [seq, bytes] of [
        [4, "\u0000\u0000 not json"],
        [4, JSON.stringify({ seq: 4, kind: "COMMIT" })],
        [BASE_HEAD_SEQ, ""],
      ] as const) {
        const host = await fork(w);
        await host.logA.tamper(logKey(seq), bytes);
        await expectUnavailable(host.ledger);
      }
    });

    it("unparseable or wrongly shaped decision mutex bytes leave the service unavailable", async () => {
      const w = await buildBase();
      for (const bytes of ["\u0000\u0000 not json", "{", "", JSON.stringify({ op_id: "op-pub-a", decision: "MAYBE" })]) {
        const host = await fork(w);
        await host.logA.tamper(decisionKey("op-pub-a"), bytes);
        await expectUnavailable(host.ledger);
      }
    });

    /** Strip decision_hash from a witnessed COMMIT, leave its mutex, then re-link and re-witness. */
    async function relinkedCommit(keepHash: boolean): Promise<Host> {
      const host = await fork(await buildBase());
      const commit = (await readLog(host.logA)).find((e) => e.kind === "COMMIT" && e.op_id === "op-pub-a")!;
      const head = await relinkFrom(host.logA, commit.seq, (e) =>
        e.seq === commit.seq && !keepHash ? { ...e, decision_hash: undefined } : e,
      );
      await forceWitnessTo(host.witness, head);
      return host;
    }

    it("a sequenced decision without decision_hash fails closed", async () => {
        // Control: the same re-link with the hash kept still reconstructs, so only the hash is at fault.
        await expect((await relinkedCommit(true)).ledger.reconstruct()).resolves.toBeDefined();
        await expectFailClosed((await relinkedCommit(false)).ledger, /Invalid Log A entry or digest/);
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
      await truncateTail(w.logA, 2);
      await expectFailClosed(w.newLedger());

      await expect(w.coordinator.executeForwardPublication(publication(w, "op-fwd-c"))).rejects.toThrow();
      expect(w.primary.pointers.has(ED.c)).toBe(false);
      expect(await w.coordinator.readLease()).toBeNull();
      expect(w.primary.trace).not.toContain("activate");
      expect(await w.ledger.getDecision("op-fwd-c")).toBeNull();
      await expectFailClosed(w.newLedger());
    });

    it("coordinator forward publication over a decision-mutex corruption never reaches LIVE_VERIFIED", async () => {
      const w = await buildBase();
      await w.logA.destroy(decisionKey("op-pub-a"));
      await expect(w.coordinator.executeForwardPublication(publication(w, "op-fwd-c"))).rejects.toBeInstanceOf(
        RecoveryFailClosedError,
      );
      expect(w.primary.pointers.has(ED.c)).toBe(false);
      expect(await w.ledger.getDecision("op-fwd-c")).toBeNull();
      await expectFailClosed(w.newLedger(), /Atomic decision mutex mismatch/);
    });

    // Lose the pending proposal and deletion after settlement, before the next proposal.
    async function takeoverAfterTruncation() {
      const w = await buildBase();
      const propose = w.ledger.proposeGrant.bind(w.ledger);
      let truncated = false;
      w.ledger.proposeGrant = async request => {
        expect(request.op_id).toBe("op-fwd-c");
        expect((await w.coordinator.readLease())?.lease.dispatch?.phase).toBe("SETTLED");
        expect((await readLog(w.logA)).slice(-2)).toMatchObject([
          { seq: 11, kind: "PROPOSE", op_id: "op-pending-c" },
          { seq: 12, op_type: "DELETE_ORDER", op_id: "op-del-9" },
        ]);
        await truncateTail(w.logA, 2);
        truncated = true;
        return propose(request);
      };
      const published = await w.coordinator.executeForwardPublication(publication(w, "op-fwd-c")).then(
        () => "published",
        (err: Error) => err.name,
      );
      expect(truncated).toBe(true);
      expect(published).toBe("RecoveryFailClosedError");
      expect(await w.logA.keys("log/seq-")).toHaveLength(BASE_HEAD_SEQ - 2);
      expect(await w.coordinator.readLease()).not.toBeNull();
      const headBefore = await w.witness.peekHead();
      const historyBefore = w.witness.history.length;
      const takeover = await w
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
        .then(
          (r) => r.status,
          (err: Error) => err.name,
        );
      return { w, takeover, headBefore, historyBefore };
    }

    // The order deleted at the lost seq 12 must not become playable again.
    const DELETED_ORDER: CardScan = { editionId: ED.a, orderId: ORDER_9 };
    it("a coordinator takeover after truncation does not re-witness a forked tail", async () => {
        const { w, takeover, headBefore, historyBefore } = await takeoverAfterTruncation();
        expect(takeover).toBe("RecoveryFailClosedError");
        expect(await w.witness.peekHead()).toEqual(headBefore);
        expect(w.witness.history.length).toBe(historyBefore);
        expect(await publicPlay(w.newLedger(), DELETED_ORDER)).toEqual({ allowed: false, reason: "unavailable" });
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
      const witnessedAt = (await w.witness.peekHead())!.seq;
      expect(witnessedAt).toBe(BASE_HEAD_SEQ + 2);

      // Witness outage: everything from here lands in Log A only.
      // PR #4 refuses a new COMMIT during an outage, so lose each COMMIT's witness write first.
      w.witness.failNextCommits(1);
      const c1 = await L.commitGrant({ epoch: 1, op_id: "op-pub-c", ref_seq: pubC.entry.seq });
      w.witness.failNextCommits(1);
      const c2 = await L.commitGrant({ epoch: 1, op_id: "op-re-b-2", ref_seq: reB.entry.seq });
      w.witness.unavailable = true;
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

      await expectFailClosed(w.newLedger(), /Witness B (unavailable|unreachable)/);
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
      expect((await auditLedger(w.logA, await w.witness.peekHead())).unwitnessedDecisions.sort()).toEqual(["op-pub-c", "op-re-b-2"]);
      expect((await auditLedger(w.logA, await w.witness.peekHead())).chainViolations).toEqual([]);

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
      const w = makeWorld({ stores, withPrimaryHook: false });
      w.witness.failNextCommits(1);
      const wd = await w.ledger.recordRestriction({
        epoch: 1,
        op_id: "op-wd-first",
        op_type: "WITHDRAW_EDITION",
        payload: { edition_id: ED.a },
      });
      expect(wd.witnessed).toBe(false);
      expect(await w.witness.peekHead()).toBeNull();
      const state = await w.ledger.reconstruct();
      expect(state.witnessedSeq).toBe(0);
      expect(state.logASeq).toBe(1);
      expect(state.withdrawnEditions.has(ED.a)).toBe(true);
    });

    it("corruption inside the unwitnessed tail still fails closed", async () => {
      const w = await buildBase();
      const host = await fork(w);
      host.witness.failNextCommits(1);
      const wd = await host.ledger.recordRestriction({
        epoch: 1,
        op_id: "op-wd-a",
        op_type: "WITHDRAW_EDITION",
        payload: { edition_id: ED.a },
      });
      expect(wd.witnessed).toBe(false);
      await host.logA.tamper(logKey(wd.entry.seq), JSON.stringify({ ...wd.entry, payload: { edition_id: "edition-nobody" } }));
      await expectFailClosed(host.ledger, /Corrupt entry_hash/);
    });
  });
}
