import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import { createStoresFromEnv } from "../../src/config/index.js";
import { entryKey, toWitness } from "../../src/ledger/protocol.js";
import { TwoPhaseLedger, RecoveryFailClosedError, canonicalJson, decisionKey, sha256Hex,
  type CheckpointKeys, type CacheEvent } from "../../src/ledger/wal.js";
import { fakeStores, runtime } from "./fakes.js";

const keys = (): CheckpointKeys => ({ ledgerId: "fixture", ...generateKeyPairSync("ed25519") });
const restrict = { epoch: 1, op_id: "block", op_type: "WITHDRAW_COPY" as const, payload: { copy_id: "c" } };
const grant = { epoch: 1, op_id: "allow", op_type: "REINSTATE_COPY" as const, payload: { copy_id: "c" } };
const hint = "checkpoint-index/latest.json";

function setup() {
  const { fake, env } = fakeStores("run/");
  const checkpoints = keys();
  const events: CacheEvent[] = [];
  const open = (signing = checkpoints) => {
    const { logA, witnessB, cipher } = createStoresFromEnv(env, { ...runtime, fetch: fake.fetch });
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints: signing, onCacheEvent: e => events.push(e) });
    return { ledger, logA, witnessB, cipher };
  };
  return { ...open(), open, checkpoints, fake, events };
}

it.each([2500, 10000, 50000])("bounds verified storage calls at %i entries", async n => {
  const { fake, ledger, open, checkpoints } = setup();
  fake.pageSize = 1000;
  let prev_hash = "0".repeat(64);
  for (let seq = 1; seq <= n; seq++) {
    // Include enough immutable historical mutexes to expose a full decision scan.
    const op_id = String(seq);
    const ts = runtime.now().toISOString();
    const common = { seq, prev_hash, op_id, ts, epoch: 1 };
    const body = canonicalJson({ op_id, ref_intent_id: op_id, decision: "ABORT", decided_at: ts });
    const fields = seq % 5 === 0
      ? { ...common, kind: "ABORT" as const, ref_intent_id: op_id, decision_hash: sha256Hex(body) }
      : { ...common, kind: "RESTRICT" as const, op_type: restrict.op_type, payload: { copy_id: op_id } };
    if (fields.kind === "ABORT") fake.r2.set("run/" + decisionKey(op_id), { body, etag: '"' + seq + '"' });
    const entry = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
    fake.r2.set("run/" + entryKey(seq), { body: canonicalJson(entry), etag: '"' + seq + '"' });
    fake.addVersion("run/witness/" + String(seq).padStart(20, "0") + ".json", canonicalJson(toWitness(entry)));
    prev_hash = entry.entry_hash;
  }
  expect((await ledger.audit()).withdrawnCopies.size).toBe(n * 4 / 5);
  fake.requests.length = 0;
  await ledger.proposeGrant({ ...grant, payload: { copy_id: "1" } });
  await ledger.commitGrant({ op_id: "allow", epoch: 1, ref_seq: n + 1 });
  const warm = fake.requests.length;
  expect(warm).toBeLessThanOrEqual(20);
  fake.requests.length = 0;
  await ledger.reconcilePendingDecisions(1);
  const beforeCheckpoint = fake.requests.length;
  expect(beforeCheckpoint).toBeLessThanOrEqual(20);
  await ledger.writeBaselineCheckpoint(1, "baseline");
  await ledger.recordRestriction(restrict);
  fake.requests.length = 0;
  const cold = open({ ...checkpoints, privateKey: undefined }).ledger;
  const state = await cold.reconstruct();
  const recovery = fake.requests.length;
  expect(state.logASeq).toBe(n + 5);
  expect(state.withdrawnCopies.size).toBe(n * 4 / 5);
  expect(state.withdrawnCopies.has("1")).toBe(false);
  expect(state.withdrawnCopies.has("c")).toBe(true);
  expect(recovery).toBeLessThanOrEqual(24);
  expect(fake.requests.some(r => r.key === "run/" + entryKey(1))).toBe(false);
  fake.requests.length = 0;
  await cold.reconcilePendingDecisions(1);
  const idle = fake.requests.length;
  expect(idle).toBeLessThanOrEqual(20);
  fake.requests.length = 0;
  await cold.proposeGrant({ ...grant, op_id: "after" });
  await cold.commitGrant({ op_id: "after", epoch: 1, ref_seq: n + 6 });
  const resumed = fake.requests.length;
  expect(resumed).toBeLessThanOrEqual(20);
  console.info({ n, warm, beforeCheckpoint, recovery, idle, resumed });
}, 180000);

