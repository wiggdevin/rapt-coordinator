import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createStoresFromEnv } from "../../src/config/index.js";
import { Checkpoints } from "../../src/ledger/checkpoint.js";
import { DecisionProof } from "../../src/ledger/decision.js";
import { entryKey } from "../../src/ledger/protocol.js";
import { canonicalJson, decisionKey, sha256Hex, SupersededByEpochError, TwoPhaseLedger, type CacheEvent } from "../../src/ledger/wal.js";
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

  it.each([1, 3])("reconciles a pending " + decision + " at its signed epoch for caller epoch %i", async epoch => {
    const { writer, ref, open } = await fixture(false);
    await writer.writeAtomicDecision({ ...ref, decision, epoch: 2 });
    const { ledger } = open();
    const result = await ledger.reconcilePendingDecisions(epoch);
    expect(decision === "COMMIT" ? result.drivenCommits : result.drivenAborts).toEqual([ref.op_id]);
    expect(await ledger.findSequencedDecisionForOp(ref.op_id)).toMatchObject({ kind: decision, epoch: 2 });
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

async function interruptedCheckpoint(mode: "void" | "invalid" | "absent") {
  const f = await fixture(false);
  const { writer, fake } = f;
  const commit = vi.spyOn(writer, "commitGrant").mockImplementationOnce(async ref => {
    if (mode === "void") await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
    if (mode === "invalid") fake.r2.set(decisionKey("old"), { body: "{}", etag: '"bad"' });
    throw new Error("interrupted");
  });
  await expect(writer.writeBaselineCheckpoint(1, "old")).rejects.toThrow("interrupted");
  commit.mockRestore();
  await writer.recordRestriction(bump);
  return f;
}

it("refuses the same checkpoint ID before retrying an overtaken commit", async () => {
  const { writer } = await interruptedCheckpoint("void");
  const commit = vi.spyOn(writer, "commitGrant");
  await expect(writer.writeBaselineCheckpoint(2, "old")).rejects.toBeInstanceOf(SupersededByEpochError);
  expect(commit).not.toHaveBeenCalled();
});

it("checkpoint issuance retires a void marker without trying to abort it and recovers after a future epoch", async () => {
  const { writer, fake, open } = await interruptedCheckpoint("void");
  const abort = vi.spyOn(writer, "tryAbortGrant");
  await expect(writer.writeBaselineCheckpoint(3, "new")).rejects.toThrow(/ahead/);
  await writer.writeBaselineCheckpoint(2, "new");
  expect(abort).not.toHaveBeenCalled();
  expect(fake.r2.has("pending/old.json")).toBe(false);
  expect(await open().ledger.reconstruct()).toEqual(await writer.audit());
  expect(await writer.getDecision("old")).toBeNull();
});

it("retires a checkpoint marker when an invalid proof occupies the ABORT name", async () => {
  const { writer, fake } = await interruptedCheckpoint("invalid");
  fake.r2.set("pending/old.json", { body: "pending", etag: '"old"' });
  await writer.writeBaselineCheckpoint(2, "new");
  expect(fake.r2.has("pending/old.json")).toBe(false);
  expect(await writer.findSequencedDecisionForOp("old")).toBeNull();
});

it("preserves an undecided checkpoint when retirement requires a signing key", async () => {
  const { open, fake } = await interruptedCheckpoint("absent");
  fake.r2.set("pending/old.json", { body: "pending", etag: '"old"' });
  await expect(open().ledger.writeBaselineCheckpoint(2, "new")).rejects.toThrow("Decision signing key required");
  expect(fake.r2.has("pending/old.json")).toBe(true);
});

it("excludes void proposals from the checkpoint image but retains genuinely open proposals", async () => {
  const { writer, open, signing, ref } = await interruptedCheckpoint("void");
  const { seq } = await writer.writeBaselineCheckpoint(2, "new");
  const { logA, cipher } = open();
  const cp = new Checkpoints(logA, cipher, signing);
  const proposal = await writer.findProposalForOp("new");
  const image = await cp.load(await writer.getProposalPayload("new"), proposal!, seq);
  expect(image.open.map(e => e.op_id)).toEqual([ref.op_id]);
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
  expect(await open().ledger.tryAbortGrant(ref)).toEqual({ sealed: false, reason: "no_signing_key", epoch: 1 });
  fake.r2.set(decisionKey("bad"), { body: "{}", etag: '"bad"' });
  expect(await writer.tryAbortGrant({ epoch: 1, op_id: "bad", ref_intent_id: "i" }))
    .toEqual({ sealed: false, reason: "occupied_without_valid_proof", epoch: 1 });
  await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
  for (const ledger of [writer, open().ledger]) await expect(ledger.tryAbortGrant(ref)).rejects.toThrow("Already committed");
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

it.each([1, 3])("seals an existing ABORT at its signed epoch on a retry at epoch %i", async epoch => {
  const { writer, ref } = await fixture(true);
  await writer.writeAtomicDecision({ ...ref, decision: "ABORT", epoch: 2 });
  expect((await writer.abortGrant({ ...ref, epoch })).entry).toMatchObject({ kind: "ABORT", epoch: 2 });
});

it.each(["superseded", "occupied_without_valid_proof"])("reports %s on an intent retry after a delayed proposal", async reason => {
  const { writer, fake } = await fixture(true);
  const intent = { op_id: "late", epoch: 1, ref_intent_id: "intent" };
  await writer.writeAtomicDecision({ ...intent, decision: "ABORT" });
  await writer.proposeGrant({ ...grant, op_id: intent.op_id });
  await writer.recordRestriction(bump);
  if (reason !== "superseded") fake.r2.get(decisionKey(intent.op_id))!.body = "{}";
  expect(await writer.tryAbortGrant(intent)).toEqual({ sealed: false, reason, epoch: 2 });
});

it("reports an occupied name before a missing signing key with the ledger epoch", async () => {
  const { writer, ref, open, fake } = await fixture(true);
  await writer.recordRestriction(bump);
  const { ledger } = open();
  expect(await ledger.tryAbortGrant(ref)).toEqual({ sealed: false, reason: "no_signing_key", epoch: 2 });
  fake.r2.set(decisionKey(ref.op_id), { body: "{}", etag: '"bad"' });
  expect(await ledger.tryAbortGrant(ref)).toEqual({ sealed: false, reason: "occupied_without_valid_proof", epoch: 2 });
});

it.each(["append", "reconcile"])("handles an epoch increment winning the %s race", async mode => {
  const { writer, ref, open, events } = await fixture(true);
  const { ledger, logA } = open(true);
  if (mode === "reconcile") {
    await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
    await writer.writeAtomicDecision({ op_id: "next", epoch: 2, decision: "ABORT", ref_intent_id: "i" });
  }
  const put = logA.putIfAbsent.bind(logA);
  vi.spyOn(logA, "putIfAbsent").mockImplementation(async (key, body) => {
    if (key === entryKey(5)) await writer.recordRestriction(bump);
    return put(key, body);
  });
  events.length = 0;
  if (mode === "append") await expect(ledger.commitGrant(ref)).rejects.toBeInstanceOf(SupersededByEpochError);
  else expect(await ledger.reconcilePendingDecisions(1)).toEqual({ drivenCommits: [], drivenAborts: ["next"] });
  expect(events.filter(e => e.kind === "decision-proof")).toHaveLength(1);
  expect(await ledger.findSequencedDecisionForOp(ref.op_id)).toBeNull();
});

it.each(["sequenced mismatch", "newer proposal", "unwitnessed proposal"])("getDecisionOutcome rejects a %s", async fault => {
  const { writer, ref, entry, open, signing, fake, events } = await fixture(false);
  if (fault === "sequenced mismatch") await writer.abortGrant(ref);
  if (fault === "unwitnessed proposal") fake.versions.shift();
  const record = { decision: "COMMIT" as const, op_id: ref.op_id, ref_seq: ref.ref_seq, decided_at: runtime.now().toISOString() };
  const body = new DecisionProof(signing).seal({ record, epoch: fault === "newer proposal" ? 0 : 1, proposalHash: entry.entry_hash });
  fake.r2.set(decisionKey(ref.op_id), { body, etag: '"proof"' });
  events.length = 0;
  expect(await open().ledger.getDecisionOutcome(ref.op_id)).toEqual({ status: "invalid" });
  expect(events.filter(e => e.kind === "decision-proof")).toHaveLength(1);
});

it.each([1, 2])("refuses PROPOSE at epoch %i after an overtaken intent-only ABORT", async epoch => {
  const { writer, open, fake, events } = await fixture(true);
  const op_id = "overtaken";
  await writer.writeAtomicDecision({ op_id, ref_intent_id: "intent", decision: "ABORT", epoch: 1 });
  await writer.recordRestriction(bump);
  for (const ledger of [writer, open(true).ledger]) {
    events.length = fake.requests.length = 0;
    await expect(ledger.proposeGrant({ ...grant, op_id, epoch })).rejects.toBeInstanceOf(SupersededByEpochError);
    expect(events.filter(e => e.kind === "decision-proof")).toHaveLength(1);
    expect(fake.requests.some(r => r.method === "PUT")).toBe(false);
  }
});

it("accepts an ordinary new operation after an epoch change with one decision read", async () => {
  const { writer, fake } = await fixture(true);
  await writer.recordRestriction(bump);
  fake.requests.length = 0;
  const { entry } = await writer.proposeGrant({ ...grant, epoch: 2, op_id: "fresh" });
  expect(entry).toMatchObject({ kind: "PROPOSE", epoch: 2, op_id: "fresh" });
  expect(fake.requests.filter(r => r.key === decisionKey("fresh"))).toHaveLength(1);
});

it("reconciles the same epoch by proposal sequence then operation ID in either listing order", async () => {
  for (const reverse of [false, true]) {
    const { writer, ref, open } = await fixture(false);
    const { entry } = await writer.proposeGrant({ ...grant, op_id: "A" });
    await writer.writeAtomicDecision({ ...ref, decision: "ABORT" });
    await writer.writeAtomicDecision({ epoch: 1, decision: "ABORT", op_id: "A", ref_seq: entry.seq });
    for (const op_id of ["a", "Z"]) {
      await writer.writeAtomicDecision({ op_id, decision: "ABORT", epoch: 1, ref_intent_id: "i" });
    }
    const { ledger, logA } = open();
    const list = logA.listObjects.bind(logA);
    vi.spyOn(logA, "listObjects").mockImplementation(async (prefix, after) => {
      const items = await list(prefix, after);
      return reverse && prefix === "decisions/" ? items.reverse() : items;
    });
    expect((await ledger.reconcilePendingDecisions(1)).drivenAborts).toEqual([ref.op_id, "A", "Z", "a"]);
  }
});

it("keeps nested diagnostic passes separate for two ledgers sharing both stores", async () => {
  const { fake, open, signing, ref } = await fixture(true);
  const { logA, witnessB, cipher } = open();
  fake.r2.set(decisionKey(ref.op_id), { body: "{}", etag: '"invalid"' });
  const reports: string[] = [];
  let nested: Promise<unknown> | undefined;
  const second = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints: signing, onCacheEvent(e) {
    if (e.kind === "decision-proof") reports.push("second");
  } });
  const first = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints: signing, onCacheEvent(e) {
    if (e.kind !== "decision-proof") return;
    reports.push("first");
    nested = second.audit();
  } });
  await first.audit();
  await nested;
  expect(reports).toEqual(["first", "second"]);
});

