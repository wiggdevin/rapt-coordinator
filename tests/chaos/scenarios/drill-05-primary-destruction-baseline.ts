/**
 * Chaos Drill 5 (Target Architecture v2.7 section 6): the primary database is destroyed right after
 * a withdrawal and post-checkpoint commits. A fresh host restores from Baseline Checkpoint + Log A +
 * Witness B + the payload key; active cards play and withdrawn cards stay blocked.
 *
 * A fresh host is a byte copy of Log A, a copy of the Witness B head and a new TwoPhaseLedger.
 * The payload cipher is supplied separately. The recovery kit case rebuilds it from key bytes.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { WitnessHead } from "../../../src/contract/jan-v1-contract.js";
import { Checkpoints } from "../../../src/ledger/checkpoint.js";
import { LedgerIntegrityError, PayloadDecryptionError, StorageUnavailableError } from "../../../src/ledger/errors.js";
import {
  AesGcmPayloadCipher,
  InMemoryObjectStore,
  InMemoryWitnessStore,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  decisionKey,
  sha256Hex,
  type CheckpointKeys,
  type PayloadCipher,
  type ReconstructedLedgerState,
  type SerializedBaselineSnapshot,
} from "../../../src/ledger/wal.js";
import {
  FakePrimaryDb,
  ManualClock,
  auditLedger,
  auditViolations,
  drillEvidence,
  grant,
  makeApproval,
  makeWorld,
  pointerPayload,
  readLog,
  resolvePlay,
  stateDigest,
  type DrillStore,
  type DrillWitness,
  type StoreFactory,
} from "../support/index.js";

/** The source's in-memory stores plus the two range reads signed checkpoints require. */
class RangeLog extends InMemoryObjectStore {
  async listObjects(prefix: string, startAfter?: string): Promise<{ key: string }[]> {
    return (await this.list(prefix)).filter((key) => !startAfter || key > startAfter).map((key) => ({ key }));
  }
}

class RangeWitness extends InMemoryWitnessStore {
  async getHistoryFrom(first: number): Promise<WitnessHead[]> {
    return (await this.getHistory()).slice(first - 1);
  }
}

const ED = { alpha: "edition-alpha", bravo: "edition-bravo", charlie: "edition-charlie", delta: "edition-delta" };
const UNKNOWN = "edition-never-published";
const COPY = "copy-alpha-0007";
const ORDER = "order-0003";
const BATCH = "batch-0001";
const CREDENTIAL = sha256Hex("synthetic-credential-1");

type Step =
  | { publish: string; rev?: number }
  | { withdraw: string }
  | { reinstate: string }
  | { withdrawCopy: string }
  | { deleteOrder: string }
  | { checkpoint: number }
  | { batch: string }
  | { credential: string };

/** The drill history. The last write before the primary is destroyed is a withdrawal. */
const HISTORY: Step[] = [
  { publish: ED.alpha },
  { publish: ED.bravo },
  { publish: ED.charlie },
  { withdraw: ED.bravo },
  { withdrawCopy: COPY },
  { deleteOrder: ORDER },
  { checkpoint: 1 },
  { batch: BATCH },
  { credential: CREDENTIAL },
  { publish: ED.delta },
  { publish: ED.alpha, rev: 2 },
  { withdraw: ED.charlie },
];

/** Destruction points: the history, then a reinstatement, a second checkpoint and one more withdrawal. */
const SWEEP: Step[] = [...HISTORY, { reinstate: ED.bravo }, { checkpoint: 2 }, { withdraw: ED.delta }];

