import { PlaintextTestCipher } from "./plaintext.js";
import { expect, it, vi } from "vitest";
import { createStoresFromEnv } from "../../src/config/index.js";
import { checkEpoch, entryKey, toWitness } from "../../src/ledger/protocol.js";
import {
  canonicalJson, decisionKey, PreconditionFailedError, RecoveryFailClosedError,
  sha256Hex, StorageUnavailableError, TwoPhaseLedger, type CacheEvent,
} from "../../src/ledger/wal.js";
import { StorageAuthError } from "../../src/storage/index.js";
import { fakeStores, runtime } from "./fakes.js";

const pointer = { epoch: 1, op_id: "publish", op_type: "EDITION_POINTER_SET" as const, payload: {
  edition_id: "ed", approval_id: "approval", publication_rev: 1, release_epoch: 1,
  bundle_sha256: sha256Hex("bundle"), min_shell_version: "1.0.0",
} };
const commit = { epoch: 1, op_id: "publish", ref_seq: 1 };
const withdraw = { epoch: 1, op_id: "withdraw", op_type: "WITHDRAW_EDITION" as const, payload: { edition_id: "ed" } };
const snapshot = { checkpoint_seq: 0, epoch: 0, withdrawnEditions: [], withdrawnCopies: [],
  deletedOrders: [], consumedApprovals: [], editions: [], batches: [], credentialMappings: [] };
const baseline = { epoch: 1, op_id: "base", op_type: "BASELINE_CHECKPOINT" as const, payload: snapshot };

function fixture() {
  const stores = fakeStores();
  const events: CacheEvent[] = [];
  const open = () => {
    const { logA, witnessB, cipher } = createStoresFromEnv(stores.env, { ...runtime, fetch: stores.fake.fetch });
    return new TwoPhaseLedger(logA, witnessB, { cipher, onCacheEvent: (event: CacheEvent) => events.push(event) });
  };
  return { ...stores, events, open, ledger: open() };
}

it("rebuilds all four restrictions after a full witness outage", async () => {
  const { ledger, fake, open } = fixture();
  await ledger.proposeGrant(pointer);
  await ledger.commitGrant(commit);
  fake.unavailable = true;
  for (const params of [withdraw,
    { epoch: 1, op_id: "copy", op_type: "WITHDRAW_COPY", payload: { copy_id: "c" } },
    { epoch: 1, op_id: "order", op_type: "DELETE_ORDER", payload: { order_id: "o" } },
    { epoch: 2, op_id: "epoch", op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2 } },
  ] as const) expect((await ledger.recordRestriction(params)).witnessed).toBe(false);
  await expect(open().reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
  fake.unavailable = false;
  const state = await open().reconstruct();
  expect(state).toMatchObject({ epoch: 2, witnessedSeq: 2, logASeq: 6,
    withdrawnEditions: new Set(["ed"]), withdrawnCopies: new Set(["c"]), deletedOrders: new Set(["o"]) });
  await open().reconcilePendingDecisions(2);
  expect((await open().reconstruct()).witnessedSeq).toBe(6);
});

it("refuses truncation during an outage even after the last successful witness PUT", async () => {
  const { ledger, fake, remove, open } = fixture();
  await ledger.proposeGrant(pointer);
  await ledger.commitGrant(commit);
  remove(entryKey(2));
  fake.unavailable = true;
  await expect(ledger.recordRestriction(withdraw)).rejects.toThrow(/truncated/);
  expect(fake.r2.has(entryKey(2))).toBe(false);
  fake.unavailable = false;
  await expect(open().reconstruct()).rejects.toThrow(/truncated/);
});

it("rechecks the whole chain when B is down and rejects non-tail holes", async () => {
  const { ledger, fake, remove } = fixture();
  await ledger.proposeGrant(pointer);
  await ledger.commitGrant(commit);
  remove(entryKey(1));
  fake.unavailable = true;
  await expect(ledger.recordRestriction(withdraw)).rejects.toThrow(/gap/);
});

it("never degrades an authorization error into an outage", async () => {
  const { logA, witnessB, cipher, fake } = fixture();
  vi.spyOn(witnessB, "getHistory").mockRejectedValue(new StorageAuthError());
  await expect(new TwoPhaseLedger(logA, witnessB, { cipher }).recordRestriction(withdraw))
    .rejects.toBeInstanceOf(StorageAuthError);
  expect(fake.r2.size).toBe(0);
});

it.each(["outage", "truncated", "unwitnessed"])("warm COMMIT writes no decision on %s", async (failure) => {
  const { ledger, fake, remove } = fixture();
  if (failure === "unwitnessed") {
    fake.failWrites = true;
    await expect(ledger.proposeGrant(pointer)).rejects.toBeInstanceOf(StorageUnavailableError);
  } else await ledger.proposeGrant(pointer);
  if (failure === "truncated") remove(entryKey(1));
  if (failure === "outage") fake.unavailable = true;
  fake.requests.length = 0;
  await expect(ledger.commitGrant(commit)).rejects.toThrow();
  expect(fake.r2.has(decisionKey("publish"))).toBe(false);
  expect(fake.requests.some(r => r.method === "PUT")).toBe(false);
});

it("never uploads a grant blob while B is down", async () => {
  const { ledger, fake } = fixture();
  fake.unavailable = true;
  await expect(ledger.proposeGrant(pointer)).rejects.toBeInstanceOf(StorageUnavailableError);
  expect(fake.r2.size).toBe(0);
});

it("a warm reinstatement cannot beat an outage withdrawal", async () => {
  const { ledger, fake, open } = fixture();
  await ledger.proposeGrant({ ...pointer, op_type: "REINSTATE_EDITION" });
  fake.unavailable = true;
  await ledger.recordRestriction(withdraw);
  await expect(ledger.commitGrant(commit)).rejects.toBeInstanceOf(StorageUnavailableError);
  fake.unavailable = false;
  await open().reconcilePendingDecisions(1);
  expect((await open().reconstruct()).withdrawnEditions.has("ed")).toBe(true);
});

