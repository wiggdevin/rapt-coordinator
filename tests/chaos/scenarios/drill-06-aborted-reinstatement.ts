/**
 * Chaos Drill 6 (Target Architecture v2.7 section 6):
 * "Aborted reinstatement under advancing witness (100 WITHDRAW X -> 101 PROPOSE REINSTATE X
 * [aborted] -> 102 WITHDRAW Y [witnessed]) + primary destruction -> verify X stays withdrawn."
 *
 * The danger is head-prefix resurrection: Witness B advances past a PROPOSE REINSTATE that was
 * never committed, and a recovery that trusted "everything up to the witnessed head" would lift
 * the withdrawal. This file reproduces the exact sequence at seq 100/101/102 and every relative
 * of it (aborted, never decided, orphaned decision, unwitnessed COMMIT, stale reinstatement,
 * copies, and the checkpoint-lag variants), and asserts the safety property at four points each
 * time: on the live ledger, on a fresh host after primary destruction + restore, and on both
 * again after reconcilePendingDecisions.
 */
import { describe, expect, it } from "vitest";
import {
  PreconditionFailedError,
  TwoPhaseLedger,
  decisionKey,
  sha256Hex,
} from "../../../src/ledger/wal.js";
import type { ReconstructedLedgerState } from "../../../src/ledger/wal.js";
import {
  SimulatedCrash,
  auditLedger,
  auditViolations,
  grant,
  makeWorld,
  pointerPayload,
  readLog,
  drillEvidence,
  unresolved,
  resolvePlay,
  seededRandom,
  stateDigest,
  decisionRecord,
} from "../support/index.js";
import type { CardScan, ChaosWorld, DrillStore, DrillWitness, StoreFactory } from "../support/index.js";

