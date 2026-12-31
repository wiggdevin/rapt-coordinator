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

it("refuses a stale direct COMMIT before signing and a stale ABORT before registration", async () => {
  const { writer, ref, fake } = await fixture(true);
  await writer.recordRestriction({ epoch: 2, op_id: "bump", op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2 } });
  await expect(writer.writeAtomicDecision({ decision: "COMMIT", op_id: ref.op_id, ref_seq: ref.ref_seq }))
    .rejects.toThrow(/stale epoch/);
  await expect(writer.abortGrant(ref)).rejects.toThrow(/Stale epoch/);
  expect(fake.r2.has(decisionKey(ref.op_id))).toBe(false);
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