it.each(["missing", "different", "unwitnessed"])("refuses to sign a COMMIT with %s proposal", async (kind) => {
  const { ledger, fake } = fixture();
  if (kind === "different") await ledger.proposeGrant({ ...pointer, op_id: "other" });
  if (kind === "unwitnessed") {
    fake.failWrites = true;
    await expect(ledger.proposeGrant(pointer)).rejects.toThrow();
    fake.failWrites = false;
  }
  const log = () => [...fake.r2.keys()].filter(k => k.startsWith("log/"));
  const before = log();
  await expect(ledger.writeAtomicDecision({ op_id: "publish", decision: "COMMIT", ref_seq: 1 }))
    .rejects.toBeInstanceOf(PreconditionFailedError);
  expect(fake.r2.has(decisionKey("publish"))).toBe(false);
  expect((await ledger.reconcilePendingDecisions(1)).drivenCommits).toEqual([]);
  expect(log()).toEqual(before);
});

it("an unwitnessed pointer COMMIT leaves the edition inactive", async () => {
  const { fake, ledger, open } = fixture();
  await ledger.proposeGrant(pointer);
  fake.failWrites = true;
  expect((await ledger.commitGrant(commit)).witnessed).toBe(false);
  const state = await open().reconstruct();
  expect(state.pendingLogACommits.has("publish")).toBe(true);
  expect(state.editions.size).toBe(0);
  expect(state.consumedApprovals.size).toBe(0);
});

it.each([{ checkpoint_seq: 9999 }, { checkpoint_seq: 1 }, { checkpoint_seq: -1 }, { checkpoint_seq: undefined },
  { epoch: -1 }, { withdrawnCopies: [" "] }, { extra: true }])("rejects malformed baseline proposals (%#)", async change => {
  const { ledger, fake } = fixture();
  await expect(ledger.proposeGrant({ ...baseline, payload: { ...snapshot, ...change } }))
    .rejects.toBeInstanceOf(RecoveryFailClosedError);
  expect(fake.r2.size).toBe(0);
});

it("rejects a baseline covering an unwitnessed sequence", async () => {
  const { fake, ledger } = fixture();
  fake.unavailable = true;
  await ledger.recordRestriction(withdraw);
  fake.unavailable = false;
  await expect(ledger.proposeGrant({ ...baseline, payload: { ...snapshot, checkpoint_seq: 1 } }))
    .rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it.each([9999, undefined, 2])("rejects a stored baseline that could skip withdrawals (%#)", async checkpoint_seq => {
  const { logA, witnessB } = fixture();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher() });
  await ledger.recordRestriction(withdraw);
  // Model a legacy writer without going through the proposal validator.
  const body = canonicalJson({ ...snapshot, checkpoint_seq });
  const prev = await witnessB.getHead();
  const fields = { seq: 2, epoch: 1, prev_hash: prev!.head_hash, op_id: "base", kind: "PROPOSE" as const,
    op_type: baseline.op_type, payload_sha256: sha256Hex(body), payload_blob_key: "payloads/snap", ts: runtime.now().toISOString() };
  const entry = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
  await logA.putIfAbsent(fields.payload_blob_key, body);
  await logA.putIfAbsent(entryKey(2), canonicalJson(entry));
  await witnessB.commitHead(toWitness(entry));
  await ledger.commitGrant({ epoch: 1, op_id: "base", ref_seq: 2 });
  await ledger.recordRestriction({ ...withdraw, op_id: "later" });
  await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it("refuses oversized encrypted proposals before PUT", async () => {
  const { logA, witnessB, cipher, fake } = fixture();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  const put = vi.spyOn(logA, "putIfAbsent");
  const error = await ledger.proposeGrant({ ...pointer, payload: { data: "x".repeat(13 * 1024 * 1024) } })
    .then(() => "accepted", e => e.name);
  expect(error).toBe("StorageSizeError");
  expect(put.mock.calls.length).toBe(0);
  expect(fake.requests.some(r => r.method === "PUT")).toBe(false);
});

it("reports a 503 cache write without failing the witnessed checkpoint", async () => {
  const { fake, open, events } = fixture();
  const fetch = fake.fetch;
  fake.fetch = req => req.method === "PUT" && req.url.includes("checkpoints/")
    ? Promise.resolve(new Response(null, { status: 503 })) : fetch(req);
  expect((await open().writeBaselineCheckpoint(1, "base")).seq).toBe(2);
  expect(events).toContainEqual({ kind: "write", sequence: 2, size: expect.any(Number) });
  expect((await open().reconstruct()).witnessedSeq).toBe(2);
});

it("keeps a valid bundle when an uncached decision has invalid proof", async () => {
  const { ledger, fake, open, events } = fixture();
  await ledger.writeBaselineCheckpoint(1, "base");
  fake.r2.set(decisionKey("unknown"), { body: "{}", etag: '"new"' });
  events.length = 0;
  expect((await open().reconstruct()).logASeq).toBe(2);
  expect(events.map(e => e.kind)).toEqual(["decision-proof"]);
});

it.each(["corrupt", "missing", "format", "anchor"])("falls back to full reads on %s cache", async kind => {
  const { ledger, fake, cipher, open, events } = fixture();
  await ledger.recordRestriction(withdraw);
  await ledger.writeBaselineCheckpoint(1, "base");
  const key = [...fake.r2.keys()].find(k => k.startsWith("checkpoints/"))!;
  const obj = fake.r2.get(key)!;
  const epoch = 3;
  const context = { op_id: key.slice(-69, -5), epoch, op_type: "CACHE" };
  if (kind === "format") obj.body = cipher.encrypt('{"versions":[],"objects":[[1,2]]}', context);
  if (kind === "corrupt") obj.body = "bad";
  if (kind === "missing") {
    const fetch = fake.fetch;
    fake.fetch = req => {
      if (req.method === "GET" && req.url.endsWith(key)) fake.r2.delete(key);
      return fetch(req);
    };
  }
  if (kind === "anchor") {
    const op_id = sha256Hex("not the checkpoint");
    const body = cipher.encrypt(cipher.decrypt(obj.body, context), { ...context, op_id });
    fake.r2.delete(key);
    fake.r2.set(key.replace(context.op_id, op_id), { ...obj, body });
  }
  fake.requests.length = 0;
  expect((await open().reconstruct()).withdrawnEditions.has("ed")).toBe(true);
  expect(events).toContainEqual({ kind: "read", sequence: 3, size: expect.any(Number) });
  expect(fake.requests.some(r => r.key === entryKey(1))).toBe(true);
  expect(fake.requests.some(r => r.versionId)).toBe(true);
});

it("refuses a proposal after sequenced ABORT", async () => {
  const { ledger } = fixture();
  await ledger.abortGrant({ epoch: 1, op_id: "publish", ref_intent_id: "intent" });
  await expect(ledger.proposeGrant(pointer)).rejects.toBeInstanceOf(PreconditionFailedError);
});

it.each(["sync", "async"])("reports an oversized cache and ignores a broken %s alert", async mode => {
  const { logA, witnessB, cipher, fake } = fixture();
  const size = 16 * 1024 * 1024 + 1;
  const events: CacheEvent[] = [];
  const encrypt = cipher.encrypt.bind(cipher);
  cipher.encrypt = (text, context) => context.op_type === "CACHE" ? "x".repeat(size) : encrypt(text, context);
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, onCacheEvent(event) {
    events.push(event);
    if (mode === "async") return Promise.reject(new Error("alert"));
    throw new Error();
  } });
  expect((await ledger.writeBaselineCheckpoint(1, "base")).seq).toBe(2);
  await new Promise(resolve => setImmediate(resolve));
  expect(events).toEqual([{ kind: "oversize", size, sequence: 2 }]);
  expect(fake.requests.some(r => r.key.startsWith("checkpoints/"))).toBe(false);
});