it("preserves open proposals, withdrawal precedence and historical retries across a checkpoint", async () => {
  const { ledger, open } = setup();
  await ledger.proposeGrant(grant);
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  const cold = open().ledger;
  expect((await cold.reconstruct()).withdrawnCopies.has("c")).toBe(true);
  await cold.commitGrant({ epoch: 1, op_id: "allow", ref_seq: 1 });
  expect((await cold.reconstruct()).withdrawnCopies.has("c")).toBe(true);
  expect((await cold.recordRestriction(restrict)).entry.seq).toBe(2);
  expect(await cold.audit()).toEqual(await cold.reconstruct());
});

it("repairs orphaned COMMIT and intent ABORT without listing historical decisions", async () => {
  const { ledger, open, logA } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  const { entry } = await ledger.proposeGrant(grant);
  await ledger.writeAtomicDecision({ op_id: "allow", decision: "COMMIT", ref_seq: entry.seq });
  await ledger.writeAtomicDecision({ op_id: "abort", decision: "ABORT", ref_intent_id: "intent" });
  expect(await logA.list("pending/")).toHaveLength(2);
  const cold = open().ledger;
  expect(await cold.reconcilePendingDecisions(1)).toEqual({ drivenCommits: ["allow"], drivenAborts: ["abort"] });
  expect(await logA.list("pending/")).toEqual([]);
  expect((await cold.reconstruct()).withdrawnCopies.size).toBe(0);
  expect(await cold.audit()).toEqual(await cold.reconstruct());
});

it.each(["hint", "missing", "stale"])("handles a %s checkpoint index by verifying authoritative history", async mode => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  const old = fake.r2.get("run/" + hint)!;
  await ledger.recordRestriction({ ...restrict, op_id: "new", payload: { copy_id: "d" } });
  await ledger.writeBaselineCheckpoint(1, "second");
  if (mode === "hint") fake.r2.get("run/" + hint)!.body = "malformed";
  if (mode === "missing") fake.r2.delete("run/" + hint);
  if (mode === "stale") fake.r2.set("run/" + hint, old);
  expect((await open().ledger.reconstruct()).withdrawnCopies).toEqual(new Set(["c", "d"]));
});