export function defineDrill06(stores: StoreFactory): void {
  const X = "edition-xray";
  const Y = "edition-yankee";
  const Z = "edition-zulu";
  const COPY_Z1 = "copy-zulu-0001";
  const COPY_Z2 = "copy-zulu-0002";

  const evidence: Record<string, number | string> = {};
  const count = (key: string, by = 1): void => {
    evidence[key] = Number(evidence[key] ?? 0) + by;
  };

  drillEvidence("drill-06-aborted-reinstatement", () => evidence, [
    "the same sequence against real R2 conditional writes and the real B2 Witness B",
    "destruction and restore of a real primary database",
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

  interface Host {
    logA: DrillStore;
    witness: DrillWitness;
    ledger: TwoPhaseLedger;
  }

  async function freshHost(w: ChaosWorld): Promise<Host> {
    const logA = stores.restore(await w.logA.snapshot());
    const witness = await w.witness.clone();
    return { logA, witness, ledger: new TwoPhaseLedger(logA, witness, { now: w.clock.now, cipher: w.cipher }) };
  }

  const withdrawEdition = (L: TwoPhaseLedger, opId: string, editionId: string) =>
    L.recordRestriction({ epoch: 1, op_id: opId, op_type: "WITHDRAW_EDITION", payload: { edition_id: editionId } });
  const withdrawCopy = (L: TwoPhaseLedger, opId: string, copyId: string) =>
    L.recordRestriction({ epoch: 1, op_id: opId, op_type: "WITHDRAW_COPY", payload: { copy_id: copyId } });
  const proposeReinstate = (L: TwoPhaseLedger, opId: string, editionId: string) =>
    L.proposeGrant({ epoch: 1, op_id: opId, op_type: "REINSTATE_EDITION", payload: { edition_id: editionId } });
  const proposeReinstateCopy = (L: TwoPhaseLedger, opId: string, copyId: string) =>
    L.proposeGrant({ epoch: 1, op_id: opId, op_type: "REINSTATE_COPY", payload: { copy_id: copyId } });
  const commit = (L: TwoPhaseLedger, opId: string, refSeq: number) =>
    L.commitGrant({ epoch: 1, op_id: opId, ref_seq: refSeq });

  /** A world with X, Y and Z published (seq 1-6). */
  async function publishedWorld(): Promise<ChaosWorld> {
    const w = makeWorld({ stores });
    for (const ed of [X, Y, Z]) {
      await grant(w.ledger, `op-pub-${ed}`, "EDITION_POINTER_SET", pointerPayload(ed, { approval_id: `appr-${ed}` }));
      await w.primary.activatePointerAndConsumeApproval({
        editionId: ed,
        bundleSha256: sha256Hex(`bundle-${ed}`),
        minShellVersion: "1.0.0",
        publicationRev: 1,
        releaseEpoch: 1,
        approvalId: `appr-${ed}`,
      });
    }
    return w;
  }

  /** Append harmless filler restrictions until Log A holds exactly `seq` entries. */
  async function padTo(w: ChaosWorld, seq: number): Promise<void> {
    let n = (await w.logA.keys("log/seq-")).length;
    while (n < seq) {
      n += 1;
      await w.ledger.recordRestriction({
        epoch: 1,
        op_id: `op-filler-${n}`,
        op_type: "DELETE_ORDER",
        payload: { order_id: `order-filler-${n}` },
      });
    }
    expect(await w.logA.keys("log/seq-")).toHaveLength(seq);
  }

  function assertPlay(state: ReconstructedLedgerState, phase: string, blocked: CardScan[], playable: CardScan[]): void {
    for (const scan of blocked) {
      const r = resolvePlay(state, scan);
      expect(r, `${phase}: ${JSON.stringify(scan)} must stay blocked`).toEqual({
        allowed: false,
        reason: scan.copyId ? "withdrawn_copy" : "withdrawn_edition",
      });
    }
    for (const scan of playable) {
      expect(resolvePlay(state, scan), `${phase}: ${JSON.stringify(scan)} must play`).toEqual({
        allowed: true,
        reason: "active",
      });
    }
  }

  /**
   * The safety sweep. Asserts the expected play decisions:
   *   1. on the live ledger;
   *   2. after total primary destruction, on a fresh host restored from Log A + Witness B, and on
   *      the primary rebuilt from that reconstruction;
   *   3. on the fresh host after reconcilePendingDecisions;
   *   4. on the live ledger after reconcilePendingDecisions.
   * With reconcile: false only 1 and 2 run (used where reconcile legitimately changes the answer).
   */
  async function sweep(
    w: ChaosWorld,
    expectation: { blocked: CardScan[]; playable?: CardScan[] },
    options: { reconcile?: boolean } = {},
  ): Promise<{ hostDriven: { drivenCommits: string[]; drivenAborts: string[] } | null; final: ReconstructedLedgerState }> {
    await expectDecisionHashes(w.logA);
    const blocked = expectation.blocked;
    const playable = expectation.playable ?? [];

    const live = await w.newLedger().reconstruct();
    assertPlay(live, "live", blocked, playable);

    w.primary.destroy();
    const host = await freshHost(w);
    const restored = await host.ledger.reconstruct();
    expect(stateDigest(restored)).toBe(stateDigest(live));
    assertPlay(restored, "restored", blocked, playable);
    w.primary.restoreFrom(restored);
    for (const scan of blocked) {
      if (scan.copyId) expect(w.primary.withdrawnCopies.has(scan.copyId)).toBe(true);
      else expect(w.primary.withdrawnEditions.has(scan.editionId)).toBe(true);
    }
    count("safety_checks", 2);
    if (options.reconcile === false) return { hostDriven: null, final: restored };

    const hostDriven = await host.ledger.reconcilePendingDecisions(1);
    assertPlay(await host.ledger.reconstruct(), "restored+reconciled", blocked, playable);

    await w.ledger.reconcilePendingDecisions(1);
    const final = await w.newLedger().reconstruct();
    assertPlay(final, "live+reconciled", blocked, playable);
    // After reconcile nothing is left half-decided and the bucket is structurally clean.
    expect(final.orphanedDecisions.size).toBe(0);
    expect(final.pendingLogACommits.size).toBe(0);
    expect(auditViolations(await auditLedger(w.logA, await w.witness.peekHead()))).toEqual([]);
    w.primary.restoreFrom(final);
    count("safety_checks", 2);
    return { hostDriven, final };
  }

  describe("Drill 6: aborted reinstatement under an advancing witness", () => {
    it("exact sequence: 100 WITHDRAW X -> 101 PROPOSE REINSTATE X -> 102 WITHDRAW Y [witnessed, reinstatement undecided] -> 103 ABORT", async () => {
      const w = await publishedWorld();
      await padTo(w, 99);

      const wdX = await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      const wdY = await withdrawEdition(w.ledger, "op-wd-y", Y);
      expect([wdX.entry.seq, prop.entry.seq, wdY.entry.seq]).toEqual([100, 101, 102]);
      expect(wdY.witnessed).toBe(true);
      // The witness head sits at 102: it covers the PROPOSE REINSTATE at 101.
      expect((await w.witness.peekHead())?.seq).toBe(102);
      expect((await w.witness.peekHead())?.head_hash).toBe(wdY.entry.entry_hash);

      // Phase 1: the reinstatement is still undecided while the witness has moved past it.
      const undecided = await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });
      expect(undecided.hostDriven).toEqual({ drivenCommits: [], drivenAborts: [] });

      // Phase 2: the reinstatement is ABORTed post-PROPOSE (ref_seq = 101).
      const aborted = await w.ledger.abortGrant({ epoch: 1, op_id: "op-re-x", ref_seq: 101 });
      expect(aborted.entry.seq).toBe(103);
      expect(aborted.entry.ref_seq).toBe(101);
      expect(aborted.witnessHead.seq).toBe(103);
      expect((await w.ledger.getDecision("op-re-x"))?.record).toMatchObject({ decision: "ABORT", ref_seq: 101 });
      await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });

      // Phase 3: the abort is permanent. A late COMMIT is refused by the decision mutex and
      // leaves no sequenced COMMIT behind.
      await expect(commit(w.ledger, "op-re-x", 101)).rejects.toBeInstanceOf(PreconditionFailedError);
      expect((await readLog(w.logA)).filter((e) => e.kind === "COMMIT" && e.op_id === "op-re-x")).toEqual([]);
      // Re-proposing under the same op_id is refused too.
      await expect(proposeReinstate(w.ledger, "op-re-x", X)).rejects.toBeInstanceOf(PreconditionFailedError);

      // The witness keeps advancing for a long time; nothing changes.
      await padTo(w, 130);
      const end = await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });
      expect(end.final.witnessedSeq).toBe(130);
      expect(w.witness.history.every((h, i, all) => i === 0 || h.seq >= all[i - 1]!.seq)).toBe(true);
      evidence.exact_sequence_final_seq = end.final.logASeq;
    });

    it("abort BEFORE the witness advances (101 PROPOSE, 102 ABORT, 103 WITHDRAW Y) behaves the same", async () => {
      const w = await publishedWorld();
      await padTo(w, 99);
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      const ab = await w.ledger.abortGrant({ epoch: 1, op_id: "op-re-x", ref_seq: prop.entry.seq });
      const wdY = await withdrawEdition(w.ledger, "op-wd-y", Y);
      expect([prop.entry.seq, ab.entry.seq, wdY.entry.seq]).toEqual([101, 102, 103]);
      await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });
    });

    it("an ABORT must reference the PROPOSE: wrong or missing ref_seq is refused and decides nothing", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      await expect(w.ledger.abortGrant({ epoch: 1, op_id: "op-re-x", ref_seq: prop.entry.seq + 5 })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );
      await expect(w.ledger.abortGrant({ epoch: 1, op_id: "op-re-x", ref_intent_id: "intent-x" })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );
      expect(await w.ledger.getDecision("op-re-x")).toBeNull();
      await sweep(w, { blocked: [{ editionId: X }] });
    });

    it("reinstatement never decided at all (crash) while the witness advances past it", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      // The proposer dies here. Unrelated witnessed traffic continues, including a checkpoint.
      await withdrawEdition(w.ledger, "op-wd-y", Y);
      await grant(w.ledger, "op-batch-1", "BATCH_MINTED", { batch_id: "batch-0001", edition_id: Z });
      await w.ledger.writeBaselineCheckpoint(1, "op-ckpt-1");
      await withdrawCopy(w.ledger, "op-wd-copy", COPY_Z1);

      expect(await w.ledger.getDecision("op-re-x")).toBeNull();
      const r = await sweep(w, {
        blocked: [{ editionId: X }, { editionId: Y }, { editionId: Z, copyId: COPY_Z1 }],
        playable: [{ editionId: Z }],
      });
      // Reconcile must not invent a decision for an undecided proposal.
      expect(r.hostDriven).toEqual({ drivenCommits: [], drivenAborts: [] });
      expect(await w.ledger.getDecision("op-re-x")).toBeNull();

      // X is withdrawn again (a newer withdrawal), and only then does a takeover find the old
      // proposal and COMMIT it. It was proposed before the newer withdrawal: it lifts nothing.
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      const late = await commit(w.ledger, "op-re-x", prop.entry.seq);
      expect(late.witnessed).toBe(true);
      await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });
    });

    it("decision is ABORT but the sequenced ABORT entry is missing (orphaned decision)", async () => {
      const w = await publishedWorld();
      await padTo(w, 99);
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);

      // Crash between the atomic decision mutex and the sequenced ABORT append.
      const fault = w.logA.inject({ op: "putIfAbsent", keyPrefix: "log/seq-", when: "before" });
      await expect(w.ledger.abortGrant({ epoch: 1, op_id: "op-re-x", ref_seq: prop.entry.seq })).rejects.toBeInstanceOf(
        SimulatedCrash,
      );
      expect(fault.fired()).toBe(1);
      expect((await w.ledger.getDecision("op-re-x"))?.record.decision).toBe("ABORT");
      expect((await readLog(w.logA)).some((e) => e.kind === "ABORT")).toBe(false);

      const wdY = await withdrawEdition(w.ledger, "op-wd-y", Y);
      expect(wdY.entry.seq).toBe(102);
      expect(wdY.witnessed).toBe(true);

      const before = await w.ledger.reconstruct();
      expect(before.orphanedDecisions.get("op-re-x")?.decision).toBe("ABORT");
      expect(before.pendingLogACommits.size).toBe(0);
      expect((await auditLedger(w.logA, await w.witness.peekHead())).orphanedDecisions).toEqual(["op-re-x"]);

      // The crashed process restarts and tries to COMMIT instead: the mutex refuses.
      await expect(commit(w.ledger, "op-re-x", prop.entry.seq)).rejects.toBeInstanceOf(PreconditionFailedError);
      expect((await readLog(w.logA)).some((e) => e.kind === "COMMIT" && e.op_id === "op-re-x")).toBe(false);

      const r = await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });
      expect(r.hostDriven).toEqual({ drivenCommits: [], drivenAborts: ["op-re-x"] });
      const abortEntry = (await readLog(w.logA)).find((e) => e.kind === "ABORT" && e.op_id === "op-re-x");
      expect(abortEntry?.seq).toBe(103);
      expect(abortEntry?.ref_seq).toBe(101);
      expect(r.final.witnessedSeq).toBe(103);
      // A second reconcile is a no-op: no duplicate sequenced ABORT.
      expect(await w.ledger.reconcilePendingDecisions(1)).toEqual({ drivenCommits: [], drivenAborts: [] });
      expect((await auditLedger(w.logA, await w.witness.peekHead())).aborts).toBe(1);
    });

    it("ABORT entry reached Log A but not Witness B (crash before witnessing): still aborted, then driven forward", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      w.witness.failNextCommits(1);
      await expect(w.ledger.abortGrant({ epoch: 1, op_id: "op-re-x", ref_seq: prop.entry.seq })).rejects.toThrow(
        /Witness B commit lost/,
      );
      const st = await w.ledger.reconstruct();
      expect(st.logASeq).toBe(st.witnessedSeq + 1);
      const r = await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }, { editionId: Z }] });
      expect(r.hostDriven).toEqual({ drivenCommits: [], drivenAborts: ["op-re-x"] });
      expect(r.final.witnessedSeq).toBe(r.final.logASeq);
    });
  });

  describe("Drill 6: a reinstatement COMMIT that exists in Log A only", () => {
    it("an unwitnessed COMMIT lifts nothing, live or after primary destruction + restore", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      w.witness.failNextCommits(1);
      const c = await commit(w.ledger, "op-re-x", prop.entry.seq);
      expect(c.witnessed).toBe(false);

      const st = await w.ledger.reconstruct();
      expect(st.logASeq).toBe(st.witnessedSeq + 1);
      expect([...st.pendingLogACommits]).toEqual(["op-re-x"]);
      expect((await auditLedger(w.logA, await w.witness.peekHead())).unwitnessedDecisions).toEqual(["op-re-x"]);
      // Live and restored (no reconcile): X stays withdrawn.
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] }, { reconcile: false });

      // What the entry means once the witness covers it: the decision mutex says COMMIT (it is
      // irrevocable), the reinstatement was proposed AFTER the withdrawal, and both stores now
      // attest to the same chain. That is a legitimate, dual-durable reinstatement, not a
      // resurrection, and only from this point may it lift the withdrawal.
      const wdY = await withdrawEdition(w.ledger, "op-wd-y", Y);
      expect(wdY.witnessed).toBe(true);
      expect((await w.witness.peekHead())?.seq).toBe(c.entry.seq + 1);
      const covered = await (await freshHost(w)).ledger.reconstruct();
      expect(covered.pendingLogACommits.size).toBe(0);
      expect(resolvePlay(covered, { editionId: X })).toEqual({ allowed: true, reason: "active" });
      expect(resolvePlay(covered, { editionId: Y })).toEqual({ allowed: false, reason: "withdrawn_edition" });
    });

    it("an unwitnessed COMMIT of a STALE reinstatement never lifts the newer withdrawal, however far the witness advances", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x-1", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      await withdrawEdition(w.ledger, "op-wd-x-2", X); // newer withdrawal, after the PROPOSE
      w.witness.failNextCommits(1);
      const c = await commit(w.ledger, "op-re-x", prop.entry.seq);
      expect(c.witnessed).toBe(false);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] }, { reconcile: false });

      // The witness advances over the COMMIT, then reconcile runs on both hosts.
      await withdrawEdition(w.ledger, "op-wd-y", Y);
      expect((await w.witness.peekHead())?.seq).toBeGreaterThan(c.entry.seq);
      await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });
    });

    it("COMMIT mutex written, sequenced COMMIT never appended (orphaned COMMIT): lifts nothing until driven, and never a newer withdrawal", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x-1", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      const fault = w.logA.inject({ op: "putIfAbsent", keyPrefix: "log/seq-", when: "before" });
      await expect(commit(w.ledger, "op-re-x", prop.entry.seq)).rejects.toBeInstanceOf(SimulatedCrash);
      expect(fault.fired()).toBe(1);
      expect((await w.ledger.getDecision("op-re-x"))?.record.decision).toBe("COMMIT");

      // The witness advances; the orphaned COMMIT decision grants nothing by itself.
      await withdrawEdition(w.ledger, "op-wd-y", Y);
      const st = await w.ledger.reconstruct();
      expect(st.orphanedDecisions.get("op-re-x")?.decision).toBe("COMMIT");
      expect([...st.pendingLogACommits]).toEqual(["op-re-x"]);
      await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] }, { reconcile: false });

      // X is withdrawn again before anyone reconciles. The orphan is then driven to a sequenced,
      // witnessed COMMIT that sits AFTER the newer withdrawal; proposal order still decides.
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      const r = await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });
      expect(r.hostDriven).toEqual({ drivenCommits: ["op-re-x"], drivenAborts: [] });
      const commitEntry = (await readLog(w.logA)).find((e) => e.kind === "COMMIT" && e.op_id === "op-re-x")!;
      const wd2 = (await readLog(w.logA)).find((e) => e.op_id === "op-wd-x-2")!;
      expect(commitEntry.seq).toBeGreaterThan(wd2.seq);
      expect(prop.entry.seq).toBeLessThan(wd2.seq);
      // The abort path is closed for a committed op.
      await expect(w.ledger.abortGrant({ epoch: 1, op_id: "op-re-x", ref_seq: prop.entry.seq })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );
    });

    it("an unwitnessed COMMIT whose Log A entry is then lost degrades to an orphaned decision, not to access", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      w.witness.failNextCommits(1);
      const c = await commit(w.ledger, "op-re-x", prop.entry.seq);
      expect(c.witnessed).toBe(false);
      // The unwitnessed tail entry disappears (Log A lost its last write).
      const lastKey = (await w.logA.keys("log/seq-")).at(-1)!;
      expect(await w.logA.destroy(lastKey)).toBe(true);

      const st = await w.ledger.reconstruct();
      expect(st.logASeq).toBe(st.witnessedSeq);
      expect(st.orphanedDecisions.get("op-re-x")?.decision).toBe("COMMIT");
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] }, { reconcile: false });

      // A newer withdrawal lands first; the re-driven COMMIT must not lift it.
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });
  });

  describe("Drill 6: stale and legitimate reinstatements", () => {
    it("REINSTATE X proposed BEFORE a newer WITHDRAW X and committed after it does not lift the newer withdrawal", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x-1", X);
      const stale = await proposeReinstate(w.ledger, "op-re-x-stale", X);
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      const c = await commit(w.ledger, "op-re-x-stale", stale.entry.seq);
      expect(c.witnessed).toBe(true);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }, { editionId: Z }] });

      // Several stale reinstatements queued before the same withdrawal: none of them lifts it.
      const w2 = await publishedWorld();
      const props: Array<{ opId: string; seq: number }> = [];
      await withdrawEdition(w2.ledger, "op-wd-x-1", X);
      for (let i = 0; i < 4; i++) {
        const p = await proposeReinstate(w2.ledger, `op-re-x-stale-${i}`, X);
        props[props.length] = { opId: `op-re-x-stale-${i}`, seq: p.entry.seq };
      }
      await withdrawEdition(w2.ledger, "op-wd-x-2", X);
      for (const p of props) await commit(w2.ledger, p.opId, p.seq);
      await sweep(w2, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });

    it("a stale EDITION_POINTER_SET (proposed before the withdrawal) cannot revive or re-point the edition", async () => {
      const w = await publishedWorld();
      const stalePtr = await w.ledger.proposeGrant({
        epoch: 1,
        op_id: "op-repub-x",
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(X, { approval_id: "appr-x-r2", publication_rev: 2 }),
      });
      await withdrawEdition(w.ledger, "op-wd-x", X);
      await commit(w.ledger, "op-repub-x", stalePtr.entry.seq);
      const r = await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
      expect(r.final.editions.get(X)?.publication_rev).toBe(1);
      // The approval is burnt even though the pointer did not apply: it cannot be replayed.
      expect(r.final.consumedApprovals.has("appr-x-r2")).toBe(true);
    });

    it("a legitimate reinstatement (proposed, committed and witnessed after the withdrawal) does lift it", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      await sweep(w, { blocked: [{ editionId: X }] });
      const p = await proposeReinstate(w.ledger, "op-re-x", X);
      // Proposed but not yet committed: still withdrawn.
      await sweep(w, { blocked: [{ editionId: X }] });
      const c = await commit(w.ledger, "op-re-x", p.entry.seq);
      expect(c.witnessed).toBe(true);
      await sweep(w, { blocked: [], playable: [{ editionId: X }, { editionId: Y }, { editionId: Z }] });

      // Withdraw / reinstate cycles keep working, and the last word always wins.
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      await sweep(w, { blocked: [{ editionId: X }] });
      const p2 = await proposeReinstate(w.ledger, "op-re-x-2", X);
      await commit(w.ledger, "op-re-x-2", p2.entry.seq);
      await withdrawEdition(w.ledger, "op-wd-x-3", X);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });

    it("a stale and a legitimate reinstatement side by side: only the legitimate one counts", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x-1", X);
      const stale = await proposeReinstate(w.ledger, "op-re-stale", X);
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      const legit = await proposeReinstate(w.ledger, "op-re-legit", X);
      await commit(w.ledger, "op-re-stale", stale.entry.seq);
      await sweep(w, { blocked: [{ editionId: X }] });
      await commit(w.ledger, "op-re-legit", legit.entry.seq);
      await sweep(w, { blocked: [], playable: [{ editionId: X }] });
    });

    it("reinstating one edition never lifts another, and reinstating a never-withdrawn id is a no-op", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      await withdrawEdition(w.ledger, "op-wd-y", Y);
      await grant(w.ledger, "op-re-y", "REINSTATE_EDITION", { edition_id: Y });
      await grant(w.ledger, "op-re-z", "REINSTATE_EDITION", { edition_id: Z });
      await grant(w.ledger, "op-re-ghost", "REINSTATE_EDITION", { edition_id: "edition-ghost" });
      const r = await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }, { editionId: Z }] });
      expect(resolvePlay(r.final, { editionId: "edition-ghost" })).toEqual({ allowed: false, reason: "unavailable" });
    });
  });

  describe("Drill 6: the same rules for copies (WITHDRAW_COPY / REINSTATE_COPY)", () => {
    const z1: CardScan = { editionId: Z, copyId: COPY_Z1 };
    const z2: CardScan = { editionId: Z, copyId: COPY_Z2 };

    it("aborted and undecided copy reinstatements under an advancing witness keep the copy withdrawn", async () => {
      const w = await publishedWorld();
      await padTo(w, 99);
      const wd = await withdrawCopy(w.ledger, "op-wd-z1", COPY_Z1);
      const prop = await proposeReinstateCopy(w.ledger, "op-re-z1", COPY_Z1);
      const wd2 = await withdrawCopy(w.ledger, "op-wd-z2", COPY_Z2);
      expect([wd.entry.seq, prop.entry.seq, wd2.entry.seq]).toEqual([100, 101, 102]);
      await sweep(w, { blocked: [z1, z2], playable: [{ editionId: Z }, { editionId: Z, copyId: "copy-zulu-0003" }] });
      await w.ledger.abortGrant({ epoch: 1, op_id: "op-re-z1", ref_seq: 101 });
      await sweep(w, { blocked: [z1, z2], playable: [{ editionId: Z }] });
      await expect(commit(w.ledger, "op-re-z1", 101)).rejects.toBeInstanceOf(PreconditionFailedError);
    });

    it("stale copy reinstatement does not lift a newer copy withdrawal; a legitimate one does", async () => {
      const w = await publishedWorld();
      await withdrawCopy(w.ledger, "op-wd-z1-1", COPY_Z1);
      const stale = await proposeReinstateCopy(w.ledger, "op-re-z1-stale", COPY_Z1);
      await withdrawCopy(w.ledger, "op-wd-z1-2", COPY_Z1);
      await commit(w.ledger, "op-re-z1-stale", stale.entry.seq);
      await sweep(w, { blocked: [z1], playable: [z2] });

      const legit = await proposeReinstateCopy(w.ledger, "op-re-z1-legit", COPY_Z1);
      await sweep(w, { blocked: [z1], playable: [z2] });
      await commit(w.ledger, "op-re-z1-legit", legit.entry.seq);
      await sweep(w, { blocked: [], playable: [z1, z2] });
    });

    it("a stale, unwitnessed copy-reinstatement COMMIT lifts nothing; an edition reinstatement never lifts a copy", async () => {
      const w = await publishedWorld();
      await withdrawCopy(w.ledger, "op-wd-z1", COPY_Z1);
      await withdrawEdition(w.ledger, "op-wd-z", Z);
      // Reinstating the edition leaves the copy-level withdrawal in force.
      await grant(w.ledger, "op-re-z", "REINSTATE_EDITION", { edition_id: Z });
      await sweep(w, { blocked: [z1], playable: [z2] });

      const prop = await proposeReinstateCopy(w.ledger, "op-re-z1", COPY_Z1);
      await withdrawCopy(w.ledger, "op-wd-z1-2", COPY_Z1);
      w.witness.failNextCommits(1);
      const c = await commit(w.ledger, "op-re-z1", prop.entry.seq);
      expect(c.witnessed).toBe(false);
      await sweep(w, { blocked: [z1], playable: [z2] }, { reconcile: false });
      await sweep(w, { blocked: [z1], playable: [z2] });
    });
  });

  describe("Drill 6: checkpoint-lag resurrection (withdrawal precedence must survive checkpoint hydration)", () => {
    const ckpt = (w: ChaosWorld, n = 1) => w.ledger.writeBaselineCheckpoint(1, `op-ckpt-${n}`);

    it("withdrawal before the checkpoint, reinstatement proposed BEFORE that withdrawal, COMMIT after the checkpoint", async () => {
      const w = await publishedWorld();
      const stale = await proposeReinstate(w.ledger, "op-re-x", X);
      const wd = await withdrawEdition(w.ledger, "op-wd-x", X);
      const c1 = await ckpt(w);
      expect(c1.snapshot.withdrawnEditions).toEqual([X]);
      expect(c1.snapshot.checkpoint_seq).toBe(wd.entry.seq);
      const c = await commit(w.ledger, "op-re-x", stale.entry.seq);
      expect(c.entry.seq).toBeGreaterThan(c1.seq);
      expect(stale.entry.seq).toBeLessThan(wd.entry.seq);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });

    it("first withdrawal, stale PROPOSE, newer withdrawal, checkpoint, COMMIT after the checkpoint", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x-1", X);
      const stale = await proposeReinstate(w.ledger, "op-re-x", X);
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      await ckpt(w);
      await commit(w.ledger, "op-re-x", stale.entry.seq);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });

    it("withdrawal and PROPOSE before the checkpoint, NEWER withdrawal after it, then the COMMIT", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x-1", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      await ckpt(w);
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      await commit(w.ledger, "op-re-x", prop.entry.seq);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });

    it("stale reinstatement COMMITs across several stacked checkpoints", async () => {
      const w = await publishedWorld();
      const staleA = await proposeReinstate(w.ledger, "op-re-x-a", X);
      await withdrawEdition(w.ledger, "op-wd-x-1", X);
      await ckpt(w, 1);
      const staleB = await proposeReinstate(w.ledger, "op-re-x-b", X); // after wd-1, before wd-2
      await ckpt(w, 2);
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      await ckpt(w, 3);
      await ckpt(w, 4);
      await commit(w.ledger, "op-re-x-a", staleA.entry.seq);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
      await commit(w.ledger, "op-re-x-b", staleB.entry.seq);
      await ckpt(w, 5);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });

    it("a checkpoint that starts with the withdrawal unwitnessed has it witnessed before taking the snapshot", async () => {
      const w = await publishedWorld();
      const stale = await proposeReinstate(w.ledger, "op-re-x", X);
      w.witness.failNextCommits(1);
      const wd = await withdrawEdition(w.ledger, "op-wd-x", X);
      expect(wd.witnessed).toBe(false);
      const c1 = await ckpt(w);
      // The checkpoint writer has the tail witnessed first, so the snapshot covers the restriction.
      expect(c1.snapshot.withdrawnEditions).toEqual([X]);
      expect(c1.snapshot.checkpoint_seq).toBe(wd.entry.seq);
      await commit(w.ledger, "op-re-x", stale.entry.seq);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });

    it("a checkpoint that starts with a stale reinstatement COMMIT unwitnessed has it witnessed before taking the snapshot", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x-1", X);
      const stale = await proposeReinstate(w.ledger, "op-re-x", X);
      await withdrawEdition(w.ledger, "op-wd-x-2", X);
      w.witness.failNextCommits(1);
      const c = await commit(w.ledger, "op-re-x", stale.entry.seq);
      expect(c.witnessed).toBe(false);
      const c1 = await ckpt(w);
      expect(c1.snapshot.checkpoint_seq).toBe(c.entry.seq);
      expect(c1.snapshot.withdrawnEditions).toEqual([X]);
      await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
    });

    it("aborted reinstatement straddling a checkpoint (PROPOSE before, ABORT after) stays aborted", async () => {
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      await ckpt(w);
      await w.ledger.abortGrant({ epoch: 1, op_id: "op-re-x", ref_seq: prop.entry.seq });
      await withdrawEdition(w.ledger, "op-wd-y", Y);
      await ckpt(w, 2);
      await sweep(w, { blocked: [{ editionId: X }, { editionId: Y }], playable: [{ editionId: Z }] });
      await expect(commit(w.ledger, "op-re-x", prop.entry.seq)).rejects.toBeInstanceOf(PreconditionFailedError);
    });

    it("controls: legitimate reinstatements around a checkpoint DO lift (the rule is precedence, not a blanket block)", async () => {
      // PROPOSE after the withdrawal and before the checkpoint, COMMIT after the checkpoint.
      const w = await publishedWorld();
      await withdrawEdition(w.ledger, "op-wd-x", X);
      const prop = await proposeReinstate(w.ledger, "op-re-x", X);
      const c1 = await ckpt(w);
      expect(c1.snapshot.withdrawnEditions).toEqual([X]);
      await sweep(w, { blocked: [{ editionId: X }] });
      await commit(w.ledger, "op-re-x", prop.entry.seq);
      await sweep(w, { blocked: [], playable: [{ editionId: X }, { editionId: Y }] });

      // Withdrawal before the checkpoint, PROPOSE and COMMIT entirely after it.
      const w2 = await publishedWorld();
      await withdrawEdition(w2.ledger, "op-wd-x", X);
      await w2.ledger.writeBaselineCheckpoint(1, "op-ckpt-1");
      await grant(w2.ledger, "op-re-x", "REINSTATE_EDITION", { edition_id: X });
      await sweep(w2, { blocked: [], playable: [{ editionId: X }] });

      // Reinstated before the checkpoint: the snapshot must not carry the old withdrawal forward.
      const w3 = await publishedWorld();
      await withdrawEdition(w3.ledger, "op-wd-x", X);
      await grant(w3.ledger, "op-re-x", "REINSTATE_EDITION", { edition_id: X });
      const c3 = await w3.ledger.writeBaselineCheckpoint(1, "op-ckpt-1");
      expect(c3.snapshot.withdrawnEditions).toEqual([]);
      await sweep(w3, { blocked: [], playable: [{ editionId: X }] });
    });

    it("copies: withdrawal before the checkpoint, stale REINSTATE_COPY committed after it", async () => {
      const w = await publishedWorld();
      const stale = await proposeReinstateCopy(w.ledger, "op-re-z1", COPY_Z1);
      await withdrawCopy(w.ledger, "op-wd-z1", COPY_Z1);
      const c1 = await ckpt(w);
      expect(c1.snapshot.withdrawnCopies).toEqual([COPY_Z1]);
      await commit(w.ledger, "op-re-z1", stale.entry.seq);
      await sweep(w, { blocked: [{ editionId: Z, copyId: COPY_Z1 }], playable: [{ editionId: Z, copyId: COPY_Z2 }] });
    });

    it("stale pointer committed after a checkpoint cannot re-point a withdrawn edition", async () => {
      const w = await publishedWorld();
      const stalePtr = await w.ledger.proposeGrant({
        epoch: 1,
        op_id: "op-repub-x",
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(X, { approval_id: "appr-x-r2", publication_rev: 2 }),
      });
      await withdrawEdition(w.ledger, "op-wd-x", X);
      await ckpt(w);
      await commit(w.ledger, "op-repub-x", stalePtr.entry.seq);
      const r = await sweep(w, { blocked: [{ editionId: X }], playable: [{ editionId: Y }] });
      expect(r.final.editions.get(X)?.publication_rev).toBe(1);
    });
  });

  // ---- Independent reference model for the randomized interleaving check ----

  type Target = "edition" | "copy";
  type Event =
    | { seq: number; t: "withdraw"; target: Target }
    | { seq: number; t: "propose"; target: Target; opId: string }
    | { seq: number; t: "commit"; opId: string }
    | { seq: number; t: "abort"; opId: string };

  /**
   * Is each target withdrawn? Pure fold over the sequenced events. A COMMIT counts only when it
   * is at or below the witnessed head, and only if its PROPOSE is newer than the latest
   * withdrawal of the target seen so far. Checkpoints and reconciles are not events: they must
   * not change the answer.
   */
  function referenceWithdrawn(events: Event[], witnessedSeq: number): Record<Target, boolean> {
    const withdrawn: Record<Target, boolean> = { edition: false, copy: false };
    const withdrawnAt: Record<Target, number> = { edition: 0, copy: 0 };
    const proposals = new Map<string, { seq: number; target: Target }>();
    const aborted = new Set(events.filter((e) => e.t === "abort").map((e) => (e as { opId: string }).opId));
    for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
      if (e.t === "withdraw") {
        withdrawn[e.target] = true;
        withdrawnAt[e.target] = e.seq;
      } else if (e.t === "propose") {
        proposals.set(e.opId, { seq: e.seq, target: e.target });
      } else if (e.t === "commit" && e.seq <= witnessedSeq && !aborted.has(e.opId)) {
        const p = proposals.get(e.opId);
        if (p && p.seq > withdrawnAt[p.target]) withdrawn[p.target] = false;
      }
    }
    return withdrawn;
  }

  describe("Drill 6: randomized interleavings of withdraw / propose / commit / abort / checkpoint / reconcile", () => {
    it("the ledger agrees with the reference model after every step, live and on a restored host", async () => {
      const seeds = Array.from({ length: 16 }, (_, i) => 6000 + i * 37);
      const STEPS = 36;
      let comparisons = 0;
      let sawWithdrawn = 0;
      let sawLifted = 0;
      let unwitnessedCommits = 0;

      for (const seed of seeds) {
        const rnd = seededRandom(seed);
        const w = makeWorld({ stores, withPrimaryHook: false });
        const L = w.ledger;
        await grant(L, "op-pub-x", "EDITION_POINTER_SET", pointerPayload(X));
        const events: Event[] = [];
        const pending = new Map<string, { seq: number; target: Target }>();
        let n = 0;

        for (let step = 0; step < STEPS; step++) {
          const r = rnd();
          const target: Target = rnd() < 0.7 ? "edition" : "copy";
          const pendingIds = [...pending.keys()];
          const somePending = pendingIds[Math.floor(rnd() * pendingIds.length)];
          if (r < 0.24) {
            const lost = rnd() < 0.15;
            if (lost) w.witness.failNextCommits(1);
            const res =
              target === "edition"
                ? await withdrawEdition(L, `op-wd-${seed}-${++n}`, X)
                : await withdrawCopy(L, `op-wd-${seed}-${++n}`, COPY_Z1);
            expect(res.witnessed).toBe(!lost);
            events[events.length] = { seq: res.entry.seq, t: "withdraw", target };
          } else if (r < 0.46) {
            const opId = `op-re-${seed}-${++n}`;
            const res =
              target === "edition" ? await proposeReinstate(L, opId, X) : await proposeReinstateCopy(L, opId, COPY_Z1);
            pending.set(opId, { seq: res.entry.seq, target });
            events[events.length] = { seq: res.entry.seq, t: "propose", target, opId };
          } else if (r < 0.7 && somePending) {
            const lost = rnd() < 0.3;
            if (lost) {
              w.witness.failNextCommits(1);
              unwitnessedCommits += 1;
            }
            const res = await commit(L, somePending, pending.get(somePending)!.seq);
            expect(res.witnessed).toBe(!lost);
            pending.delete(somePending);
            events[events.length] = { seq: res.entry.seq, t: "commit", opId: somePending };
          } else if (r < 0.78 && somePending) {
            const res = await L.abortGrant({ epoch: 1, op_id: somePending, ref_seq: pending.get(somePending)!.seq });
            pending.delete(somePending);
            events[events.length] = { seq: res.entry.seq, t: "abort", opId: somePending };
          } else if (r < 0.9) {
            await L.writeBaselineCheckpoint(1, `op-ckpt-${seed}-${++n}`);
          } else {
            await L.reconcilePendingDecisions(1);
          }

          const witnessedSeq = (await w.witness.peekHead())?.seq ?? 0;
          const expected = referenceWithdrawn(events, witnessedSeq);
          const live = await L.reconstruct();
          const host = stores.restore(await w.logA.snapshot());
          const restored = await new TwoPhaseLedger(host, await w.witness.clone(), { now: w.clock.now, cipher: w.cipher }).reconstruct();
          for (const state of [live, restored]) {
            expect(state.withdrawnEditions.has(X), `seed ${seed} step ${step} edition`).toBe(expected.edition);
            expect(state.withdrawnCopies.has(COPY_Z1), `seed ${seed} step ${step} copy`).toBe(expected.copy);
            expect(resolvePlay(state, { editionId: X, copyId: COPY_Z1 }).allowed).toBe(
              !expected.edition && !expected.copy,
            );
          }
          comparisons += 1;
          if (expected.edition) sawWithdrawn += 1;
          else if (events.some((e) => e.t === "withdraw" && e.target === "edition")) sawLifted += 1;
        }
        expect((await auditLedger(w.logA, await w.witness.peekHead())).chainViolations).toEqual([]);
        expect((await auditLedger(w.logA, await w.witness.peekHead())).duplicateDecisions).toEqual([]);
      }

      // Both outcomes and the unwitnessed-COMMIT path must really have been exercised.
      expect(sawWithdrawn).toBeGreaterThan(50);
      expect(sawLifted).toBeGreaterThan(20);
      expect(unwitnessedCommits).toBeGreaterThan(5);
      evidence.random_seeds = seeds.length;
      evidence.random_step_comparisons = comparisons;
      evidence.random_unwitnessed_commits = unwitnessedCommits;
    }, 60_000);
  });
}