async function run(ledger: TwoPhaseLedger, primary: FakePrimaryDb | null, steps: Step[]): Promise<void> {
  const restrict = async (opId: string, opType: "WITHDRAW_EDITION" | "WITHDRAW_COPY" | "DELETE_ORDER", payload: Record<string, unknown>) => {
    expect((await ledger.recordRestriction({ epoch: 1, op_id: opId, op_type: opType, payload })).witnessed).toBe(true);
  };
  for (const step of steps) {
    if ("publish" in step) {
      const rev = step.rev ?? 1;
      const approvalId = `appr-${step.publish}-r${rev}`;
      const payload = pointerPayload(step.publish, { approval_id: approvalId, publication_rev: rev });
      await grant(ledger, `op-pub-${step.publish}-r${rev}`, "EDITION_POINTER_SET", payload);
      await primary?.activatePointerAndConsumeApproval({
        editionId: step.publish,
        bundleSha256: sha256Hex(`bundle-${step.publish}`),
        minShellVersion: "1.0.0",
        publicationRev: rev,
        releaseEpoch: 1,
        approvalId,
      });
    } else if ("withdraw" in step) {
      await restrict(`op-wd-${step.withdraw}`, "WITHDRAW_EDITION", { edition_id: step.withdraw });
    } else if ("reinstate" in step) {
      await grant(ledger, `op-re-${step.reinstate}`, "REINSTATE_EDITION", { edition_id: step.reinstate });
    } else if ("withdrawCopy" in step) {
      await restrict("op-wd-copy", "WITHDRAW_COPY", { copy_id: step.withdrawCopy });
    } else if ("deleteOrder" in step) {
      await restrict("op-del-order", "DELETE_ORDER", { order_id: step.deleteOrder });
    } else if ("checkpoint" in step) {
      await ledger.writeBaselineCheckpoint(1, `op-ckpt-${step.checkpoint}`);
    } else if ("batch" in step) {
      await grant(ledger, "op-batch", "BATCH_MINTED", { batch_id: step.batch, edition_id: ED.alpha, size: 250 });
    } else {
      await grant(ledger, "op-cred", "CREDENTIAL_MAPPED", {
        credential_hash: step.credential,
        batch_id: BATCH,
        copy_id: "copy-alpha-0001",
        edition_id: ED.alpha,
      });
    }
  }
}

/** What the operator was told had happened, worked out from the steps alone (not from the ledger). */
function acknowledged(steps: Step[]) {
  const published = new Set<string>();
  const withdrawn = new Set<string>();
  const copies: string[] = [];
  const orders: string[] = [];
  for (const step of steps) {
    if ("publish" in step) published.add(step.publish);
    else if ("withdraw" in step) withdrawn.add(step.withdraw);
    else if ("reinstate" in step) withdrawn.delete(step.reinstate);
    else if ("withdrawCopy" in step) copies.push(step.withdrawCopy);
    else if ("deleteOrder" in step) orders.push(step.deleteOrder);
  }
  return { published, withdrawn, copies, orders };
}

/** Every card the drill knows, resolved against the restored state. */
function expectScans(state: ReconstructedLedgerState, steps: Step[]): void {
  const { published, withdrawn, copies, orders } = acknowledged(steps);
  for (const editionId of [...Object.values(ED), UNKNOWN]) {
    const reason = withdrawn.has(editionId) ? "withdrawn_edition" : published.has(editionId) ? "active" : "unavailable";
    expect(resolvePlay(state, { editionId }), editionId).toEqual({ allowed: reason === "active", reason });
  }
  // A withdrawn edition outranks the narrower restrictions on its cards.
  const narrower = (reason: string) => ({ allowed: false, reason: withdrawn.has(ED.alpha) ? "withdrawn_edition" : reason });
  for (const copyId of copies) {
    expect(resolvePlay(state, { editionId: ED.alpha, copyId })).toEqual(narrower("withdrawn_copy"));
  }
  for (const orderId of orders) {
    expect(resolvePlay(state, { editionId: ED.alpha, orderId })).toEqual(narrower("deleted_order"));
  }
}

/** reconstruct() must throw and must not hand back any state. */
async function expectNoState(ledger: TwoPhaseLedger): Promise<void> {
  await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
}