it.each(["restriction", "checkpoint"])("starts fresh reporting on re-entering a %s", async mode => {
  const { fake, writer, ref, open, signing } = await fixture(true);
  if (mode === "restriction") {
    fake.failWrites = true;
    await writer.commitGrant(ref);
    fake.failWrites = false;
  }
  fake.r2.set(decisionKey(ref.op_id), { body: "{}", etag: '"bad"' });
  const { logA, witnessB, cipher } = open();
  let reports = 0;
  let nested: Promise<unknown> | undefined;
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints: signing, onCacheEvent(e) {
    if (e.kind === "decision-proof" && ++reports === 1) nested = run("inner");
  } });
  // Refuse the future epoch after auditing so neither checkpoint call publishes an image.
  function run(op_id: string) {
    return mode === "restriction" ? ledger.recordRestriction({ ...restrict, op_id })
      : expect(ledger.writeBaselineCheckpoint(2, op_id)).rejects.toThrow(/ahead/);
  }
  await run("outer");
  await nested;
  expect(reports).toBe(2);
});

it("refuses a pending COMMIT retry at a different epoch with 412", async () => {
  const { writer, ref } = await fixture(true);
  await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
  await expect(writer.commitGrant({ ...ref, epoch: 2 })).rejects.toMatchObject({ status: 412 });
  expect(await writer.findSequencedDecisionForOp(ref.op_id)).toBeNull();
});

it("returns the preflight epoch for a sequenced ABORT whose proof is missing", async () => {
  const { writer, ref, fake } = await fixture(true);
  await writer.abortGrant(ref);
  await writer.recordRestriction(bump);
  fake.r2.delete(decisionKey(ref.op_id));
  expect(await writer.tryAbortGrant(ref)).toEqual({ sealed: false, reason: "occupied_without_valid_proof", epoch: 2 });
});

it("describes a sequenced COMMIT without assuming its witness status", async () => {
  const { writer, ref, fake } = await fixture(true);
  fake.failWrites = true;
  expect((await writer.commitGrant(ref)).witnessed).toBe(false);
  fake.failWrites = false;
  await expect(writer.tryAbortGrant(ref)).rejects.toThrow("Log A contains a COMMIT entry");
});
