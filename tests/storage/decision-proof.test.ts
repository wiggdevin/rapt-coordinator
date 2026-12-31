import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createStoresFromEnv } from "../../src/config/index.js";
import { DecisionProof } from "../../src/ledger/decision.js";
import { entryKey } from "../../src/ledger/protocol.js";
import { canonicalJson, decisionKey, sha256Hex, TwoPhaseLedger, type CacheEvent } from "../../src/ledger/wal.js";
import { fakeStores, runtime } from "./fakes.js";

const keys = () => ({ ledgerId: "proof-test", ...generateKeyPairSync("ed25519") });
const restrict = { op_id: "withdraw", epoch: 1, op_type: "WITHDRAW_COPY" as const, payload: { copy_id: "copy" } };
const grant = { op_id: "restore", epoch: 1, op_type: "REINSTATE_COPY" as const, payload: restrict.payload };

async function fixture(checkpoint: boolean) {
  const { fake, env } = fakeStores();
  const signing = keys();
  const events: CacheEvent[] = [];
  const open = (writer = false) => {
    const { logA, witnessB, cipher } = createStoresFromEnv(env, { ...runtime, fetch: fake.fetch });
    const checkpoints = writer ? signing : { ...signing, privateKey: undefined };
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints, onCacheEvent: e => events.push(e) });
    return { ledger, logA, witnessB, cipher };
  };
  const writer = open(true).ledger;
  await writer.recordRestriction(restrict);
  const { entry } = await writer.proposeGrant(grant);
  if (checkpoint) await writer.writeBaselineCheckpoint(1, "base");
  const ref = { op_id: grant.op_id, ref_seq: entry.seq, epoch: 1 };
  return { fake, signing, events, open, writer, entry, ref };
}