export function defineDrill05(stores: StoreFactory): void {
  const evidence: Record<string, number> = { restores_verified: 0 };
  drillEvidence("drill-05-primary-destruction-baseline", () => evidence, [
    "restore of a real primary database from real off-site replicas of Log A (R2) and Witness B (B2)",
    "custody of the payload and signing keys and the offline recovery procedure: generated keys only",
  ]);

  /** Restore target: copied bucket, copied witness head, new ledger holding only the given key. */
  async function freshHost(source: { logA: DrillStore; witness: DrillWitness; cipher: PayloadCipher }, cipher = source.cipher) {
    const logA = stores.restore(await source.logA.snapshot());
    const witness = await source.witness.clone();
    return { logA, witness, ledger: new TwoPhaseLedger(logA, witness, { now: new ManualClock().now, cipher }) };
  }

  describe("Drill 5: total primary DB destruction and full baseline reconstruction", () => {
    it("restores the pre-destruction state on a fresh host and rebuilds the primary from it", async () => {
      const w = makeWorld({ stores });
      await run(w.ledger, w.primary, HISTORY);
      const before = await w.ledger.reconstruct();
      const lastEntry = (await readLog(w.logA)).at(-1)!;
      expect(lastEntry).toMatchObject({ kind: "RESTRICT", op_id: `op-wd-${ED.charlie}` });
      expect(before.witnessedSeq).toBe(lastEntry.seq);

      w.primary.destroy();
      await expect(w.primary.validatePreconditions(makeApproval({ edition_id: ED.alpha }))).rejects.toBeInstanceOf(
        StorageUnavailableError,
      );

      const host = await freshHost(w);
      const snapshot = await host.logA.snapshot();
      const restored = await host.ledger.reconstruct();
      // Recovery is read-only, and repeating it gives the same answer.
      expect(stateDigest(restored)).toBe(stateDigest(before));
      expect(stateDigest(await host.ledger.reconstruct())).toBe(stateDigest(before));
      expect(await host.logA.snapshot()).toEqual(snapshot);
      expect(host.witness.history).toEqual([]);
      expect([restored.logASeq, restored.witnessedSeq]).toEqual([before.logASeq, before.witnessedSeq]);
      expect([restored.pendingLogACommits.size, restored.orphanedDecisions.size]).toEqual([0, 0]);
      expectScans(restored, HISTORY);

      // Everything committed after the checkpoint survives.
      expect(restored.batches.get(BATCH)).toMatchObject({ edition_id: ED.alpha, size: 250 });
      expect(restored.credentialMappings.get(CREDENTIAL)).toMatchObject({ batch_id: BATCH, copy_id: "copy-alpha-0001" });
      expect(restored.editions.get(ED.delta)?.publication_rev).toBe(1);
      expect(restored.editions.get(ED.alpha)).toMatchObject({ publication_rev: 2, approval_id: `appr-${ED.alpha}-r2` });
      const approvals = [`${ED.alpha}-r1`, `${ED.alpha}-r2`, `${ED.bravo}-r1`, `${ED.charlie}-r1`, `${ED.delta}-r1`];
      expect([...restored.consumedApprovals].sort()).toEqual(approvals.map((id) => `appr-${id}`));

      w.primary.restoreFrom(restored);
      expect([...w.primary.withdrawnEditions].sort()).toEqual([ED.bravo, ED.charlie]);
      expect([...w.primary.withdrawnCopies]).toEqual([COPY]);
      expect([...w.primary.deletedOrders]).toEqual([ORDER]);
      expect([...w.primary.pointers.keys()].sort()).toEqual(Object.values(ED).sort());
      expect(w.primary.pointers.get(ED.alpha)?.publicationRev).toBe(2);
      // A spent approval cannot be replayed, and a withdrawn edition takes no new one.
      const check = (approval_id: string, edition_id: string) =>
        w.primary.validatePreconditions(makeApproval({ approval_id, edition_id }));
      expect(await check(`appr-${ED.alpha}-r2`, ED.alpha)).toEqual({ ok: false, reason: "approval_consumed" });
      expect(await check(`appr-${ED.delta}-r1`, ED.delta)).toEqual({ ok: false, reason: "approval_consumed" });
      expect(await check("appr-new-bravo", ED.bravo)).toEqual({ ok: false, reason: "edition_withdrawn" });
      expect(await check("appr-new-alpha", ED.alpha)).toEqual({ ok: true });

      const audit = await auditLedger(host.logA, await host.witness.peekHead());
      expect(auditViolations(audit)).toEqual([]);
      expect(audit.unwitnessedDecisions).toEqual([]);
      // The restored host keeps working: a new withdrawal lands and blocks.
      await run(host.ledger, null, [{ withdraw: ED.delta }]);
      expectScans(await host.ledger.reconstruct(), [...HISTORY, { withdraw: ED.delta }]);
      evidence.restores_verified! += 1;
    });

    it.each(SWEEP.map((step, i) => [i + 1, JSON.stringify(step)] as const))(
      "primary destroyed after step %i %s: a fresh host restores what was acknowledged",
      async (cut) => {
        const done = SWEEP.slice(0, cut);
        const w = makeWorld({ stores });
        await run(w.ledger, w.primary, done);
        // The same history without checkpoints is what a full replay must give.
        const control = makeWorld({ stores, withPrimaryHook: false });
        await run(control.ledger, null, done.filter((step) => !("checkpoint" in step)));

        w.primary.destroy();
        const restored = await (await freshHost(w)).ledger.reconstruct();
        expectScans(restored, done);
        expect(stateDigest(restored)).toBe(stateDigest(await control.ledger.reconstruct()));
        w.primary.restoreFrom(restored);
        expect([...w.primary.withdrawnEditions].sort()).toEqual([...acknowledged(done).withdrawn].sort());
        evidence.restores_verified! += 1;
      },
    );

    it("a withdrawal still unwitnessed at destruction stays blocked after restore", async () => {
      const w = makeWorld({ stores });
      await run(w.ledger, w.primary, HISTORY);

      // Witness B drops out: a pointer COMMIT and a withdrawal reach Log A only, then the primary dies.
      const proposal = await w.ledger.proposeGrant({
        epoch: 1,
        op_id: "op-pub-echo",
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload("edition-echo", { approval_id: "appr-echo" }),
      });
      w.witness.failNextCommits(1);
      const commit = await w.ledger.commitGrant({ epoch: 1, op_id: "op-pub-echo", ref_seq: proposal.entry.seq });
      w.witness.unavailable = true;
      const withdrawal = await w.ledger.recordRestriction({
        epoch: 1,
        op_id: "op-wd-alpha-late",
        op_type: "WITHDRAW_EDITION",
        payload: { edition_id: ED.alpha },
      });
      expect([commit.witnessed, withdrawal.witnessed]).toEqual([false, false]);
      expect(w.primary.pendingDurable.has(`WITHDRAW_EDITION:${ED.alpha}`)).toBe(true);
      w.primary.destroy();

      // While the witness is down, the fresh host serves nothing.
      const host = await freshHost(w);
      host.witness.unavailable = true;
      await expectNoState(host.ledger);
      host.witness.unavailable = false;

      const restored = await host.ledger.reconstruct();
      expect(restored.logASeq).toBe(restored.witnessedSeq + 2);
      // The restriction in the unwitnessed tail applies; the unwitnessed COMMIT grants nothing.
      expectScans(restored, [...HISTORY, { withdraw: ED.alpha }]);
      expect(resolvePlay(restored, { editionId: "edition-echo" })).toEqual({ allowed: false, reason: "unavailable" });
      expect(restored.consumedApprovals.has("appr-echo")).toBe(false);
      expect([...restored.pendingLogACommits]).toEqual(["op-pub-echo"]);
      w.primary.restoreFrom(restored);
      expect(w.primary.withdrawnEditions.has(ED.alpha)).toBe(true);
      expect(w.primary.pointers.has("edition-echo")).toBe(false);
      evidence.restores_verified! += 1;
    });
  });

  describe("Drill 5: the baseline checkpoint", () => {
    it("starts from the latest witnessed checkpoint and replays only what follows its boundary", async () => {
      const w = makeWorld({ stores, withPrimaryHook: false });
      const L = w.ledger;
      await run(L, null, [{ publish: ED.alpha }, { publish: ED.bravo }, { withdraw: ED.bravo }]);

      // Each snapshot holds values that are nowhere in the log, so only hydration can produce them.
      const template = (await L.reconstruct()).editions.get(ED.alpha)!;
      const propose = async (tag: string, coveredSeq: number) => {
        const snapshot: SerializedBaselineSnapshot = {
          checkpoint_seq: coveredSeq,
          epoch: 1,
          withdrawnEditions: [ED.bravo, `edition-withdrawn-${tag}`],
          withdrawnCopies: [],
          deletedOrders: [],
          consumedApprovals: [`appr-marker-${tag}`],
          editions: [{ ...template, edition_id: `edition-marker-${tag}`, approval_id: `appr-marker-${tag}` }],
          batches: [],
          credentialMappings: [],
        };
        const proposed = await L.proposeGrant({
          epoch: 1,
          op_id: `op-ckpt-${tag}`,
          op_type: "BASELINE_CHECKPOINT",
          payload: { ...snapshot },
        });
        return { epoch: 1, op_id: `op-ckpt-${tag}`, ref_seq: proposed.entry.seq };
      };

      expect((await L.commitGrant(await propose("older", 5))).witnessed).toBe(true);
      await run(L, null, [{ publish: ED.charlie }]);
      // The selected snapshot claims coverage up to charlie's COMMIT and omits charlie. The next
      // entry, a deletion, is not in the snapshot either.
      const boundary = (await readLog(w.logA)).at(-1)!;
      expect(boundary.kind).toBe("COMMIT");
      await run(L, null, [{ deleteOrder: ORDER }]);
      expect((await L.commitGrant(await propose("selected", boundary.seq))).witnessed).toBe(true);
      await run(L, null, [{ publish: ED.delta }]);
      await L.abortGrant(await propose("aborted", boundary.seq));
      const last = await propose("unwitnessed", boundary.seq);
      w.witness.failNextCommits(1);
      expect((await L.commitGrant(last)).witnessed).toBe(false);

      const restored = await (await freshHost(w)).ledger.reconstruct();
      expect([...restored.editions.keys()].sort()).toEqual([ED.delta, "edition-marker-selected"]);
      expect([...restored.withdrawnEditions].sort()).toEqual([ED.bravo, "edition-withdrawn-selected"]);
      expect([...restored.consumedApprovals].sort()).toEqual([`appr-${ED.delta}-r1`, "appr-marker-selected"]);
      expect(resolvePlay(restored, { editionId: ED.charlie })).toEqual({ allowed: false, reason: "unavailable" });
      expect([...restored.deletedOrders]).toEqual([ORDER]);
      expect([...restored.pendingLogACommits]).toEqual(["op-ckpt-unwitnessed"]);
      evidence.restores_verified! += 1;
    });

    // A failed integrity audit can fence the whole log. Start each case with its own verified history.
    async function signedRecovery() {
      const log = new RangeLog();
      const witness = new RangeWitness();
      const cipher = new AesGcmPayloadCipher(randomBytes(32), "staging", "drill-05-signed");
      const keys = { ledgerId: "drill-05", ...generateKeyPairSync("ed25519") };
      const open = (checkpoints: CheckpointKeys) => new TwoPhaseLedger(log, witness, { cipher, checkpoints });
      await run(open(keys), null, [{ publish: ED.alpha }, { checkpoint: 1 }, { withdraw: ED.alpha }]);
      const recovery: CheckpointKeys = { ledgerId: keys.ledgerId, publicKey: keys.publicKey };
      const restored = await open(recovery).reconstruct();
      expect(restored.editions.has(ED.alpha)).toBe(true);
      expect(restored.withdrawnEditions.has(ED.alpha)).toBe(true);

      expect(await log.get("audit/fence.json")).toBeNull();
      evidence.signed_restores_verified = (evidence.signed_restores_verified ?? 0) + 1;
      return { log, cipher, open, recovery, witnessedSeq: restored.witnessedSeq };
    }

    async function expectIntegrityFailure(result: Promise<unknown>, message: string) {
      await expect(result).rejects.toBeInstanceOf(LedgerIntegrityError);
      await expect(result).rejects.toMatchObject({ message });
    }

    it("signed recovery rejects the publication decision under a wrong public key", async () => {
      const { log, open, recovery } = await signedRecovery();
      const reader = open({ ...recovery, publicKey: generateKeyPairSync("ed25519").publicKey });
      await expectIntegrityFailure(reader.reconstruct(), `Atomic decision mutex mismatch for op-pub-${ED.alpha}-r1`);
      expect(await log.get("audit/fence.json")).not.toBeNull();
    });

    it("signed recovery rejects a changed segment digest even when its encrypted envelope still parses", async () => {
      const { log, open, recovery } = await signedRecovery();
      const [key] = await log.list("checkpoint-segments/");
      expect(key).toBeDefined();
      const segment = (await log.get(key!))!;
      // JSON whitespace changes the stored bytes without invalidating the encrypted payload.
      await log.putIfMatch(key!, segment.body + "\n", segment.etag);
      await expectIntegrityFailure(open(recovery).reconstruct(), "Invalid signed checkpoint");
    });

    it("the checkpoint signature itself must verify under the recovery public key", async () => {
      const { log, cipher, open, recovery, witnessedSeq } = await signedRecovery();
      const reader = open(recovery);
      const proposal = (await reader.findProposalForOp("op-ckpt-1"))!;
      const manifest = await reader.getProposalPayload(proposal.op_id);
      // Load the same witnessed manifest directly so decision verification cannot mask the result.
      const load = (keys: CheckpointKeys) => new Checkpoints(log, cipher, keys).load(manifest, proposal, witnessedSeq);
      await expect(load(recovery)).resolves.toMatchObject({ snapshot: { checkpoint_seq: proposal.seq - 1 } });
      const wrong = { ...recovery, publicKey: generateKeyPairSync("ed25519").publicKey };
      await expectIntegrityFailure(load(wrong), "Invalid signed checkpoint");
    });

    it.each([
      "a rewritten entry before the boundary",
      "a flipped ciphertext byte in the checkpoint",
      "a checkpoint rewritten with its withdrawals removed",
      "a truncated checkpoint payload",
      "a missing checkpoint payload",
      "a missing checkpoint decision",
    ] as const)("%s fails closed instead of restoring part of the state", async (damage) => {
      const w = makeWorld({ stores });
      await run(w.ledger, w.primary, HISTORY);
      await expect((await freshHost(w)).ledger.reconstruct()).resolves.toBeDefined();

      const { logA, ledger } = await freshHost(w);
      const entries = await readLog(logA);
      const checkpoint = entries.find((e) => e.kind === "PROPOSE" && e.op_id === "op-ckpt-1")!;
      const blobKey = checkpoint.payload_blob_key!;
      const body = (await logA.peek(blobKey))!.body;
      const context = { op_id: checkpoint.op_id, op_type: checkpoint.op_type!, epoch: checkpoint.epoch };

      if (damage === "a rewritten entry before the boundary") {
        const key = (await logA.keys("log/seq-"))[0]!;
        await logA.tamper(key, JSON.stringify({ ...entries[0], op_id: "op-rewritten" }));
      } else if (damage === "a flipped ciphertext byte in the checkpoint") {
        const envelope = JSON.parse(body) as { ct: string };
        const bytes = Buffer.from(envelope.ct, "base64");
        bytes[0] = bytes[0]! ^ 0x01;
        await logA.tamper(blobKey, JSON.stringify({ ...envelope, ct: bytes.toString("base64") }));
      } else if (damage === "a checkpoint rewritten with its withdrawals removed") {
        const snapshot = JSON.parse(w.cipher.decrypt(body, context)) as SerializedBaselineSnapshot;
        const emptied = { ...snapshot, withdrawnEditions: [], withdrawnCopies: [] };
        await logA.tamper(blobKey, w.cipher.encrypt(JSON.stringify(emptied), context));
      } else if (damage === "a truncated checkpoint payload") {
        await logA.tamper(blobKey, body.slice(0, Math.floor(body.length / 2)));
      } else {
        const key = damage === "a missing checkpoint payload" ? blobKey : decisionKey("op-ckpt-1");
        expect(await logA.destroy(key)).toBe(true);
      }
      await expectNoState(ledger);
    });
  });

  describe("Drill 5: offline recovery kit (AES-256-GCM payload key)", () => {
    /** A history written under the test's own "recovery kit" key, which never leaves the test. */
    async function encrypted() {
      const kit = randomBytes(32);
      const w = makeWorld({ stores, cipher: new AesGcmPayloadCipher(kit, "staging"), withPrimaryHook: false });
      await run(w.ledger, null, HISTORY);
      return { w, kit };
    }

    it("restores with a copied payload key and checks stored envelopes for clear edition and batch IDs", async () => {
      const { w, kit } = await encrypted();
      const blobKeys = await w.logA.keys("payloads/");
      expect(blobKeys.length).toBeGreaterThanOrEqual(8);
      for (const key of blobKeys) {
        const blob = (await w.logA.peek(key))!.body;
        expect(JSON.parse(blob)).toMatchObject({ alg: "aes-256-gcm" });
        for (const clear of [...Object.values(ED), BATCH, CREDENTIAL, "withdrawnEditions"]) {
          expect(blob).not.toContain(clear);
        }
      }

      const host = await freshHost(w, new AesGcmPayloadCipher(Buffer.from(kit), "staging"));
      const restored = await host.ledger.reconstruct();
      expect(stateDigest(restored)).toBe(stateDigest(await w.ledger.reconstruct()));
      expectScans(restored, HISTORY);
      evidence.encrypted_payload_blobs = blobKeys.length;
      evidence.restores_verified! += 1;
    });

    it("a wrong key prevents recovery and checkpoint writes, and missing or short keys are rejected", async () => {
      const { w } = await encrypted();
      const written = await w.logA.snapshot();
      const wrong = new AesGcmPayloadCipher(randomBytes(32), "staging");
      const host = await freshHost(w, wrong);
      await expect(host.ledger.reconstruct()).rejects.toBeInstanceOf(PayloadDecryptionError);
      // A reader remembers a payload key failure. Test issuance without that prior error.
      const issuer = await freshHost(w, wrong);
      await expect(issuer.ledger.writeBaselineCheckpoint(1, "op-ckpt-wrong-key")).rejects.toBeInstanceOf(PayloadDecryptionError);
      for (const copy of [host, issuer]) {
        expect(await copy.logA.snapshot()).toEqual(written);
        expect(copy.witness.history).toEqual([]);
      }
      expect(() => new TwoPhaseLedger(host.logA, host.witness, { now: w.clock.now } as never)).toThrow(
        /Payload cipher required/,
      );
      expect(() => new AesGcmPayloadCipher(randomBytes(16), "staging")).toThrow(/32-byte key/);
    });
  });
}