it("refuses an unmatched ABORT without preventing an intent ABORT", async () => {
  const { ledger, fake } = fixture();
  await ledger.writeAtomicDecision({ op_id: "a", decision: "ABORT", ref_intent_id: "intent" });
  await expect(ledger.writeAtomicDecision({ op_id: "b", decision: "ABORT", ref_seq: 1 }))
    .rejects.toBeInstanceOf(PreconditionFailedError);
  expect((await ledger.reconcilePendingDecisions(1)).drivenAborts).toEqual(["a"]);
  expect(fake.r2.has(decisionKey("b"))).toBe(false);
});

it("refuses a changed orphan even if only the raw mutex hash changes", async () => {
  const { logA, witnessB, cipher, fake } = fixture();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  await ledger.proposeGrant(pointer);
  await ledger.writeAtomicDecision({ op_id: "publish", decision: "COMMIT", ref_seq: 1 });
  const get = ledger.getDecision.bind(ledger);
  ledger.getDecision = async id => {
    fake.r2.get(decisionKey(id))!.body += " ";
    return get(id);
  };
  expect(await ledger.reconcilePendingDecisions(1)).toEqual({ drivenCommits: [], drivenAborts: [] });
  expect(fake.r2.has(entryKey(2))).toBe(false);
});

it("does not mask a witness failure behind cache fallback", async () => {
  const { ledger, logA, witnessB, cipher } = fixture();
  await ledger.writeBaselineCheckpoint(1, "base");
  vi.spyOn(witnessB, "getHistory").mockRejectedValueOnce(new StorageAuthError());
  await expect(new TwoPhaseLedger(logA, witnessB, { cipher }).reconstruct()).rejects.toBeInstanceOf(StorageAuthError);
});

it("refuses previously observed truncation if B later becomes unavailable", async () => {
  const { ledger, open, fake, remove } = fixture();
  await ledger.proposeGrant(pointer);
  remove(entryKey(1));
  const other = open();
  await expect(other.reconstruct()).rejects.toThrow(/truncated/);
  fake.unavailable = true;
  await expect(other.recordRestriction(withdraw)).rejects.toThrow(/truncated/);
});

it("rejects a stale epoch before creating the decision", async () => {
  const { ledger, fake } = fixture();
  await ledger.proposeGrant(pointer);
  await ledger.recordRestriction({ op_id: "bump", op_type: "EPOCH_INCREMENT", epoch: 2, payload: { new_epoch: 2 } });
  await expect(ledger.commitGrant(commit)).rejects.toThrow(/epoch/);
  expect(fake.r2.has(decisionKey("publish"))).toBe(false);
});

it("verifies a non-tail proposal is still present before deciding", async () => {
  const { ledger, remove, fake } = fixture();
  await ledger.proposeGrant(pointer);
  await ledger.recordRestriction(withdraw);
  remove(entryKey(1));
  await expect(ledger.commitGrant(commit)).rejects.toBeInstanceOf(RecoveryFailClosedError);
  expect(fake.r2.has(decisionKey("publish"))).toBe(false);
});

it("reports a missing cache even when it disappeared before inventory", async () => {
  const { ledger, fake, open, events } = fixture();
  await ledger.writeBaselineCheckpoint(1, "base");
  for (const key of fake.r2.keys()) if (key.startsWith("checkpoints/")) fake.r2.delete(key);
  expect((await open().reconstruct()).witnessedSeq).toBe(2);
  expect(events).toEqual([{ kind: "read", sequence: 2, size: 0 }]);
});