it.each(["key", "domain", "segment", "boundary", "decision", "commit", "fork", "suffix"])("fails closed on invalid %s", async mode => {
  const { ledger, fake, open, checkpoints } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  await ledger.recordRestriction({ ...restrict, op_id: "extra" });
  if (mode === "segment") fake.r2.get([...fake.r2.keys()].find(k => k.includes("checkpoint-segments/"))!)!.body += "!";
  if (mode === "boundary") fake.r2.delete("run/" + entryKey(1));
  if (mode === "decision") fake.r2.delete("run/" + decisionKey("base"));
  if (mode === "commit") fake.r2.delete("run/" + entryKey(3));
  if (mode === "fork") fake.addVersion(fake.versions[1]!.key, "bad");
  if (mode === "suffix") fake.r2.delete("run/" + entryKey(4));
  const signing = mode === "key" ? keys() : mode === "domain" ? { ...checkpoints, ledgerId: "other" } : checkpoints;
  await expect(open(signing).ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it("splits a snapshot larger than the read limit into authenticated content-addressed chunks", async () => {
  const { ledger, fake, open } = setup();
  for (let i = 0; i < 3; i++) {
    const op_id = "batch-" + i;
    const prop = await ledger.proposeGrant({ op_id, epoch: 1, op_type: "BATCH_MINTED",
      payload: { batch_id: op_id, data: "λ".repeat(3 * 1024 * 1024) } });
    await ledger.commitGrant({ op_id, epoch: 1, ref_seq: prop.entry.seq });
  }
  await ledger.writeBaselineCheckpoint(1, "base");
  const chunks = [...fake.r2.entries()].filter(([k]) => k.includes("checkpoint-segments/"));
  expect(chunks.length).toBeGreaterThan(8);
  for (const [k, obj] of chunks) {
    expect(k.endsWith(sha256Hex(obj.body))).toBe(true);
    expect(Buffer.byteLength(obj.body)).toBeLessThanOrEqual(4 * 1024 * 1024);
  }
  expect((await open().ledger.reconstruct()).batches.size).toBe(3);
}, 30000);

it("rejects missing committed segments even with an intact discovery index", async () => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  fake.r2.delete([...fake.r2.keys()].find(k => k.includes("checkpoint-segments/"))!);
  await expect(open().ledger.reconstruct()).rejects.toThrow("Invalid signed checkpoint");
});

it("falls back on an unavailable index but refuses a witness outage", async () => {
  const { ledger, fake, open, events } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  const fetch = fake.fetch;
  fake.fetch = req => new URL(req.url).pathname.endsWith("/" + hint)
    ? Promise.resolve(new Response(null, { status: 503 })) : fetch(req);
  expect((await open().ledger.reconstruct()).withdrawnCopies.has("c")).toBe(true);
  expect(events).toEqual([{ kind: "read", sequence: 0, size: 0 }]);
  fake.fetch = fetch;
  fake.unavailable = true;
  await expect(open().ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it("forbids unsigned checkpoints and requires a signing key only at issuance", async () => {
  const { ledger, open, checkpoints } = setup();
  const reader = open({ ...checkpoints, privateKey: undefined }).ledger;
  await ledger.recordRestriction(restrict);
  await expect(reader.writeBaselineCheckpoint(1, "base")).rejects.toThrow("signing key required");
  await expect(ledger.proposeGrant({ ...grant, op_type: "BASELINE_CHECKPOINT" })).rejects.toThrow("writeBaselineCheckpoint");
  expect((await reader.audit()).logASeq).toBe(1);
});

it("checks all versions across B2 page boundaries including the overlap key", async () => {
  const { ledger, fake, witnessB } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.recordRestriction({ ...restrict, op_id: "second" });
  const { key, body } = fake.versions[0]!;
  fake.addVersion(key, body);
  fake.addVersion(key, body);
  await ledger.recordRestriction({ ...restrict, op_id: "third" });
  expect((await witnessB.getHistoryFrom(2)).map(e => e.seq)).toEqual([2, 3]);
  fake.addVersion(key, "fork");
  await expect(witnessB.getHistoryFrom(2)).rejects.toThrow("fork");
});

it("finds an orphaned grant even if its pending marker was removed", async () => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  const { entry } = await ledger.proposeGrant(grant);
  await ledger.writeAtomicDecision({ op_id: "allow", decision: "COMMIT", ref_seq: entry.seq });
  fake.r2.delete("run/pending/allow.json");
  expect((await open().ledger.reconstruct()).pendingLogACommits.has("allow")).toBe(true);
});

it("rejects simultaneous tail loss after learning a later witnessed height", async () => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  await ledger.recordRestriction({ ...restrict, op_id: "last" });
  const warm = open().ledger;
  expect((await warm.reconstruct()).witnessedSeq).toBe(4);
  fake.versions.shift();
  fake.r2.delete("run/" + entryKey(4));
  await expect(warm.reconstruct()).rejects.toThrow("regressed");
  await expect(warm.proposeGrant(grant)).rejects.toThrow("regressed");
});

it("checks pre-boundary history in a full audit and before signing a new checkpoint", async () => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.recordRestriction({ ...restrict, op_id: "second" });
  await ledger.writeBaselineCheckpoint(1, "base");
  const warm = open().ledger;
  await warm.reconstruct();
  fake.addVersion(fake.versions.at(-1)!.key, "fork");
  await expect(warm.audit()).rejects.toThrow("fork");
  await expect(warm.reconstruct()).rejects.toThrow("fork");
  await expect(warm.proposeGrant(grant)).rejects.toThrow("fork");
  await expect(warm.writeBaselineCheckpoint(1, "next")).rejects.toThrow("fork");
});

it("advances the warm overlap after signed recovery without losing operation idempotency", async () => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  const warm = open().ledger;
  await warm.reconstruct();
  for (let i = 0; i < 12; i++) {
    fake.requests.length = 0;
    const op_id = "grant-" + i;
    const { entry } = await warm.proposeGrant({ ...grant, op_id });
    await warm.commitGrant({ op_id, epoch: 1, ref_seq: entry.seq });
    expect(fake.requests.length).toBeLessThanOrEqual(20);
  }
  expect((await warm.proposeGrant({ ...grant, op_id: "grant-0" })).entry.seq).toBe(4);
  expect(await warm.reconstruct()).toEqual(await warm.audit());
});

it("preserves the restriction path during an outage after a failed cold read", async () => {
  const { ledger, fake } = setup();
  fake.unavailable = true;
  await expect(ledger.reconstruct()).rejects.toThrow();
  expect((await ledger.recordRestriction(restrict)).witnessed).toBe(false);
  fake.unavailable = false;
  await ledger.reconcilePendingDecisions(1);
  expect((await ledger.audit()).withdrawnCopies.has("c")).toBe(true);
});