for (const decision of ["COMMIT", "ABORT"] as const) {
  it.each([false, true])("reconciles a signed " + decision + " with only a public key (checkpoint %s)", async checkpoint => {
    const { writer, ref, open, fake } = await fixture(checkpoint);
    const { ledger } = open();
    fake.requests.length = 0;
    await expect(ledger.writeAtomicDecision({ ...ref, decision })).rejects.toThrow(/signing key required/);
    await expect(decision === "COMMIT" ? ledger.commitGrant(ref) : ledger.abortGrant(ref)).rejects.toThrow(/signing key required/);
    expect(fake.requests.some(r => r.method === "PUT")).toBe(false);
    const original = await writer.writeAtomicDecision({ ...ref, decision });
    expect(await ledger.getDecision(ref.op_id)).toEqual(original);
    fake.requests.length = 0;
    expect(await ledger.reconcilePendingDecisions(1)).toEqual({
      drivenCommits: decision === "COMMIT" ? [ref.op_id] : [],
      drivenAborts: decision === "ABORT" ? [ref.op_id] : [],
    });
    expect(fake.requests.some(r => r.method === "PUT" && r.key.startsWith("decisions/"))).toBe(false);
    const state = await ledger.reconstruct();
    expect(state.withdrawnCopies.has("copy")).toBe(decision === "ABORT");
    expect(await ledger.audit()).toEqual(state);
  });

  it.each(["unsigned", "wrong key", "wrong ledger", "altered", "changed kind", "wrong proposal", "no proposal", "stale"])(
    "ignores " + decision + " with %s while repairing an unrelated decision", async mode => {
      const { writer, ref, signing, entry, fake, events, open } = await fixture(true);
      const op_id = mode === "no proposal" ? "absent" : ref.op_id;
      const record = { decision, op_id, ref_seq: ref.ref_seq, decided_at: runtime.now().toISOString() };
      const proposalHash = mode === "wrong proposal" ? sha256Hex("different") : entry.entry_hash;
      const proof = new DecisionProof(mode === "wrong key" ? keys() :
        mode === "wrong ledger" ? { ...signing, ledgerId: "other" } : signing);
      let body = proof.seal({ epoch: 1, record, proposalHash });
      if (mode === "unsigned") body = canonicalJson(record);
      if (mode === "altered") body = canonicalJson({ ...JSON.parse(body), epoch: 2 });
      if (mode === "changed kind") body = canonicalJson({ ...JSON.parse(body),
        record: { ...record, decision: decision === "COMMIT" ? "ABORT" : "COMMIT" } });
      if (mode === "stale") await writer.recordRestriction({ epoch: 2, op_id: "bump",
        op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2 } });
      fake.r2.set(decisionKey(op_id), { body, etag: '"test"' });
      fake.r2.set("pending/" + op_id + ".json", { body: "pending", etag: '"pending"' });
      const epoch = mode === "stale" ? 2 : 1;
      await writer.writeAtomicDecision({ decision: "ABORT", epoch, op_id: "other", ref_intent_id: "intent" });
      const { ledger } = open();
      events.length = 0;
      if (["unsigned", "wrong key", "wrong ledger", "altered", "changed kind"].includes(mode)) {
        expect(await ledger.getDecision(op_id)).toBeNull();
      }
      expect(await ledger.reconcilePendingDecisions(epoch)).toEqual({ drivenCommits: [], drivenAborts: ["other"] });
      expect(events.some(e => e.kind === "decision-proof")).toBe(true);
      expect(await ledger.findSequencedDecisionForOp(op_id)).toBeNull();
      expect(await ledger.findProposalForOp(ref.op_id)).toEqual(entry);
      for (const state of [await ledger.reconstruct(), await ledger.audit()]) {
        expect(state.withdrawnCopies.has("copy")).toBe(true);
        expect(state.orphanedDecisions.size).toBe(0);
        expect(state.pendingLogACommits.size).toBe(0);
      }
    });

  it("refuses to promote an earlier " + decision + " into the caller's epoch", async () => {
    const { writer, ref, open, fake } = await fixture(false);
    await writer.writeAtomicDecision({ ...ref, decision });
    const { ledger } = open();
    expect(await ledger.reconcilePendingDecisions(2)).toEqual({ drivenCommits: [], drivenAborts: [] });
    expect(fake.r2.has(entryKey(3))).toBe(false);
    expect((await ledger.reconstruct()).withdrawnCopies.has("copy")).toBe(true);
  });

  it("rejects a sequenced " + decision + " whose proof is missing", async () => {
    const { writer, ref, open, fake } = await fixture(false);
    if (decision === "COMMIT") await writer.commitGrant(ref);
    else await writer.abortGrant(ref);
    const obj = fake.r2.get(decisionKey(ref.op_id))!;
    obj.body = canonicalJson(JSON.parse(obj.body).record);
    await expect(open().ledger.audit()).rejects.toThrow(/mutex mismatch/);
  });

  it("records a cold withdrawal during a paused invalid " + decision + " read", async () => {
    const { ref, open, fake } = await fixture(true);
    const key = decisionKey(ref.op_id);
    fake.r2.set(key, { body: canonicalJson({ decision, ...ref }), etag: '"test"' });
    const { ledger, logA } = open();
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const get = logA.get.bind(logA);
    vi.spyOn(logA, "get").mockImplementation(async k => {
      if (k === key) {
        held.resolve();
        await release.promise;
      }
      return get(k);
    });
    const repair = ledger.reconcilePendingDecisions(1);
    await held.promise;
    try {
      const result = await ledger.recordRestriction({ ...restrict, op_id: "new", payload: { copy_id: "new" } });
      expect(result.witnessed).toBe(true);
      expect(result.entry.seq).toBe(5);
    } finally { release.resolve(); }
    expect(await repair).toEqual({ drivenCommits: [], drivenAborts: [] });
    expect((await ledger.audit()).withdrawnCopies).toEqual(new Set(["copy", "new"]));
  });
}