it("defers witness confirmation after an unavailable preflight even if B recovers immediately", async () => {
  const { logA, witnessB, cipher, fake } = fixture();
  vi.spyOn(witnessB, "getHistory").mockRejectedValueOnce(new StorageUnavailableError());
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  expect((await ledger.recordRestriction(withdraw)).witnessed).toBe(false);
  expect(fake.versions).toHaveLength(0);
  expect((await ledger.recordRestriction(withdraw)).witnessed).toBe(true);
  expect(fake.versions).toHaveLength(1);
});

it("enforces epoch increments at append, replay and subsequent COMMIT", async () => {
  const { ledger, fake, logA, open } = fixture();
  await ledger.proposeGrant(pointer);
  const bump = { op_id: "bump", op_type: "EPOCH_INCREMENT" as const, epoch: 1, payload: { new_epoch: 5 } };
  await expect(ledger.recordRestriction(bump)).rejects.toBeInstanceOf(RecoveryFailClosedError);
  expect(fake.r2.has(entryKey(2))).toBe(false);
  await ledger.recordRestriction({ ...bump, epoch: 5 });
  await expect(ledger.commitGrant(commit)).rejects.toBeInstanceOf(PreconditionFailedError);
  const fields = { ...bump, kind: "RESTRICT" as const, seq: 2, ts: runtime.now().toISOString(),
    prev_hash: JSON.parse((await logA.get(entryKey(1)))!.body).entry_hash };
  const bad = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
  fake.r2.set(entryKey(2), { body: canonicalJson(bad), etag: '"legacy"' });
  fake.versions[0]!.body = canonicalJson(toWitness(bad));
  await expect(open().reconstruct()).rejects.toThrow(/epoch increment/i);
});

it("remembers partial batch progress before witness loss", async () => {
  const { fake, logA, witnessB, cipher, remove } = fixture();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  fake.unavailable = true;
  await ledger.recordRestriction(withdraw);
  await ledger.recordRestriction({ ...withdraw, op_id: "second" });
  fake.unavailable = false;
  const put = witnessB.commitHead.bind(witnessB);
  witnessB.commitHead = async (...args) => {
    if (args[0].seq === 2) fake.failWrites = true;
    return put(...args);
  };
  await expect(ledger.reconcilePendingDecisions(1)).rejects.toBeInstanceOf(StorageUnavailableError);
  expect(await witnessB.getHead()).toMatchObject({ seq: 1 });
  remove(entryKey(2));
  remove(entryKey(1));
  fake.unavailable = true;
  await expect(ledger.recordRestriction({ ...withdraw, op_id: "third" })).rejects.toThrow(/truncated/);
});

it.each(["log/", "payloads/", "decisions/", "versions"])("discards wrong cached bytes in %s once", async prefix => {
  const { fake, ledger, open, cipher, events } = fixture();
  await ledger.proposeGrant(pointer);
  await ledger.commitGrant(commit);
  await ledger.writeBaselineCheckpoint(1, "base");
  const key = [...fake.r2.keys()].find(k => k.startsWith("checkpoints/"))!;
  const context = { epoch: 4, op_type: "CACHE", op_id: key.slice(-69, -5) };
  const object = fake.r2.get(key)!;
  const bundle = JSON.parse(cipher.decrypt(object.body, context));
  if (prefix === "versions") bundle.versions[0][1] = "bad";
  else bundle.objects.find(([k]: [string]) => k.startsWith(prefix))[1].body = "bad";
  object.body = cipher.encrypt(JSON.stringify(bundle), context);
  expect((await open().reconstruct()).editions.has("ed")).toBe(true);
  expect(events).toEqual([{ kind: "read", sequence: 4, size: Buffer.byteLength(object.body) }]);
});

it("requires exactly one ABORT reference", async () => {
  const { ledger, logA } = fixture();
  await logA.putIfAbsent(decisionKey("op"), JSON.stringify({ op_id: "op", decision: "ABORT", ref_seq: 1,
    ref_intent_id: "i", decided_at: runtime.now().toISOString() }));
  expect(await ledger.getDecision("op")).toBeNull();
});

it("rejects duplicate restrictions from an earlier epoch", async () => {
  const { ledger } = fixture();
  await ledger.recordRestriction({ ...withdraw, epoch: 2 });
  await expect(ledger.recordRestriction(withdraw)).rejects.toBeInstanceOf(PreconditionFailedError);
});

it("rejects a COMMIT retry after the mutex was reformatted", async () => {
  const { ledger, fake } = fixture();
  await ledger.proposeGrant(pointer);
  await ledger.commitGrant(commit);
  fake.r2.get(decisionKey("publish"))!.body += " ";
  await expect(ledger.commitGrant(commit)).rejects.toBeInstanceOf(PreconditionFailedError);
});

it.each(["proposal", "decision"])("checks missing predecessor %s before witness catch-up", async kind => {
  const { ledger, fake, remove } = fixture();
  if (kind === "proposal") {
    fake.failWrites = true;
    await expect(ledger.proposeGrant(pointer)).rejects.toBeInstanceOf(StorageUnavailableError);
    remove(JSON.parse(fake.r2.get(entryKey(1))!.body).payload_blob_key);
  } else {
    await ledger.proposeGrant(pointer);
    fake.failWrites = true;
    await ledger.commitGrant(commit);
    remove(decisionKey(commit.op_id));
  }
  fake.failWrites = false;
  fake.requests.length = 0;
  if (kind === "decision") expect((await ledger.recordRestriction(withdraw)).witnessed).toBe(false);
  else await expect(ledger.recordRestriction(withdraw)).rejects.toBeInstanceOf(RecoveryFailClosedError);
  expect(fake.requests.some(r => r.witness && r.method === "PUT")).toBe(false);
});