it("sealing an ABORT across epochs uses the current epoch, while a stale COMMIT is refused", async () => {
  const { writer, ref, fake } = await fixture(true);
  await writer.recordRestriction({ epoch: 2, op_id: "bump", op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2 } });
  await expect(writer.writeAtomicDecision({ decision: "COMMIT", op_id: ref.op_id, ref_seq: ref.ref_seq }))
    .rejects.toMatchObject({ name: "SupersededByEpochError", epoch: 2 });
  expect(fake.r2.has(decisionKey(ref.op_id))).toBe(false);
  expect((await writer.abortGrant(ref)).entry.epoch).toBe(2);
  expect((await writer.getDecision(ref.op_id))?.epoch).toBe(2);
  expect(fake.r2.has("pending/" + ref.op_id + ".json")).toBe(false);
});

it("refuses a mismatched private key before registration", async () => {
  const { open, signing, ref, fake } = await fixture(false);
  const { logA, witnessB, cipher } = open();
  const other = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints: { ...signing, privateKey: keys().privateKey } });
  await expect(other.commitGrant(ref)).rejects.toThrow(/key mismatch/);
  expect(fake.r2.has(decisionKey(ref.op_id))).toBe(false);
  expect(fake.r2.has("pending/" + ref.op_id + ".json")).toBe(false);
});

const bump = { epoch: 2, op_id: "bump", op_type: "EPOCH_INCREMENT" as const, payload: { new_epoch: 2 } };

it("terminal state reports superseded by epoch on lookup and retry", async () => {
  const { writer, ref, open, events } = await fixture(true);
  await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
  await writer.recordRestriction(bump);
  const { ledger } = open();
  events.length = 0;
  expect(await ledger.getDecisionOutcome(ref.op_id)).toEqual({ status: "superseded", epoch: 2 });
  expect(events.filter(e => e.kind === "decision-proof")).toHaveLength(1);
  expect(await ledger.getDecision(ref.op_id)).toBeNull();
  for (const retry of [() => writer.commitGrant(ref), () => writer.proposeGrant(grant),
    () => writer.commitGrant({ ...ref, epoch: 2 }), () => writer.abortGrant(ref)]) {
    events.length = 0;
    await expect(retry()).rejects.toMatchObject({ name: "SupersededByEpochError", epoch: 2 });
    expect(events.filter(e => e.kind === "decision-proof")).toHaveLength(1);
  }
  events.length = 0;
  expect(await open().ledger.tryAbortGrant(ref)).toEqual({ sealed: false, reason: "superseded", epoch: 2 });
  expect(events.filter(e => e.kind === "decision-proof")).toHaveLength(1);
  expect((await ledger.audit()).withdrawnCopies.has("copy")).toBe(true);
});

it("checkpoint issuance retires an overtaken decision and recovers after a future caller epoch", async () => {
  const { writer, fake, open } = await fixture(false);
  const put = vi.spyOn(writer, "commitGrant").mockImplementationOnce(async ref => {
    await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
    throw new Error("interrupted");
  });
  await expect(writer.writeBaselineCheckpoint(1, "old")).rejects.toThrow("interrupted");
  put.mockRestore();
  await writer.recordRestriction(bump);
  await expect(writer.writeBaselineCheckpoint(3, "new")).rejects.toThrow(/ahead/);
  await expect(writer.writeBaselineCheckpoint(2, "old")).rejects.toMatchObject({ name: "SupersededByEpochError", epoch: 2 });
  await writer.writeBaselineCheckpoint(2, "new");
  expect(fake.r2.has("pending/old.json")).toBe(false);
  expect(await open().ledger.reconstruct()).toEqual(await writer.audit());
  expect(await writer.getDecision("old")).toBeNull();
});

it.each(["COMMIT", "ABORT"] as const)("finished operations return the original %s before epoch comparison", async decision => {
  const { writer, ref, open } = await fixture(true);
  const method = decision === "COMMIT" ? "commitGrant" : "abortGrant";
  const original = await writer[method](ref);
  const checkpoint = await writer.writeBaselineCheckpoint(1, "finished");
  await writer.recordRestriction(bump);
  const { ledger } = open();
  await ledger.reconstruct();
  expect(await ledger[method]({ ...ref, epoch: 2 })).toEqual(original);
  expect((await writer.writeAtomicDecision({ ...ref, decision, epoch: 2 })).epoch).toBe(1);
  expect(await writer.writeBaselineCheckpoint(2, "finished")).toEqual(checkpoint);
});

it("reconcile sorts mixed epochs and reports a void decision only once", async () => {
  const { writer, ref, open, events } = await fixture(true);
  await writer.writeAtomicDecision({ ...ref, decision: "ABORT" });
  await writer.recordRestriction(bump);
  for (const [op_id, epoch] of [["a", 3], ["z", 2]] as const) {
    await writer.writeAtomicDecision({ op_id, epoch, decision: "ABORT", ref_intent_id: "intent" });
  }
  events.length = 0;
  expect((await open().ledger.reconcilePendingDecisions(2)).drivenAborts).toEqual(["z", "a"]);
  expect(events.filter(e => e.kind === "decision-proof")).toHaveLength(1);
});

it.each(["wrong proposal", "wrong epoch", "wrong signature"])("getDecision validates fully with %s", async fault => {
  const { writer, signing, entry, ref, fake, events, open } = await fixture(true);
  const record = { decision: "COMMIT" as const, op_id: ref.op_id, ref_seq: ref.ref_seq, decided_at: runtime.now().toISOString() };
  const body = new DecisionProof(fault === "wrong signature" ? keys() : signing).seal({
    epoch: 1, record, proposalHash: fault === "wrong proposal" ? sha256Hex("different") : entry.entry_hash });
  if (fault === "wrong epoch") await writer.recordRestriction(bump);
  fake.r2.set(decisionKey(ref.op_id), { body, etag: '"proof"' });
  events.length = 0;
  expect(await open().ledger.getDecision(ref.op_id)).toBeNull();
  expect(events.filter(e => e.kind === "decision-proof")).toHaveLength(1);
});

it("typed outcomes for the rollback path distinguish unsealed decisions", async () => {
  const { writer, ref, fake, open } = await fixture(true);
  expect(await open().ledger.tryAbortGrant(ref)).toEqual({ sealed: false, reason: "no_signing_key" });
  fake.r2.set(decisionKey("bad"), { body: "{}", etag: '"bad"' });
  expect(await writer.tryAbortGrant({ epoch: 1, op_id: "bad", ref_intent_id: "i" }))
    .toEqual({ sealed: false, reason: "occupied_without_valid_proof" });
  await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
  await expect(open().ledger.tryAbortGrant(ref)).rejects.toThrow(/committed/);
  await writer.recordRestriction(bump);
  expect(await writer.tryAbortGrant(ref)).toEqual({ sealed: false, reason: "superseded", epoch: 2 });
  expect(await writer.tryAbortGrant({ op_id: "free", epoch: 1, ref_intent_id: "i" }))
    .toMatchObject({ sealed: true, entry: { kind: "ABORT", epoch: 2 } });
});

it("recordRestriction stays durable behind an unwitnessed COMMIT with invalid proof", async () => {
  const { fake, writer, ref } = await fixture(true);
  fake.failWrites = true;
  expect((await writer.commitGrant(ref)).witnessed).toBe(false);
  fake.failWrites = false;
  fake.r2.get(decisionKey(ref.op_id))!.body = "{}";
  const result = await writer.recordRestriction({ ...restrict, op_id: "new" });
  expect(result.witnessed).toBe(false);
  expect(fake.r2.has(entryKey(result.entry.seq))).toBe(true);
  expect(fake.versions.length).toBe(result.entry.seq - 2);
});