it("rejects a COMMIT referencing a matching digest for an ABORT", async () => {
  const { ledger, logA, witnessB } = fixture();
  const { entry } = await ledger.proposeGrant(pointer);
  const { hash } = await ledger.writeAtomicDecision({ op_id: "publish", decision: "ABORT", ref_seq: 1 });
  const fields = { ...commit, seq: 2, prev_hash: entry.entry_hash, kind: "COMMIT" as const,
    decision_hash: hash, ts: runtime.now().toISOString() };
  const next = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
  await logA.putIfAbsent(entryKey(2), canonicalJson(next));
  await witnessB.commitHead(toWitness(next));
  await expect(ledger.reconstruct()).rejects.toThrow(/mutex mismatch/);
});

it("verifies the digest of a syntactically valid replacement payload", async () => {
  const { logA, witnessB } = fixture();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher() });
  const { entry } = await ledger.proposeGrant(pointer);
  const key = entry.payload_blob_key!;
  await logA.putIfMatch(key, "{}", (await logA.get(key))!.etag);
  await expect(ledger.reconstruct()).rejects.toThrow(/Corrupt payload blob digest/);
});

it("resumes a sequenced COMMIT after an epoch advance", async () => {
  const { ledger } = fixture();
  await ledger.proposeGrant(pointer);
  await ledger.commitGrant(commit);
  await ledger.recordRestriction({ op_id: "inc", epoch: 2, op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2 } });
  expect((await ledger.commitGrant(commit)).entry.seq).toBe(2);
});

it("resumes an intent ABORT after a delayed PROPOSE", async () => {
  const { ledger } = fixture();
  const intent = { op_id: "publish", ref_intent_id: "i" };
  await ledger.writeAtomicDecision({ ...intent, decision: "ABORT" });
  await ledger.proposeGrant(pointer);
  expect((await ledger.abortGrant({ ...intent, epoch: 1 })).entry).toMatchObject({ kind: "ABORT", seq: 2 });
});

it.each([{ epoch: 2 }, { updated_at: "2000-01-01T00:00:00.000Z" }])("compares witnessed metadata (%#)", async change => {
  const { ledger, open, fake } = fixture();
  await ledger.recordRestriction(withdraw);
  const version = fake.versions[0]!;
  version.body = canonicalJson({ ...JSON.parse(version.body), ...change });
  await expect(open().reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it("verifies the entry digest on unwitnessed restrictions", async () => {
  const { ledger, open, fake } = fixture();
  fake.failWrites = true;
  await ledger.recordRestriction(withdraw);
  const object = fake.r2.get(entryKey(1))!;
  object.body = canonicalJson({ ...JSON.parse(object.body), payload: { edition_id: "different" } });
  await expect(open().reconstruct()).rejects.toThrow(/Corrupt entry_hash/);
});

it("refuses to replace the vanished unwitnessed warm tail", async () => {
  const { ledger, fake, remove } = fixture();
  fake.failWrites = true;
  await ledger.recordRestriction(withdraw);
  remove(entryKey(1));
  fake.failWrites = false;
  await expect(ledger.recordRestriction({ ...withdraw, op_id: "new" })).rejects.toThrow(/Log A tail truncated/);
});

it("rejects epoch regression even in a witnessed chain", async () => {
  const { ledger, logA, witnessB } = fixture();
  const { entry } = await ledger.recordRestriction({ ...withdraw, epoch: 2 });
  const fields = { ...withdraw, op_id: "second", seq: 2, prev_hash: entry.entry_hash,
    kind: "RESTRICT" as const, ts: runtime.now().toISOString() };
  const next = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
  await logA.putIfAbsent(entryKey(2), canonicalJson(next));
  await witnessB.commitHead(toWitness(next));
  await expect(ledger.reconstruct()).rejects.toThrow(/Epoch regression/);
});

it("checks the remembered hash during a witness outage", async () => {
  const { ledger, fake, logA } = fixture();
  const { entry } = await ledger.recordRestriction(withdraw);
  const { entry_hash, ...fields } = { ...entry, op_id: "replaced" };
  const body = canonicalJson({ ...fields, entry_hash: sha256Hex(canonicalJson(fields)) });
  await logA.putIfMatch(entryKey(1), body, fake.r2.get(entryKey(1))!.etag);
  fake.unavailable = true;
  await expect(ledger.recordRestriction({ ...withdraw, op_id: "new" })).rejects.toThrow(/mismatch/);
});

it.each([{ bundle_sha256: "nonhex" }, { extra: 1 }])("strictly validates snapshot editions (%#)", async change => {
  const { ledger } = fixture();
  await expect(ledger.proposeGrant({ ...baseline, payload: { ...snapshot, editions: [{ ...pointer.payload, ...change }] } }))
    .rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it("requires a baseline proposal for cache anchoring", async () => {
  const { ledger, open, cipher, logA, events } = fixture();
  await ledger.proposeGrant(pointer);
  const { entry } = await ledger.commitGrant(commit);
  const body = cipher.encrypt(JSON.stringify({ objects: [], versions: [] }),
    { op_id: entry.entry_hash, op_type: "CACHE", epoch: 2 });
  await logA.putIfAbsent("checkpoints/0000000000000002-" + entry.entry_hash + ".json", body);
  expect((await open().reconstruct()).editions.size).toBe(1);
  expect(events).toEqual([{ kind: "read", size: Buffer.byteLength(body), sequence: 2 }]);
});

it("propagates witness unavailability immediately despite a primed cache", async () => {
  const { ledger, logA, witnessB, cipher } = fixture();
  await ledger.writeBaselineCheckpoint(1, "base");
  vi.spyOn(witnessB, "getHistory").mockRejectedValueOnce(new StorageUnavailableError());
  await expect(new TwoPhaseLedger(logA, witnessB, { cipher }).reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
});

it("revalidates cached bodies against the current ETag", async () => {
  const { ledger, fake } = fixture();
  await ledger.recordRestriction(withdraw);
  await ledger.reconstruct();
  fake.r2.set(entryKey(1), { body: "invalid", etag: '"new"' });
  await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
});

async function cachedCheckpoint() {
  const f = fixture();
  await f.ledger.proposeGrant(pointer);
  await f.ledger.commitGrant(commit);
  await f.ledger.writeBaselineCheckpoint(1, "base");
  const key = [...f.fake.r2.keys()].find(k => k.startsWith("checkpoints/"))!;
  const context = { epoch: 4, op_type: "CACHE", op_id: key.slice(-69, -5) };
  const object = f.fake.r2.get(key)!;
  const bundle: { versions: [string, string][]; objects: [string, { body: string; etag: string }][] } =
    JSON.parse(f.cipher.decrypt(object.body, context));
  const save = () => { object.body = f.cipher.encrypt(JSON.stringify(bundle), context); };
  return { ...f, bundle, save };
}

function forgeCachedSuffix(bundle: Awaited<ReturnType<typeof cachedCheckpoint>>["bundle"], first: number) {
  // Rehash both cached histories while retaining the real ETags and B2 version IDs.
  // They agree with each other but fail the checkpoint anchor.
  let previous: string | undefined;
  for (let seq = first; seq <= 4; seq++) {
    const object = bundle.objects.find(([key]) => key === entryKey(seq))![1];
    const { entry_hash, ...fields } = JSON.parse(object.body);
    if (previous) fields.prev_hash = previous;
    else fields.ts = "2026-01-01T00:00:01.000Z";
    previous = sha256Hex(canonicalJson(fields));
    const entry = { ...fields, entry_hash: previous };
    object.body = canonicalJson(entry);
    const version = bundle.versions.find(([, body]) => JSON.parse(body).seq === seq)!;
    version[1] = canonicalJson(toWitness(entry));
  }
}

it.each(["head", "anchor"])("rejects a poisoned cache %s without disrupting an outage withdrawal", async fault => {
  const { bundle, save, open, fake, events } = await cachedCheckpoint();
  if (fault === "anchor") forgeCachedSuffix(bundle, 4);
  else {
    const version = bundle.versions.find(([, body]) => JSON.parse(body).seq === 4)!;
    version[1] = canonicalJson({ ...JSON.parse(version[1]), head_hash: "0".repeat(64) });
  }
  save();
  const warm = open();
  expect((await warm.reconstruct()).witnessedSeq).toBe(4);
  expect(events).toHaveLength(1);
  fake.unavailable = true;
  expect(await warm.recordRestriction(withdraw)).toMatchObject({ witnessed: false, entry: { seq: 5 } });
});

it("never remembers a mismatched witness outside the cache", async () => {
  const { fake, ledger, open } = fixture();
  await ledger.proposeGrant(pointer);
  const version = fake.versions[0]!;
  version.body = canonicalJson({ ...JSON.parse(version.body), head_hash: "0".repeat(64) });
  const cold = open();
  await expect(cold.reconstruct()).rejects.toThrow(/mismatch/);
  fake.unavailable = true;
  expect((await cold.recordRestriction(withdraw)).witnessed).toBe(false);
});

it("retires a verified cache anchor before a later authoritative fault", async () => {
  const { open, events, remove, fake } = await cachedCheckpoint();
  const warm = open();
  await warm.reconstruct();
  remove(entryKey(4));
  await expect(warm.reconstruct()).rejects.toThrow(/truncated/);
  expect(events).toHaveLength(0);
  fake.unavailable = true;
  await expect(warm.recordRestriction(withdraw)).rejects.toThrow(/truncated/);
});

it.each(["cache", "authority"])("handles malformed restriction schema in the %s after a checkpoint", async source => {
  const { bundle, save, open, fake, events, ledger } = await cachedCheckpoint();
  const { entry } = await ledger.recordRestriction(withdraw);
  const { entry_hash, ...fields } = entry;
  const invalid = { ...fields, payload: {} };
  const bad = { ...invalid, entry_hash: sha256Hex(canonicalJson(invalid)) };
  const version = fake.versions[0]!;
  const object = fake.r2.get(entryKey(5))!;
  if (source === "cache") {
    bundle.objects.push([entryKey(5), { ...object, body: canonicalJson(bad) }]);
    bundle.versions.push([JSON.stringify([version.key, version.id]), canonicalJson(toWitness(bad))]);
    save();
    expect((await open().reconstruct()).withdrawnEditions.has("ed")).toBe(true);
    expect(events).toHaveLength(1);
  } else {
    object.body = canonicalJson(bad);
    version.body = canonicalJson(toWitness(bad));
    await expect(open().reconcilePendingDecisions(1)).rejects.toBeInstanceOf(RecoveryFailClosedError);
  }
});

it.each([
  ...[null, 0, -5, 1.5, "", "2"].map(new_epoch => ["EPOCH_INCREMENT", { new_epoch }] as const),
  ["WITHDRAW_EDITION", {}], ["WITHDRAW_COPY", { copy_id: 1 }], ["DELETE_ORDER", { order_id: null }],
] as const)("rejects a malformed pre-checkpoint %s payload (%#)", async (op_type, payload) => {
  const { ledger, fake, open } = fixture();
  await ledger.recordRestriction({ ...withdraw, epoch: 2 });
  await ledger.writeBaselineCheckpoint(2, "base");
  // Recompute the complete chain and witness so the payload is the only error.
  let prev_hash = "0".repeat(64);
  for (let seq = 1; seq <= 3; seq++) {
    const object = fake.r2.get(entryKey(seq))!;
    const { entry_hash, ...fields } = JSON.parse(object.body);
    if (seq === 1) Object.assign(fields, { op_type, payload });
    fields.prev_hash = prev_hash;
    prev_hash = sha256Hex(canonicalJson(fields));
    const entry = { ...fields, entry_hash: prev_hash };
    object.body = canonicalJson(entry);
    object.etag = '"' + prev_hash + '"';
    fake.versions[3 - seq]!.body = canonicalJson(toWitness(entry));
  }
  for (const key of fake.r2.keys()) if (key.startsWith("checkpoints/")) fake.r2.delete(key);
  await expect(open().reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it("rejects an unsafe epoch increment before comparing it with the enclosing epoch", () => {
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  expect(() => checkEpoch({ op_type: "EPOCH_INCREMENT", epoch: unsafe, payload: { new_epoch: unsafe } }))
    .toThrow(RecoveryFailClosedError);
});

it.each([
  ["1A", "forged", false, false],
  ["1B", "corrupt", false, false],
  ["1C", "forged", false, true],
  ["1D", "corrupt", true, false],
] as const)("%s preserves withdrawals after an interrupted checkpoint read", async (_, fault, alreadyWarm, restored) => {
  const { bundle, save, open, fake, events } = await cachedCheckpoint();
  if (fault === "forged") forgeCachedSuffix(bundle, 4);
  else bundle.objects.find(([key]) => key === entryKey(4))![1].body = "bad";
  save();
  const ledger = open();
  if (alreadyWarm) {
    const first = await ledger.recordRestriction({ ...withdraw, op_id: "wd-5", payload: { edition_id: "other" } });
    expect(first.witnessed).toBe(true);
  }
  fake.requests.length = 0;
  fake.unavailable = true;
  await expect(ledger.reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
  expect(events).toEqual([]);
  const loaded = fake.requests.some(r => r.method === "GET" && r.key.startsWith("checkpoints/"));
  fake.unavailable = !restored;
  const result = await ledger.recordRestriction(withdraw);
  expect(result).toMatchObject({ witnessed: restored, entry: { seq: alreadyWarm ? 6 : 5 } });
  fake.unavailable = false;
  const cold = await open().reconstruct();
  expect(cold.withdrawnEditions.has("ed")).toBe(true);
  expect(cold.witnessedSeq).toBe(alreadyWarm || restored ? 5 : 4);
  expect(loaded).toBe(!alreadyWarm);
});

it.each([[2, 0], [1, 2]])("rejects new_epoch outside the range 1 through %i (received %i)", (epoch, new_epoch) => {
  expect(() => checkEpoch({ op_type: "EPOCH_INCREMENT", epoch, payload: { new_epoch } }))
    .toThrow(RecoveryFailClosedError);
});

it("drops the forged prefix even when the authoritative retry fails", async () => {
  const { bundle, save, logA, witnessB, cipher, open } = await cachedCheckpoint();
  forgeCachedSuffix(bundle, 2);
  save();
  const history = witnessB.getHistory.bind(witnessB);
  vi.spyOn(witnessB, "getHistory").mockImplementationOnce(history).mockRejectedValueOnce(new StorageUnavailableError());
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  await expect(ledger.reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
  expect((await ledger.proposeGrant({ ...pointer, op_id: "next" })).entry.seq).toBe(5);
  expect((await open().reconstruct()).witnessedSeq).toBe(5);
});

it("allows outage withdrawals after online recovery confirms a repaired truncation", async () => {
  const { ledger, fake, open, remove } = fixture();
  await ledger.proposeGrant(pointer);
  const warm = open();
  const entry = fake.r2.get(entryKey(1))!;
  remove(entryKey(1));
  await expect(warm.reconstruct()).rejects.toThrow(/truncated/);
  fake.r2.set(entryKey(1), entry);
  expect((await warm.reconstruct()).witnessedSeq).toBe(1);
  fake.unavailable = true;
  expect(await warm.recordRestriction(withdraw)).toMatchObject({ witnessed: false, entry: { seq: 2 } });
});

it("reports an interrupted version import once (C01)", async () => {
  const { logA, witnessB, cipher, events } = await cachedCheckpoint();
  vi.spyOn(witnessB, "primeVersions").mockImplementationOnce(() => { throw new Error(); });
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, onCacheEvent: e => events.push(e) });
  expect((await ledger.reconstruct()).witnessedSeq).toBe(4);
  expect(events).toMatchObject([{ kind: "read", sequence: 4 }]);
});

it("retries interrupted priming on the next read (C03)", async () => {
  const { open, fake, events } = await cachedCheckpoint();
  const ledger = open();
  fake.unavailable = true;
  await expect(ledger.reconstruct()).rejects.toThrow();
  fake.unavailable = false;
  fake.requests.length = 0;
  expect((await ledger.reconstruct()).logASeq).toBe(4);
  expect(fake.requests.some(r => r.key === entryKey(1))).toBe(false);
  expect(events).toEqual([]);
});

it("does not re-prime a rejected anchor if the retry fails (C04, C06)", async () => {
  const { logA, witnessB, cipher, events, fake, bundle, save } = await cachedCheckpoint();
  forgeCachedSuffix(bundle, 4);
  save();
  const history = witnessB.getHistory.bind(witnessB);
  vi.spyOn(witnessB, "getHistory").mockImplementationOnce(history).mockRejectedValueOnce(new StorageUnavailableError());
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, onCacheEvent: e => events.push(e) });
  await expect(ledger.reconstruct()).rejects.toThrow();
  fake.requests.length = 0;
  expect((await ledger.reconstruct()).logASeq).toBe(4);
  expect(fake.requests.some(r => r.key.startsWith("checkpoints/"))).toBe(false);
  expect(events).toHaveLength(1);
});

it.each(["A", "B"])("quietly rolls back an unexpected %s error without retry (C08)", async source => {
  const { logA, witnessB, cipher, events } = await cachedCheckpoint();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, onCacheEvent: e => events.push(e) });
  if (source === "A") vi.spyOn(logA, "listObjects").mockRejectedValueOnce(new Error());
  const history = vi.spyOn(witnessB, "getHistory");
  if (source === "B") history.mockRejectedValueOnce(new Error());
  await expect(ledger.reconstruct()).rejects.toThrow();
  expect(history).toHaveBeenCalledTimes(1);
  expect(events).toEqual([]);
});

it("drops a forged head on verification interruption after the anchor (C12)", async () => {
  const { ledger, logA, witnessB, cipher, fake, bundle, save } = await cachedCheckpoint();
  const { entry } = await ledger.recordRestriction(withdraw);
  const { entry_hash, ...fields } = { ...entry, op_id: "different" };
  const forged = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
  bundle.objects.push([entryKey(5), { ...fake.r2.get(entryKey(5))!, body: canonicalJson(forged) }]);
  const { key, id } = fake.versions[0]!;
  bundle.versions.push([JSON.stringify([key, id]), canonicalJson(toWitness(forged))]);
  save();
  const list = logA.listObjects.bind(logA);
  vi.spyOn(logA, "listObjects").mockImplementation((prefix, start) => {
    if (prefix === "decisions/") throw new StorageUnavailableError();
    return list(prefix, start);
  });
  const cold = new TwoPhaseLedger(logA, witnessB, { cipher });
  await expect(cold.reconstruct()).rejects.toThrow();
  fake.unavailable = true;
  expect((await cold.recordRestriction({ ...withdraw, op_id: "next" })).entry.seq).toBe(6);
});

it("isolates primed bytes from concurrent withdrawals while witness verification is held", async () => {
  const { logA, witnessB, cipher, fake, bundle, save, open } = await cachedCheckpoint();
  forgeCachedSuffix(bundle, 4);
  save();
  const held = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const history = witnessB.getHistory.bind(witnessB);
  vi.spyOn(witnessB, "getHistory").mockImplementationOnce(async signal => {
    held.resolve();
    await resume.promise;
    return history(signal);
  });
  const cold = new TwoPhaseLedger(logA, witnessB, { cipher });
  const recovery = cold.reconstruct();
  await held.promise;
  const withdrawal = cold.recordRestriction(withdraw);
  await new Promise(resolve => setTimeout(resolve, 25));
  const visible = fake.r2.has(entryKey(5));
  resume.resolve();
  await Promise.allSettled([recovery, withdrawal]);
  expect(visible).toBe(false);
  expect((await withdrawal).entry.seq).toBe(5);
  expect((await open().reconstruct()).withdrawnEditions.has("ed")).toBe(true);
});

it("does not read primed bytes for a single entry while witness verification is held", async () => {
  const { logA, witnessB, cipher, fake, bundle, save } = await cachedCheckpoint();
  const entry = JSON.parse(fake.r2.get(entryKey(4))!.body);
  forgeCachedSuffix(bundle, 4);
  save();
  const held = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const history = witnessB.getHistory.bind(witnessB);
  vi.spyOn(witnessB, "getHistory").mockImplementationOnce(async signal => {
    held.resolve();
    await resume.promise;
    return history(signal);
  });
  const cold = new TwoPhaseLedger(logA, witnessB, { cipher });
  const recovery = cold.reconstruct();
  await held.promise;
  const witnessed = cold.witnessEntry(entry);
  void witnessed.catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 25));
  resume.resolve();
  await Promise.allSettled([recovery, witnessed]);
  expect(await witnessed).toMatchObject({ seq: 4 });
});

it("rejects a witness batch callback for the wrong record", async () => {
  const { logA, witnessB, cipher, fake } = fixture();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  fake.unavailable = true;
  await ledger.recordRestriction(withdraw);
  await ledger.recordRestriction({ ...withdraw, op_id: "two" });
  fake.unavailable = false;
  vi.spyOn(witnessB, "commitBatch").mockImplementationOnce(async (records, _, observe) => {
    observe?.({ ...records[0]!, head_hash: sha256Hex("wrong") });
  });
  await expect(ledger.reconcilePendingDecisions(1)).rejects.toThrow(/mismatch/);
});

it("waits through a second priming cycle after a transient witness failure", async () => {
  const { logA, witnessB, cipher, fake, bundle, save, open } = await cachedCheckpoint();
  const realHash = JSON.parse(fake.r2.get(entryKey(4))!.body).entry_hash;
  forgeCachedSuffix(bundle, 4);
  save();

  const first = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const history = witnessB.getHistory.bind(witnessB);
  const reads = vi.spyOn(witnessB, "getHistory")
    .mockImplementationOnce(async () => {
      first.resolve();
      await fail.promise;
      throw new StorageUnavailableError();
    })
    .mockImplementationOnce(async signal => {
      second.resolve();
      await release.promise;
      return history(signal);
    });
  const cold = new TwoPhaseLedger(logA, witnessB, { cipher });
  const interrupted = expect(cold.reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
  await first.promise;
  const retry = cold.reconstruct();
  const withdrawal = cold.recordRestriction(withdraw);
  const queued = cold.reconstruct();
  await new Promise(resolve => setImmediate(resolve));
  fail.resolve();
  await interrupted;
  await second.promise;
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(reads).toHaveBeenCalledTimes(2);
  expect.soft(fake.r2.has(entryKey(5))).toBe(false);
  release.resolve();
  const [, result] = await Promise.all([retry, withdrawal, queued]);
  expect(result.entry).toMatchObject({ seq: 5, prev_hash: realHash });
  expect((await open().audit()).withdrawnEditions.has("ed")).toBe(true);
});
