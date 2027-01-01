import { AsyncLocalStorage } from "node:async_hooks";
import { ConditionalRequestConflictError, StorageResponseError, UnsupportedConditionalError } from "../../src/storage/index.js";
import { StorageAuthError, StorageUnavailableError, WitnessReadError } from "../../src/ledger/errors.js";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { createStoresFromEnv } from "../../src/config/index.js";
import { DecisionProof } from "../../src/ledger/decision.js";
import { Checkpoints, serialize } from "../../src/ledger/checkpoint.js";
import { LogReader, entryKey, toWitness } from "../../src/ledger/protocol.js";
import { TwoPhaseLedger, AesGcmPayloadCipher, PayloadDecryptionError, RecoveryFailClosedError, canonicalJson, decisionKey, sha256Hex,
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

function seeded(n: number, fixture = setup()) {
  const { fake } = fixture;
  fake.pageSize = 1000;
  // Extend a fully witnessed fixture when testing repeats from the start of history.
  const proof = new DecisionProof(fixture.checkpoints);
  const head = fake.versions[0];
  let prev_hash = head ? JSON.parse(head.body).head_hash : "0".repeat(64);
  for (let seq = fake.versions.length + 1; seq <= n; seq++) {
    // Include enough immutable historical mutexes to expose a full decision scan.
    const op_id = String(seq);
    const ts = runtime.now().toISOString();
    const common = { seq, prev_hash, op_id, ts, epoch: 1 };
    const body = seq % 5 === 0 ? proof.seal({ epoch: 1,
      record: { op_id, ref_intent_id: op_id, decision: "ABORT", decided_at: ts } }) : "";
    const fields = seq % 5 === 0
      ? { ...common, kind: "ABORT" as const, ref_intent_id: op_id, decision_hash: sha256Hex(body) }
      : { ...common, kind: "RESTRICT" as const, op_type: restrict.op_type, payload: { copy_id: op_id } };
    if (fields.kind === "ABORT") fake.r2.set("run/" + decisionKey(op_id), { body, etag: '"' + seq + '"' });
    const entry = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
    fake.r2.set("run/" + entryKey(seq), { body: canonicalJson(entry), etag: '"' + seq + '"' });
    fake.addVersion("run/witness/" + String(seq).padStart(20, "0") + ".json", canonicalJson(toWitness(entry)));
    prev_hash = entry.entry_hash;
  }
  return fixture;
}

it.each([2500, 10000, 50000])("bounds verified storage calls at %i entries", async n => {
  const { fake, ledger, open } = seeded(n);
  expect((await ledger.audit()).withdrawnCopies.size).toBe(n * 4 / 5);
  fake.requests.length = 0;
  await ledger.proposeGrant({ ...grant, payload: { copy_id: "1" } });
  await ledger.commitGrant({ op_id: "allow", epoch: 1, ref_seq: n + 1 });
  const warm = fake.requests.length;
  expect(warm).toBe(29);
  fake.requests.length = 0;
  await ledger.reconcilePendingDecisions(1);
  const beforeCheckpoint = fake.requests.length;
  expect(beforeCheckpoint).toBe(10);
  await ledger.writeBaselineCheckpoint(1, "baseline");
  const segments = ((await ledger.getProposalPayload("baseline"))!.chunks as string[]).length;
  await ledger.recordRestriction(restrict);
  fake.requests.length = 0;
  const cold = open().ledger;
  const state = await cold.reconstruct();
  const recovery = fake.requests.length;
  expect(state.logASeq).toBe(n + 5);
  expect(state.withdrawnCopies.size).toBe(n * 4 / 5);
  expect(state.withdrawnCopies.has("1")).toBe(false);
  expect(state.withdrawnCopies.has("c")).toBe(true);
  expect(recovery).toBe(18 + segments);
  expect(fake.requests.some(r => r.key === "run/" + entryKey(1))).toBe(false);
  fake.requests.length = 0;
  await cold.reconcilePendingDecisions(1);
  const idle = fake.requests.length;
  expect(idle).toBe(12 + segments);
  fake.requests.length = 0;
  await cold.proposeGrant({ ...grant, op_id: "after" });
  await cold.commitGrant({ op_id: "after", epoch: 1, ref_seq: n + 6 });
  const resumed = fake.requests.length;
  expect(resumed).toBe(29);
  const measure = async (work: () => Promise<unknown>) => {
    fake.requests.length = 0;
    await work();
    return fake.requests.length;
  };
  const same = await measure(async () => {
    const { entry } = await cold.proposeGrant({ ...grant, op_id: "same" });
    await cold.reconstruct();
    await cold.commitGrant({ op_id: "same", epoch: 1, ref_seq: entry.seq });
  });
  const publication = open();
  const propose = await measure(() => open().ledger.proposeGrant({ ...grant, op_id: "publish" }));
  const recover = await measure(() => publication.ledger.reconstruct());
  const commit = await measure(() => publication.ledger.commitGrant({ epoch: 1, op_id: "publish", ref_seq: n + 10 }));
  const aborter = open().ledger;
  const abortRef = await publication.ledger.proposeGrant({ ...grant, op_id: "cancel" });
  await aborter.reconstruct();
  const lookupLedger = open().ledger;
  await lookupLedger.reconstruct();
  const lookup = await measure(async () => {
    await lookupLedger.findProposalForOp("cancel");
    await lookupLedger.getProposalPayload("cancel");
    await lookupLedger.findSequencedDecisionForOp("cancel");
  });
  const abort = await measure(() => aborter.abortGrant({ epoch: 1, op_id: "cancel", ref_seq: abortRef.entry.seq }));
  const first = await measure(async () => {
    expect.soft((await open().ledger.recordRestriction({ ...restrict, op_id: "first" })).witnessed).toBe(true);
  });
  const concurrent = open();
  await concurrent.ledger.reconstruct();
  const held = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const list = concurrent.logA.listObjects.bind(concurrent.logA);
  vi.spyOn(concurrent.logA, "listObjects").mockImplementationOnce(async (...args) => {
    held.resolve();
    await resume.promise;
    return list(...args);
  });
  const audit = concurrent.ledger.audit();
  await held.promise;
  const during = await measure(async () => {
    expect.soft((await concurrent.ledger.recordRestriction({ ...restrict, op_id: "during" })).witnessed).toBe(true);
  }).finally(resume.resolve);
  await audit;
  fake.unavailable = true;
  const offline = await measure(() => concurrent.ledger.recordRestriction({ ...restrict, op_id: "offline" }));
  const counts = { same, propose, recover, commit, lookup, abort, first, during, offline };
  console.info({ n, segments, warm, beforeCheckpoint, recovery, idle, resumed, ...counts });
  expect(counts).toEqual({
    same: 42 + segments, propose: 42 + segments, recover: 34 + segments,
    commit: 16, lookup: 10, abort: 16, first: 49 + segments, during: 9, offline: 6,
  });
}, 360000);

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
  const { ledger, fake, open, events } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  const old = fake.r2.get("run/" + hint)!;
  await ledger.recordRestriction({ ...restrict, op_id: "new", payload: { copy_id: "d" } });
  await ledger.writeBaselineCheckpoint(1, "second");
  if (mode === "hint") fake.r2.get("run/" + hint)!.body = "malformed";
  if (mode === "missing") fake.r2.delete("run/" + hint);
  if (mode === "stale") fake.r2.set("run/" + hint, old);
  events.length = 0;
  expect((await open().ledger.reconstruct()).withdrawnCopies).toEqual(new Set(["c", "d"]));
  if (mode === "missing") expect(events).toEqual([{ kind: "read", sequence: 2, size: 0 }]);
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

/** Three committed checkpoints, and the requests for segments that `work` makes. */
async function threeCheckpoints() {
  const fixture = setup();
  const { ledger, fake } = fixture;
  fake.pageSize = 1000;
  const segments: string[][] = [];
  for (const id of ["one", "two", "three"]) {
    await ledger.recordRestriction({ ...restrict, op_id: id + "-copy", payload: { copy_id: id } });
    await ledger.writeBaselineCheckpoint(1, id);
    segments.push((await ledger.getProposalPayload(id))!.chunks as string[]);
  }
  const reads = async (work: () => Promise<unknown>) => {
    fake.requests.length = 0;
    await work();
    return fake.requests.filter(({ key }) => key.startsWith("run/checkpoint-segments/")).map(({ key }) => key.slice(24));
  };
  return { ...fixture, segments, reads };
}

it("downloads only the newest checkpoint to start or to issue the next one, and every one for an explicit audit", async () => {
  const { ledger, open, fake, segments, reads } = await threeCheckpoints();
  const copies = new Set(["one", "two", "three"]);
  const issued = await reads(() => ledger.writeBaselineCheckpoint(1, "four"));
  expect(issued.slice(0, -1)).toEqual(segments[2]);
  expect(segments.flat()).not.toContain(issued.at(-1)); // its own upload
  const all = [...segments, (await ledger.getProposalPayload("four"))!.chunks as string[]];
  expect((await reads(async () => expect((await open().ledger.audit()).withdrawnCopies).toEqual(copies))).sort()).toEqual(all.flat().sort());
  fake.r2.delete("run/" + hint);
  expect(await reads(async () => expect((await open().ledger.reconstruct()).withdrawnCopies).toEqual(copies))).toEqual(all[3]);
});

it("fails every full read for a superseded checkpoint that lost a segment or its manifest", async () => {
  for (const part of ["segment", "manifest"]) {
    for (const read of ["audit", "issue"]) {
      const { ledger, fake, segments } = await threeCheckpoints();
      fake.r2.delete(part === "segment" ? "run/checkpoint-segments/" + segments[0]![0]
        : [...fake.r2.keys()].find(k => k.includes("payloads/one-"))!);
      await expect(read === "audit" ? ledger.audit() : ledger.writeBaselineCheckpoint(1, "four"))
        .rejects.toThrow(part === "segment" ? "Invalid signed checkpoint" : "payload");
      expect(fake.r2.has("run/audit/fence.json")).toBe(true);
    }
  }
});

it("notices altered bytes in a superseded checkpoint in an explicit audit, and then only such an audit ends the fence", async () => {
  const { ledger, open, fake, segments } = await threeCheckpoints();
  const stored = fake.r2.get("run/checkpoint-segments/" + segments[0]![0])!;
  const { body } = stored;
  stored.body += "!";
  await ledger.writeBaselineCheckpoint(1, "four");
  await expect(ledger.audit()).rejects.toThrow("Invalid signed checkpoint");
  const fenced = () => fake.r2.has("run/audit/fence.json");
  expect(fenced()).toBe(true);
  // These replay the whole log too and would find nothing wrong.
  fake.r2.delete("run/" + hint);
  for (const instance of [ledger, open().ledger]) {
    await expect(instance.writeBaselineCheckpoint(1, "five")).rejects.toThrow("Full audit required");
    await expect(instance.proposeGrant(grant)).rejects.toThrow("Full audit required");
    await expect(instance.reconstruct()).rejects.toThrow("Full audit required");
  }
  expect(fenced()).toBe(true);
  stored.body = body;
  expect((await ledger.audit()).logASeq).toBe(11);
  expect(fenced()).toBe(false);
});

it("leaves a fence alone that another process raises while an instance starts or issues a checkpoint", async () => {
  for (const work of ["start", "issue"]) {
    const { open, fake } = await threeCheckpoints();
    fake.r2.delete("run/" + hint);
    const { ledger, logA } = open();
    const get = logA.get.bind(logA);
    vi.spyOn(logA, "get").mockImplementation(async key => {
      // Raised after the first look at the fence, before the log is replayed.
      if (key === hint || key.startsWith("audit/")) {
        const before = await get(key);
        fake.r2.set("run/audit/fence.json", { body: "regression/other", etag: '"other"' });
        return before;
      }
      return get(key);
    });
    await expect(work === "start" ? ledger.findGrant("x") : ledger.writeBaselineCheckpoint(1, "four")).rejects.toThrow("Full audit required");
    expect(fake.r2.get("run/audit/fence.json")?.body).toBe("regression/other");
  }
});

it.each(["deleted", "altered"])("does not witness the commit of a checkpoint whose segment was %s", async how => {
  for (const locator of ["kept", "lost"]) for (const commit of ["in Log A", "only decided"]) {
    const { ledger, open, fake } = await threeCheckpoints();
    vi.spyOn(ledger, "commitGrant").mockRejectedValueOnce(new Error("interrupt"));
    await expect(ledger.writeBaselineCheckpoint(1, "four")).rejects.toThrow("interrupt");
    const [chunk] = (await ledger.getProposalPayload("four"))!.chunks as string[];
    const height = fake.versions.length;
    const other = open();
    vi.spyOn(other.witnessB, "commitHead").mockRejectedValue(new StorageUnavailableError());
    expect((await other.ledger.commitGrant({ epoch: 1, op_id: "four", ref_seq: height })).witnessed).toBe(false);
    if (commit === "only decided") fake.r2.delete("run/" + entryKey(height + 1));
    const name = "run/checkpoint-segments/" + chunk;
    const whole = fake.r2.get(name)!;
    if (how === "deleted") fake.r2.delete(name); else fake.r2.set(name, { ...whole, body: whole.body + "!" });
    if (locator === "lost") fake.r2.delete("run/" + hint);
    await expect(open().ledger.reconcilePendingDecisions(1)).rejects.toThrow("Invalid signed checkpoint");
    expect(fake.versions).toHaveLength(height);
    // Once it is whole again, an audit ends the fence and the commit goes through.
    fake.r2.set(name, whole);
    await open().ledger.audit();
    expect((await open().ledger.reconcilePendingDecisions(1)).drivenCommits).toEqual(["four"]);
  }
});

it("looks for a segment that the listing left out before it calls it lost", async () => {
  const { open, fake, segments } = await threeCheckpoints();
  const { ledger, logA } = open();
  const list = logA.listObjects!.bind(logA);
  vi.spyOn(logA, "listObjects").mockImplementation(async (prefix, after) =>
    prefix === "checkpoint-segments/" ? [] : list(prefix, after));
  expect((await ledger.audit()).logASeq).toBe(9);
  fake.r2.delete("run/checkpoint-segments/" + segments[1]![0]);
  await expect(ledger.audit()).rejects.toThrow("Invalid signed checkpoint");
});

it("does not take a checkpoint for damage that another process issued between its looks at B and at Log A", async () => {
  for (const work of ["audit", "issue", "start"]) {
    const { ledger: other, open, fake } = await threeCheckpoints();
    if (work === "start") fake.r2.delete("run/" + hint);
    const { ledger, logA } = open();
    const list = logA.listObjects!.bind(logA);
    let rounds = 0;
    vi.spyOn(logA, "listObjects").mockImplementation(async (prefix, after) => {
      // B was read just before. It happens again during the second look.
      if (prefix === "log/seq-" && rounds < 2) {
        const id = `between-${++rounds}`;
        await other.recordRestriction({ ...restrict, op_id: id + "-copy", payload: { copy_id: id } });
        await other.writeBaselineCheckpoint(1, id);
        if (work === "start") fake.r2.delete("run/" + hint);
      }
      return list(prefix, after);
    });
    if (work === "audit") expect((await ledger.audit()).withdrawnCopies.size).toBe(5);
    else if (work === "issue") await ledger.writeBaselineCheckpoint(1, "four");
    else expect((await ledger.reconstruct()).withdrawnCopies.size).toBe(5);
    expect([rounds, fake.r2.has("run/audit/fence.json")]).toEqual([2, false]);
  }
});

it("remembers what a checkpoint covered if both stores lose it before the second look", async () => {
  for (const lost of ["B", "both", "both, and others came"]) {
    const { open, fake } = await threeCheckpoints();
    const { ledger, witnessB } = open();
    const other = open().ledger;
    fake.versions.splice(0, 3);
    const newest = fake.versions.length;
    const history = witnessB.getHistory.bind(witnessB);
    let looks = 0;
    vi.spyOn(witnessB, "getHistory").mockImplementation(async (...args) => {
      if (++looks === 2 && lost !== "B") {
        for (let seq = newest + 1; fake.r2.delete("run/" + entryKey(seq)); seq++);
        for (let i = 0; i < 5 && lost !== "both"; i++) {
          await other.recordRestriction({ ...restrict, op_id: `other-${i}`, payload: { copy_id: `other-${i}` } });
        }
      }
      return history(...args);
    });
    await expect(ledger.audit(), lost).rejects.toThrow("Invalid signed checkpoint");
    expect([looks, fake.r2.has("run/audit/fence.json")], lost).toEqual([2, true]);
  }
});

/** An old locator makes a cold reader start at the first checkpoint, so its window meets the third one while B lacks what that covers. */
async function windowMeetsUncovered() {
  const made = await threeCheckpoints();
  const { fake } = made;
  const entry = (seq: number) => JSON.parse(fake.r2.get("run/" + entryKey(seq))!.body);
  fake.r2.set("run/" + hint, { body: canonicalJson({ proposal: 2, commit: 3, hash: entry(3).entry_hash }), etag: '"old"' });
  const kept = fake.versions.splice(0, 3);
  const loseInLogA = () => { for (let seq = fake.versions.length + 1; fake.r2.delete("run/" + entryKey(seq)); seq++); };
  return { ...made, kept, loseInLogA };
}

/** A ledger on a shorter history, and `meet`: another read of this process sees the longer one, is interrupted, and then it is gone. */
async function anotherReadMeetsUncovered() {
  const made = await windowMeetsUncovered();
  const { ledger, logA, witnessB } = made.open();
  const { r2, versions } = made.fake;
  const later = [...r2].filter(([key]) => key.startsWith("run/log/") && key > "run/" + entryKey(versions.length));
  const old = r2.get("run/" + hint)!;
  made.loseInLogA();
  const meet = async () => {
    const own = [...r2].filter(([key]) => later.some(([name]) => name === key));
    const locator = r2.get("run/" + hint);
    for (const [key, obj] of later) r2.set(key, obj);
    r2.set("run/" + hint, old);
    const down = vi.spyOn(witnessB, "getHistory").mockRejectedValueOnce(new StorageUnavailableError());
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
    down.mockRestore();
    for (const [key] of later) r2.delete(key);
    for (const [key, obj] of own) r2.set(key, obj);
    if (!locator) r2.delete("run/" + hint);
  };
  return { ...made, ledger, logA, witnessB, meet };
}

it("lets no work that had begun go on once another read met such a checkpoint", async () => {
  for (const work of ["propose", "window", "reconcile", "lookup", "audit"] as const) {
    const { ledger, logA, fake, meet } = await anotherReadMeetsUncovered();
    await (work === "reconcile" ? ledger.audit() : ledger.reconstruct());
    if (work === "reconcile") fake.r2.delete("run/" + hint); // so it starts at what the audit read
    let met = 0;
    const once = async (now: boolean) => { if (now && !met++) await meet(); };
    const put = logA.putIfAbsent.bind(logA), get = logA.get.bind(logA), list = logA.list.bind(logA), listObjects = logA.listObjects!.bind(logA);
    vi.spyOn(logA, "putIfAbsent").mockImplementation(async (key, body) => {
      await once(work === "propose" && key.startsWith("payloads/"));
      return put(key, body);
    });
    vi.spyOn(logA, "list").mockImplementation(async prefix => { await once((work === "window" || work === "reconcile") && prefix === "pending/"); return list(prefix); });
    vi.spyOn(logA, "get").mockImplementation(async key => { await once(work === "lookup" && key === entryKey(2)); return get(key); });
    vi.spyOn(logA, "listObjects").mockImplementation(async (prefix, after) => {
      await once(work === "audit" && prefix === "decisions/");
      return listObjects(prefix, after);
    });
    const before = [fake.versions.length, [...fake.r2.keys()].filter(key => key.startsWith("run/log/")).length];
    await expect({
      propose: () => ledger.proposeGrant({ ...grant, op_id: "after" }),
      window: () => ledger.reconstruct(),
      reconcile: () => ledger.reconcilePendingDecisions(1),
      lookup: () => ledger.findProposalForOp("one"),
      audit: () => ledger.audit(),
    }[work](), work).rejects.toThrow("Invalid signed checkpoint");
    expect([met > 0, fake.r2.has("run/audit/fence.json")], work).toEqual([true, true]);
    expect([fake.versions.length, [...fake.r2.keys()].filter(key => key.startsWith("run/log/")).length], work).toEqual(before);
  }
});

it("witnesses no grant while such a checkpoint is open, and lets a withdrawal wait for nothing", async () => {
  for (const work of ["entry", "withdrawal"]) {
    const { ledger, witnessB, fake, meet } = await anotherReadMeetsUncovered();
    const batch = vi.spyOn(witnessB, "commitBatch").mockRejectedValue(new StorageUnavailableError());
    const head = vi.spyOn(witnessB, "commitHead").mockRejectedValue(new StorageUnavailableError());
    await expect(ledger.proposeGrant({ ...grant, op_id: "after" })).rejects.toBeInstanceOf(StorageUnavailableError);
    batch.mockRestore();
    head.mockRestore();
    const entry = (await ledger.findProposalForOp("after"))!;
    await meet();
    const versions = fake.versions.length;
    if (work === "entry") await expect(ledger.witnessEntry(entry)).rejects.toThrow("Invalid signed checkpoint");
    else {
      const full = vi.spyOn(witnessB, "getHistory");
      expect(await ledger.recordRestriction({ ...restrict, op_id: "waits" })).toMatchObject({ witnessed: false, entry: { seq: entry.seq + 1 } });
      expect(full).not.toHaveBeenCalled();
    }
    expect([fake.versions.length, fake.r2.has("run/audit/fence.json")], work).toEqual([versions, work === "entry"]);
  }
});

it("lets a withdrawal go on if such a checkpoint is met while it looks for a fence", async () => {
  const { ledger, logA, witnessB, fake, meet } = await anotherReadMeetsUncovered();
  const batch = vi.spyOn(witnessB, "commitBatch").mockRejectedValue(new StorageUnavailableError());
  const head = vi.spyOn(witnessB, "commitHead").mockRejectedValue(new StorageUnavailableError());
  await expect(ledger.proposeGrant({ ...grant, op_id: "after" })).rejects.toBeInstanceOf(StorageUnavailableError);
  batch.mockRestore();
  head.mockRestore();
  const waiting = entryKey((await ledger.findProposalForOp("after"))!.seq + 1);
  const get = logA.get.bind(logA);
  let met = 0;
  vi.spyOn(logA, "get").mockImplementation(async key => {
    // The withdrawal is in Log A, and next comes the guard of the grant before it.
    if (key === "audit/fence.json" && fake.r2.has("run/" + waiting) && !met++) await meet();
    return get(key);
  });
  const versions = fake.versions.length;
  expect(await ledger.recordRestriction({ ...restrict, op_id: "waits" })).toMatchObject({ witnessed: false });
  expect([met > 0, fake.versions.length, fake.r2.has("run/audit/fence.json")]).toEqual([true, versions, false]);
});

it("witnesses withdrawals together while such a checkpoint is open", async () => {
  const { ledger, witnessB, fake, meet } = await anotherReadMeetsUncovered();
  const head = vi.spyOn(witnessB, "commitHead").mockRejectedValue(new StorageUnavailableError());
  expect(await ledger.recordRestriction({ ...restrict, op_id: "first" })).toMatchObject({ witnessed: false });
  head.mockRestore();
  await meet();
  const versions = fake.versions.length;
  expect(await ledger.recordRestriction({ ...restrict, op_id: "second", payload: { copy_id: "second" } })).toMatchObject({ witnessed: true });
  expect([fake.versions.length, fake.r2.has("run/audit/fence.json")]).toEqual([versions + 2, false]);
});

it("does not forget a checkpoint that was met again while a full read found the first one covered", async () => {
  const { open, fake, kept } = await windowMeetsUncovered();
  const { ledger, witnessB } = open();
  const history = witnessB.getHistory.bind(witnessB);
  const interrupted = () => vi.spyOn(witnessB, "getHistory").mockRejectedValueOnce(new StorageUnavailableError());
  interrupted();
  await expect(ledger.reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
  let looks = 0;
  vi.spyOn(witnessB, "getHistory").mockImplementation(async (...args) => {
    if (++looks > 1) return history(...args);
    fake.versions.unshift(...kept);
    const whole = await history(...args);
    fake.versions.splice(0, kept.length);
    interrupted();
    await expect(ledger.proposeGrant({ ...grant, op_id: "after" })).rejects.toBeInstanceOf(StorageUnavailableError);
    return whole;
  });
  await expect(ledger.audit()).rejects.toThrow();
  expect(fake.r2.has("run/audit/fence.json")).toBe(true);
});

it("remembers what a checkpoint covered if only the window saw it", async () => {
  for (const work of ["read", "propose"]) {
    const { open, fake, loseInLogA } = await windowMeetsUncovered();
    const { ledger, witnessB } = open();
    const history = witnessB.getHistory.bind(witnessB);
    vi.spyOn(witnessB, "getHistory").mockImplementationOnce(async (...args) => { loseInLogA(); return history(...args); });
    await expect(work === "read" ? ledger.reconstruct() : ledger.proposeGrant({ ...grant, op_id: "after" }), work).rejects.toThrow("Invalid signed checkpoint");
    expect(fake.r2.has("run/audit/fence.json"), work).toBe(true);
  }
});

it("still remembers it after the full read was interrupted or a withdrawal went on", async () => {
  for (const between of ["interrupted", "withdrawal"]) for (const then of ["read", "propose"]) {
    const { open, fake, loseInLogA } = await windowMeetsUncovered();
    const { ledger, witnessB } = open();
    if (between === "interrupted") {
      vi.spyOn(witnessB, "getHistory").mockRejectedValueOnce(new StorageUnavailableError());
      await expect(ledger.reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
      loseInLogA();
    } else {
      // Or it would bring the covered withdrawal back to B, and with that nothing the checkpoint covered is missing.
      vi.spyOn(witnessB, "commitHead").mockRejectedValueOnce(new StorageUnavailableError());
      const wentOn = await ledger.recordRestriction({ ...restrict, op_id: "went-on", payload: { copy_id: "went-on" } });
      expect([wentOn.witnessed, fake.versions.length]).toEqual([false, 6]);
      loseInLogA();
    }
    expect(fake.r2.has("run/audit/fence.json"), between).toBe(false);
    await expect(then === "read" ? ledger.reconstruct() : ledger.proposeGrant({ ...grant, op_id: "after" }), between + then)
      .rejects.toThrow("Invalid signed checkpoint");
    expect(fake.r2.has("run/audit/fence.json"), between).toBe(true);
    // An audit by the process that knows of it does not end the fence either.
    await expect(ledger.audit(), between).rejects.toThrow();
    expect(fake.r2.has("run/audit/fence.json"), between).toBe(true);
  }
});

it("goes on once both stores have what the checkpoint covered", async () => {
  const { open, fake, kept } = await windowMeetsUncovered();
  const { ledger, witnessB } = open();
  const history = witnessB.getHistory.bind(witnessB);
  const full = vi.spyOn(witnessB, "getHistory").mockImplementationOnce(async (...args) => { fake.versions.unshift(...kept); return history(...args); });
  expect((await ledger.reconstruct()).logASeq).toBe(9);
  expect([full.mock.calls.length, fake.r2.has("run/audit/fence.json")]).toEqual([1, false]);
  // The next one starts at a checkpoint again.
  await ledger.reconstruct();
  expect(full).toHaveBeenCalledTimes(1);
});

it("gives up without a fence if every look meets a newer checkpoint", async () => {
  const { ledger: other, open, fake } = await threeCheckpoints();
  const { ledger, logA } = open();
  const list = logA.listObjects!.bind(logA);
  let looks = 0;
  vi.spyOn(logA, "listObjects").mockImplementation(async (prefix, after) => {
    if (prefix === "log/seq-") {
      const id = `between-${++looks}`;
      await other.recordRestriction({ ...restrict, op_id: id + "-copy", payload: { copy_id: id } });
      await other.writeBaselineCheckpoint(1, id);
    }
    return list(prefix, after);
  });
  await expect(ledger.audit()).rejects.toBeInstanceOf(WitnessReadError);
  expect([looks, fake.r2.has("run/audit/fence.json")]).toEqual([5, false]);
});

it("raises the fence if B really lacks what a checkpoint covers", async () => {
  const { open, fake } = await threeCheckpoints();
  fake.versions.splice(0, 3); // the newest: the third checkpoint and the last record it covers
  await expect(open().ledger.audit()).rejects.toThrow("Invalid signed checkpoint");
  expect(fake.r2.has("run/audit/fence.json")).toBe(true);
});

it("requires the checkpoints after an old locator to be complete", async () => {
  const { open, fake, segments, reads } = await threeCheckpoints();
  const entry = (seq: number) => JSON.parse(fake.r2.get("run/" + entryKey(seq))!.body);
  fake.r2.set("run/" + hint, { body: canonicalJson({ proposal: 2, commit: 3, hash: entry(3).entry_hash }), etag: '"old"' });
  expect((await reads(() => open().ledger.reconstruct())).sort()).toEqual([segments[0]![0], segments[2]![0]].sort());
  fake.r2.delete("run/checkpoint-segments/" + segments[1]![0]);
  await expect(open().ledger.reconstruct()).rejects.toThrow("Invalid signed checkpoint");
});

it("lists segments only if there is another checkpoint to look for", async () => {
  const { open, reads, ledger } = await threeCheckpoints();
  const cold = open();
  const list = vi.spyOn(cold.logA, "listObjects");
  await cold.ledger.reconstruct();
  expect(list.mock.calls.map(([prefix]) => prefix)).not.toContain("checkpoint-segments/");
  // An undecided one is looked for and not downloaded.
  vi.spyOn(ledger, "commitGrant").mockRejectedValueOnce(new Error("interrupt"));
  await expect(ledger.writeBaselineCheckpoint(1, "undecided")).rejects.toThrow("interrupt");
  const chunks = (await ledger.getProposalPayload("undecided"))!.chunks as string[];
  const recovery = await reads(() => open().ledger.reconstruct());
  expect(recovery.some(key => chunks.includes(key))).toBe(false);
  expect(recovery).toHaveLength(1);
  // A withdrawal does not look for it, and an audit that downloads it does not list it.
  for (const work of ["withdraw", "audit"]) {
    const one = open();
    const listed = vi.spyOn(one.logA, "listObjects");
    if (work === "audit") await one.ledger.audit();
    else await one.ledger.recordRestriction({ ...restrict, op_id: "while-undecided", payload: { copy_id: "late" } });
    expect(listed.mock.calls.map(([prefix]) => prefix), work).not.toContain("checkpoint-segments/");
  }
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

it("forbids unsigned checkpoints and requires a signing key at issuance", async () => {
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
    expect(fake.requests.length).toBe(29);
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


it("retains an intent ABORT sharing a historical restriction ID", async () => {
  const { ledger, open } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  await ledger.writeAtomicDecision({ op_id: restrict.op_id, decision: "ABORT", ref_intent_id: "i" });
  const cold = open().ledger;
  expect((await cold.reconstruct()).orphanedDecisions).toEqual((await ledger.audit()).orphanedDecisions);
  expect((await cold.reconcilePendingDecisions(1)).drivenAborts).toEqual(["block"]);
});

it.each(["PROPOSE", "ABORT"])("rejects a duplicate historical %s", async kind => {
  const { ledger, open, fake } = setup();
  const prop = await ledger.proposeGrant(grant);
  const abort = await ledger.abortGrant(kind === "PROPOSE" ? { epoch: 1, op_id: "allow", ref_seq: 1 } :
    { epoch: 1, op_id: "old", ref_intent_id: "i" });
  await ledger.writeBaselineCheckpoint(1, "base");
  const { entry_hash, ...old } = kind === "PROPOSE" ? prop.entry : abort.entry;
  const fields = { ...old, seq: 5, prev_hash: JSON.parse(fake.versions[0]!.body).head_hash };
  const entry = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
  await open().logA.putIfAbsent(entryKey(5), canonicalJson(entry));
  await open().witnessB.commitHead(toWitness(entry));
  await expect(open().ledger.reconstruct()).rejects.toThrow(/Duplicate/);
});

it("never witnesses a lost unwitnessed predecessor", async () => {
  const { ledger, fake } = setup();
  fake.unavailable = true;
  await ledger.recordRestriction(restrict);
  await ledger.recordRestriction({ ...restrict, op_id: "two" });
  fake.r2.delete("run/" + entryKey(1));
  fake.unavailable = false;
  await expect(ledger.proposeGrant(grant)).rejects.toThrow(/gap/);
  expect(fake.versions).toHaveLength(0);
});

it("does not learn a head before verifying Log A", async () => {
  const { ledger, fake, witnessB } = setup();
  const one = await ledger.recordRestriction(restrict);
  await witnessB.commitHead({ ...toWitness(one.entry), seq: 2 });
  await expect(ledger.audit()).rejects.toThrow(/truncated/);
  fake.versions.shift();
  expect((await ledger.audit()).witnessedSeq).toBe(1);
});

it("shares an audit fence across existing and new instances but allows withdrawals", async () => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.recordRestriction({ ...restrict, op_id: "two" });
  await ledger.writeBaselineCheckpoint(1, "base");
  const sibling = open().ledger;
  await sibling.reconstruct();
  fake.addVersion(fake.versions.at(-1)!.key, "fork");
  await expect(ledger.audit()).rejects.toThrow(/fork/);
  await expect.soft(open().ledger.reconstruct()).rejects.toThrow();
  await expect.soft(sibling.proposeGrant(grant)).rejects.toThrow();
  fake.unavailable = true;
  expect((await ledger.recordRestriction({ ...restrict, op_id: "safe" })).witnessed).toBe(false);
  fake.unavailable = false;
  const cold = open();
  const range = vi.spyOn(cold.witnessB, "getHistoryFrom");
  const history = vi.spyOn(cold.witnessB, "getHistory");
  const online = await cold.ledger.recordRestriction({ ...restrict, op_id: "fenced-online" });
  expect(online.witnessed).toBe(false);
  expect(online.entry.seq).toBe(6);
  expect(range).not.toHaveBeenCalled();
  expect(history).not.toHaveBeenCalled();
  fake.versions.shift();
  await ledger.audit();
  expect((await sibling.reconstruct()).logASeq).toBe(6);
});

it("checks the fence before ABORT, direct decision, grant and witness writes (M16)", async () => {
  const { ledger, fake } = setup();
  await ledger.proposeGrant(grant);
  await ledger.writeBaselineCheckpoint(1, "base");
  fake.unavailable = true;
  const tail = await ledger.recordRestriction(restrict);
  fake.unavailable = false;
  fake.r2.get([...fake.r2.keys()].find(k => k.includes("checkpoint-segments/"))!)!.body += "!";
  await expect(ledger.audit()).rejects.toThrow(/checkpoint/);
  await expect.soft(ledger.abortGrant({ epoch: 1, op_id: "allow", ref_seq: 1 })).rejects.toThrow();
  expect.soft(await ledger.getDecision("allow")).toBeNull();
  await expect.soft(ledger.writeAtomicDecision({ op_id: "other", decision: "ABORT", ref_intent_id: "i" })).rejects.toThrow();
  await expect.soft(ledger.witnessEntry(tail.entry)).rejects.toThrow();
  await expect.soft(ledger.proposeGrant({ ...grant, op_id: "next" })).rejects.toThrow();
  expect(fake.versions).toHaveLength(3);
});

it.each([new StorageAuthError(), new StorageUnavailableError(), new StorageResponseError(), new Error()])(
  "does not fence on an interrupted audit %#", async error => {
    const { ledger, logA } = setup();
    vi.spyOn(logA, "listObjects").mockRejectedValueOnce(error);
    await expect(ledger.audit()).rejects.toThrow();
    expect((await ledger.recordRestriction(restrict)).witnessed).toBe(true);
    expect((await ledger.proposeGrant(grant)).entry.seq).toBe(2);
  });

it("resumes the same checkpoint manifest after an interruption", async () => {
  const { ledger, open } = setup();
  await ledger.recordRestriction(restrict);
  vi.spyOn(ledger, "commitGrant").mockRejectedValueOnce(new Error("interrupt"));
  await expect(ledger.writeBaselineCheckpoint(1, "base")).rejects.toThrow("interrupt");
  expect((await open().ledger.writeBaselineCheckpoint(1, "base")).seq).toBe(3);
});

it("bounds cold recovery with five abandoned checkpoint proposals", async () => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  const commit = vi.spyOn(ledger, "commitGrant");
  // Simulate five pre-upgrade crashes without retiring earlier proposals.
  const retire = vi.spyOn(ledger, "abortGrant").mockResolvedValue(undefined!);
  for (let i = 0; i < 5; i++) {
    commit.mockRejectedValueOnce(new Error("interrupt"));
    await expect(ledger.writeBaselineCheckpoint(1, "old" + i)).rejects.toThrow("interrupt");
  }
  retire.mockRestore();
  expect((await ledger.audit()).logASeq).toBe(6);
  await ledger.writeBaselineCheckpoint(1, "base");
  expect((await ledger.audit()).logASeq).toBe(13);
  const segments = ((await ledger.getProposalPayload("base"))!.chunks as string[]).length;
  fake.requests.length = 0;
  expect((await open().ledger.reconstruct()).withdrawnCopies.has("c")).toBe(true);
  expect(fake.requests.length).toBe(19 + segments); // This fixture uses two-key pages.
});

it("excludes an inclusive version marker and its continuations", async () => {
  const { ledger, fake, open } = setup();
  await ledger.recordRestriction(restrict);
  fake.addVersion(fake.versions[0]!.key, fake.versions[0]!.body);
  await ledger.recordRestriction({ ...restrict, op_id: "two" });
  fake.pageSize = 1;
  const fetch = fake.fetch;
  fake.fetch = req => {
    const url = new URL(req.url);
    if (url.searchParams.has("key-marker") && !url.searchParams.has("version-id-marker")) {
      url.searchParams.delete("key-marker");
      return fetch(new Request(url, req));
    }
    return fetch(req);
  };
  expect((await open().witnessB.getHistoryFrom(2)).map(h => h.seq)).toEqual([2]);
});

it("enables signed checkpoints via configuration", async () => {
  const { env, fake } = fakeStores();
  const pair = generateKeyPairSync("ed25519");
  const config = { ...env, WAL_CHECKPOINT_LEDGER_ID: "test",
    WAL_CHECKPOINT_PUBLIC_KEY_PEM: pair.publicKey.export({ type: "spki", format: "pem" }).toString() };
  const { logA, witnessB, cipher, checkpoints } = createStoresFromEnv({ ...config,
    WAL_CHECKPOINT_PRIVATE_KEY_PEM: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString() }, { ...runtime, fetch: fake.fetch });
  expect(checkpoints?.privateKey?.asymmetricKeyType).toBe("ed25519");
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  const reader = createStoresFromEnv(config, { ...runtime, fetch: fake.fetch });
  expect(reader.checkpoints?.publicKey.asymmetricKeyType).toBe("ed25519");
  expect((await new TwoPhaseLedger(reader.logA, reader.witnessB, reader).reconstruct()).logASeq).toBe(3);
  expect(() => createStoresFromEnv({ ...config, WAL_CHECKPOINT_PUBLIC_KEY_PEM: "invalid" })).toThrow("WAL_CHECKPOINT_PUBLIC_KEY_PEM");
  expect(() => createStoresFromEnv({ ...config, WAL_CHECKPOINT_LEDGER_ID: undefined })).toThrow("WAL_CHECKPOINT_LEDGER_ID");
});

async function signedFixture() {
  const f = setup();
  const { ledger, logA, cipher, checkpoints } = f;
  const cp = new Checkpoints(logA, cipher, checkpoints);
  const { entry } = await ledger.recordRestriction(restrict);
  const snapshot = serialize(await ledger.audit());
  const payload = await cp.prepare(snapshot, [entry], "base", 1);
  const proposal = { ...entry, seq: 2, op_id: "base" };
  const resign = (changes: Partial<typeof payload>) => {
    const { signature, ...fields } = { ...payload, ...changes };
    return { ...fields, signature: sign(null, Buffer.from(canonicalJson(fields)), checkpoints.privateKey!).toString("base64") };
  };
  return { ...f, cp, entry, proposal, snapshot, payload, resign };
}

it.each(["op_id", "epoch", "proposal", "height"])("rejects a bad %s binding before fetching segments (M02–05)", async mode => {
  const { cp, fake, proposal, payload } = await signedFixture();
  if (mode === "op_id") proposal.op_id = "another";
  if (mode === "epoch") proposal.epoch++;
  if (mode === "proposal") proposal.seq = 1;
  fake.requests.length = 0;
  await expect(cp.load(payload, proposal, mode === "height" ? 0 : 1)).rejects.toThrow();
  expect(fake.requests).toHaveLength(0);
});

it.each(["size", "digest", "height"])("rejects segment %s independently of encryption (M07–09)", async mode => {
  const { cp, fake, proposal, payload, resign } = await signedFixture();
  const key = "run/checkpoint-segments/" + payload.chunks[0];
  const obj = fake.r2.get(key)!;
  let manifest = payload;
  if (mode === "size") {
    const body = obj.body + " ".repeat(4 * 1024 * 1024);
    const hash = sha256Hex(body);
    fake.r2.set("run/checkpoint-segments/" + hash, { body, etag: obj.etag });
    manifest = resign({ chunks: [hash] });
  } else if (mode === "digest") obj.body += " ";
  else manifest = resign({ checkpoint_seq: 2 });
  await expect(cp.load(manifest, { ...proposal, seq: 3 }, 2)).rejects.toThrow();
});

it("checks key type, range support, deadline and maximum encrypted write size", async () => {
  const { cp, entry, snapshot, cipher, logA, witnessB, checkpoints } = await signedFixture();
  expect(() => new Checkpoints(logA, cipher, { ...checkpoints, publicKey: checkpoints.privateKey! })).toThrow();
  expect(() => new TwoPhaseLedger(logA, witnessB, { cipher, restrictionPreflightMs: 1001 })).toThrow();
  expect(() => new TwoPhaseLedger(logA, { getHead: witnessB.getHead.bind(witnessB), commitHead: witnessB.commitHead.bind(witnessB) }, { cipher, checkpoints })).toThrow();
  vi.spyOn(cipher, "encrypt").mockReturnValueOnce("x".repeat(4 * 1024 * 1024 + 1));
  await expect(cp.prepare(snapshot, [entry], "other", 1)).rejects.toThrow();
});

it("retains withdrawal positions for delayed edition and copy grants (M10, M11)", async () => {
  const { ledger, open } = setup();
  const edition = { edition_id: "ed" };
  await ledger.proposeGrant({ epoch: 1, op_id: "pointer", op_type: "EDITION_POINTER_SET", payload: {
    ...edition, bundle_sha256: sha256Hex("bundle"), publication_rev: 1, release_epoch: 1, min_shell_version: "1" } });
  await ledger.recordRestriction({ epoch: 1, op_id: "hide", op_type: "WITHDRAW_EDITION", payload: edition });
  await ledger.proposeGrant({ epoch: 1, op_id: "show", op_type: "REINSTATE_EDITION", payload: edition });
  await ledger.commitGrant({ epoch: 1, op_id: "show", ref_seq: 3 });
  await ledger.recordRestriction(restrict);
  await ledger.proposeGrant(grant);
  await ledger.writeBaselineCheckpoint(1, "base");
  const cold = open().ledger;
  await cold.commitGrant({ epoch: 1, op_id: "pointer", ref_seq: 1 });
  await cold.commitGrant({ epoch: 1, op_id: "allow", ref_seq: 6 });
  const state = await cold.reconstruct();
  expect(state.editions.has("ed")).toBe(false);
  expect(state.withdrawnCopies.has("c")).toBe(false);
  expect(state).toEqual(await cold.audit());
});

it("refuses older commits and mismatched historical references (M13, M18)", async () => {
  const { ledger, cp, entry, open } = await signedFixture();
  await ledger.writeBaselineCheckpoint(1, "base");
  await cp.publish(1, entry);
  expect((await cp.latest())?.commit).toBe(3);
  await expect(open().ledger.commitGrant({ op_id: "other", epoch: 1, ref_seq: 1 })).rejects.toThrow(/mismatch/);
});

it("never moves the warm overlap backward after an operation retry (M19)", async () => {
  const { ledger, logA } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  await ledger.reconstruct();
  const two = { ...restrict, op_id: "two" };
  await ledger.recordRestriction(two);
  await ledger.recordRestriction({ ...restrict, op_id: "three" });
  await ledger.recordRestriction(two);
  const list = vi.spyOn(logA, "listObjects");
  await ledger.proposeGrant(grant);
  expect(list).toHaveBeenCalledWith("log/seq-", entryKey(4));
});

it("spends only one B2 retry budget across three immediate R2 collisions (M20)", async () => {
  const { fake, open } = setup();
  const fetch = fake.fetch;
  let conflicts = 0;
  fake.fetch = req => req.method === "PUT" && conflicts++ < 3
    ? Promise.resolve(new Response(null, { status: 412 })) : fetch(req);
  fake.unavailable = true;
  expect((await open().ledger.recordRestriction(restrict)).witnessed).toBe(false);
  expect(conflicts).toBe(4);
  expect(fake.requests.filter(r => r.witness)).toHaveLength(3);
});

it.each(["boundary", "coverage", "hash"])("rejects bad hint %s before trusting a checkpoint (M21–23)", async mode => {
  const { ledger, open, fake, events } = setup();
  await ledger.recordRestriction(restrict);
  const { entry } = await ledger.recordRestriction({ ...restrict, op_id: "two" });
  await ledger.writeBaselineCheckpoint(1, "base");
  const cold = open();
  const range = vi.spyOn(cold.witnessB, "getHistoryFrom");
  if (mode === "boundary") replaceRecord(fake, entry, { op_id: "changed" });
  if (mode === "coverage") fake.versions.shift();
  if (mode === "hash") {
    const obj = fake.r2.get("run/" + hint)!;
    obj.body = canonicalJson({ ...JSON.parse(obj.body), hash: sha256Hex("changed") });
  }
  fake.requests.length = 0;
  if (mode === "boundary") {
    await expect(cold.ledger.reconstruct()).rejects.toThrow();
    expect(range).not.toHaveBeenCalled();
  } else {
    await cold.ledger.reconstruct();
    expect(fake.requests.some(r => r.key === "run/" + entryKey(1))).toBe(true);
  }
  expect(events[0]?.kind).toBe("read");
});

it("ignores stale decided markers but probes carried proposals even without markers (M26, M27)", async () => {
  const { ledger, fake, open } = setup();
  await ledger.abortGrant({ epoch: 1, op_id: "old", ref_intent_id: "i" });
  await ledger.proposeGrant(grant);
  await ledger.writeBaselineCheckpoint(1, "base");
  await ledger.writeAtomicDecision({ op_id: "allow", decision: "COMMIT", ref_seq: 2 });
  fake.r2.set("run/pending/old.json", fake.r2.get("run/pending/allow.json")!);
  fake.r2.delete("run/pending/allow.json");
  const state = await open().ledger.reconstruct();
  expect([...state.orphanedDecisions.keys()]).toEqual(["allow"]);
  expect(state.pendingLogACommits.has("allow")).toBe(true);
});

it("checks a valid signature against the audited Log A head (M28)", async () => {
  const { ledger, resign } = await signedFixture();
  const prepare = vi.spyOn(Checkpoints.prototype, "prepare").mockResolvedValueOnce(resign({ head: sha256Hex("other") }));
  try { await ledger.writeBaselineCheckpoint(1, "base"); }
  finally { prepare.mockRestore(); }
  await expect(ledger.audit()).rejects.toThrow(/Signed baseline hash mismatch/);
});

async function delayedBaseline() {
  const fixture = setup();
  const { ledger, open, fake } = fixture;
  const held = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = Checkpoints.prototype.prepare;
  const prepare = vi.spyOn(Checkpoints.prototype, "prepare").mockImplementationOnce(async function (this: Checkpoints, ...args) {
    held.resolve();
    await resume.promise;
    return original.apply(this, args);
  });
  const slow = ledger.writeBaselineCheckpoint(1, "slow");
  await held.promise;
  const fast = open().ledger;
  await fast.recordRestriction(restrict);
  await fast.recordRestriction({ ...restrict, op_id: "two" });
  await fast.writeBaselineCheckpoint(1, "cp1");
  const old = fake.r2.get("run/" + hint)!;
  resume.resolve();
  try { await slow; } finally { prepare.mockRestore(); }
  fake.r2.set("run/" + hint, old);
  return fixture;
}

it("falls back when a delayed genesis snapshot commits past a newer boundary (M29)", async () => {
  const { open, events } = await delayedBaseline();
  expect((await open().ledger.reconstruct()).withdrawnCopies.has("c")).toBe(true);
  expect(events.at(-1)?.kind).toBe("read");
});

function replaceRecord(fake: ReturnType<typeof setup>["fake"], entry: Parameters<typeof toWitness>[0], change: object) {
  const { entry_hash, ...old } = entry;
  const fields = { ...old, ...change };
  const updated = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
  fake.r2.set("run/" + entryKey(entry.seq), { body: canonicalJson(updated), etag: '"new"' });
  const index = fake.versions.findIndex(v => JSON.parse(v.body).seq === entry.seq);
  const [version] = fake.versions.splice(index, 1);
  fake.addVersion(version!.key, canonicalJson(toWitness(updated)));
}

it("rejects a replacement at the same verified height (M30)", async () => {
  const { ledger, fake, open } = setup();
  const { entry } = await ledger.recordRestriction(restrict);
  const warm = open().ledger;
  await warm.audit();
  replaceRecord(fake, entry, { op_id: "changed" });
  await expect(warm.audit()).rejects.toThrow(/regressed/);
});

it("rejects a mismatched overlap before listing Log A and an empty verified range (M31, M34)", async () => {
  const { logA, witnessB, entry } = await signedFixture();
  await expect(witnessB.getHistoryFrom(2)).rejects.toThrow(/anchor missing/);
  const list = vi.spyOn(logA, "listObjects");
  await expect(new LogReader(logA, witnessB).suffix({ ...entry, entry_hash: sha256Hex("other") })).rejects.toThrow(/mismatch/);
  expect(list).not.toHaveBeenCalled();
});

it("rejects epoch regression inside a correctly hashed suffix (M32)", async () => {
  const { ledger, fake, open } = setup();
  const { entry } = await ledger.recordRestriction({ ...restrict, epoch: 2 });
  const second = await ledger.recordRestriction({ ...restrict, op_id: "two", epoch: 2 });
  replaceRecord(fake, second.entry, { epoch: 1 });
  const { logA, witnessB } = open();
  await expect(new LogReader(logA, witnessB).suffix(entry)).rejects.toThrow(/suffix/);
});

it("a successful audit cannot retire a concurrent failure", async () => {
  const { ledger, fake, logA, open } = setup();
  await ledger.recordRestriction(restrict);
  const breakHistory = () => fake.addVersion(fake.versions.at(-1)!.key, "fork");
  breakHistory();
  await expect(ledger.audit()).rejects.toThrow(/fork/);
  fake.versions.shift();
  const remove = logA.deleteIfMatch.bind(logA);
  vi.spyOn(logA, "deleteIfMatch").mockImplementationOnce(async (key, etag) => {
    breakHistory();
    await expect(open().ledger.audit()).rejects.toThrow(/fork/);
    fake.versions.shift();
    return remove(key, etag);
  });
  await expect(ledger.audit()).rejects.toThrow();
  await expect(open().ledger.proposeGrant(grant)).rejects.toThrow(/Full audit required/);
});

it("checks for a new failure between pending registration and the decision PUT", async () => {
  const { ledger, fake, logA, open } = setup();
  await ledger.proposeGrant(grant);
  const put = logA.putIfAbsent.bind(logA);
  vi.spyOn(logA, "putIfAbsent").mockImplementationOnce(async (key, body) => {
    const registered = await put(key, body);
    fake.addVersion(fake.versions[0]!.key, "fork");
    await expect(open().ledger.audit()).rejects.toThrow(/fork/);
    return registered;
  });
  await expect(ledger.abortGrant({ epoch: 1, op_id: "allow", ref_seq: 1 })).rejects.toThrow(/fork/);
  expect(await ledger.getDecision("allow")).toBeNull();
});

it("rechecks the fence before each B2 write in a signed batch", async () => {
  const { ledger, fake, witnessB, open } = setup();
  fake.unavailable = true;
  await ledger.recordRestriction(restrict);
  await ledger.recordRestriction({ ...restrict, op_id: "two" });
  fake.unavailable = false;
  const commit = witnessB.commitHead.bind(witnessB);
  vi.spyOn(witnessB, "commitHead").mockImplementationOnce(async (...args) => {
    const head = await commit(...args);
    fake.addVersion(fake.versions[0]!.key, "fork");
    await expect(open().ledger.audit()).rejects.toThrow(/fork/);
    return head;
  });
  await expect(ledger.reconcilePendingDecisions(1)).rejects.toThrow(/fork/);
  expect(witnessB.commitHead).toHaveBeenCalledTimes(1);
});

it.each(["outage", "conflict"])("keeps local refusal and retries fence persistence after %s", async mode => {
  const { ledger, fake, logA } = setup();
  await ledger.recordRestriction(restrict);
  await ledger.recordRestriction({ ...restrict, op_id: "two" });
  await ledger.writeBaselineCheckpoint(1, "base");
  await ledger.reconstruct();
  fake.addVersion(fake.versions.at(-1)!.key, "fork");
  const put = logA.putIfAbsent.bind(logA);
  let attempts = 0;
  vi.spyOn(logA, "putIfAbsent").mockImplementation(async (key, body) => {
    if (key === "audit/fence.json") {
      attempts++;
      if (mode === "outage") throw new StorageUnavailableError();
      if (attempts === 1) throw new ConditionalRequestConflictError();
    }
    return put(key, body);
  });
  if (mode === "conflict") {
    await expect(ledger.audit()).rejects.toThrow(/fork/);
    expect(attempts).toBe(2);
    expect(fake.r2.has("run/audit/fence.json")).toBe(true);
  } else {
    await expect(ledger.audit()).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(attempts).toBe(1);
  }
  await expect(ledger.proposeGrant(grant)).rejects.toThrow(/fork/);
  expect(attempts).toBe(2);
  expect(fake.r2.has("run/audit/fence.json")).toBe(mode === "conflict");
  expect((await ledger.recordRestriction({ ...restrict, op_id: "safe" })).witnessed).toBe(false);
});

async function checkpointFixture() {
  const fixture = setup();
  await fixture.ledger.recordRestriction(restrict);
  await fixture.ledger.writeBaselineCheckpoint(1, "cp1");
  return fixture;
}

function changeHint(fake: ReturnType<typeof setup>["fake"], fields: object) {
  const obj = fake.r2.get("run/" + hint)!;
  obj.body = canonicalJson({ ...JSON.parse(obj.body), ...fields });
}

const operations = {
  restrict: (ledger: TwoPhaseLedger) => ledger.recordRestriction({ ...restrict, op_id: "withdraw" }).then(r => r.entry.kind),
  propose: (ledger: TwoPhaseLedger) => ledger.proposeGrant({ ...grant, op_id: "new" }).then(r => r.entry.kind),
  commit: (ledger: TwoPhaseLedger, ref_seq: number) => ledger.commitGrant({ epoch: 1, op_id: "allow", ref_seq }).then(r => r.entry.kind),
  abort: (ledger: TwoPhaseLedger, ref_seq: number) => ledger.abortGrant({ epoch: 1, op_id: "allow", ref_seq }).then(r => r.entry.kind),
  proposal: (ledger: TwoPhaseLedger) => ledger.findProposalForOp("allow").then(r => r?.kind),
  decision: (ledger: TwoPhaseLedger) => ledger.findSequencedDecisionForOp("cp1").then(r => r?.kind),
};
const expected = { restrict: "RESTRICT", propose: "PROPOSE", commit: "COMMIT", abort: "ABORT", proposal: "PROPOSE", decision: "COMMIT" };

for (const fault of ["missing locator", "wrong hash", "absent sequences", "older baseline", "damaged segment"]) {
  it.each(Object.keys(operations) as (keyof typeof operations)[])(
    "uses verified recovery for %s with " + fault, async operation => {
      const { ledger, fake, open, events } = fault === "older baseline" ? await delayedBaseline() : await checkpointFixture();
      const { entry } = await ledger.proposeGrant(grant);
      if (fault === "missing locator") fake.r2.delete("run/" + hint);
      if (fault === "wrong hash") changeHint(fake, { hash: sha256Hex("wrong") });
      if (fault === "absent sequences") changeHint(fake, { proposal: 999, commit: 1000 });
      if (fault === "damaged segment") fake.r2.get([...fake.r2.keys()].find(k => k.includes("checkpoint-segments/"))!)!.body += "!";
      events.length = 0;
      const result = operations[operation](open().ledger, entry.seq);
      if (fault === "damaged segment" && operation !== "restrict") {
        await expect(result).rejects.toThrow(/checkpoint/);
        expect(fake.r2.has("run/audit/fence.json")).toBe(true);
      } else {
        await expect(result).resolves.toBe(expected[operation]);
        expect(fake.r2.has("run/audit/fence.json")).toBe(false);
      }
      if (fault === "damaged segment") {
        expect(events).toContainEqual({ kind: "window-integrity", sequence: 2, size: 0 });
      } else expect(events).toContainEqual(expect.objectContaining({ kind: "read" }));
    });
}

it("sequences an orphaned COMMIT despite a bad locator", async () => {
  const { ledger, fake, open, events } = await checkpointFixture();
  const { entry } = await ledger.proposeGrant({ ...grant, op_id: "g1" });
  await ledger.writeAtomicDecision({ op_id: "g1", decision: "COMMIT", ref_seq: entry.seq });
  changeHint(fake, { proposal: 999, commit: 1000 });
  expect((await open().ledger.reconcilePendingDecisions(1)).drivenCommits).toEqual(["g1"]);
  expect((await open().ledger.findSequencedDecisionForOp("g1"))?.kind).toBe("COMMIT");
  expect(events.some(e => e.kind === "read")).toBe(true);
});

it.each(["missing segment", "damaged segment", "checkpoint payload", "suffix decision", "suffix payload", "pending marker", "403"])(
  "records a cold withdrawal in Log A despite %s", async fault => {
    const { ledger, fake, open, events } = await checkpointFixture();
    const { entry } = await ledger.proposeGrant(grant);
    await ledger.commitGrant({ epoch: 1, op_id: grant.op_id, ref_seq: entry.seq });
    const segment = [...fake.r2.keys()].find(k => k.includes("checkpoint-segments/"))!;
    if (fault === "missing segment") fake.r2.delete(segment);
    if (fault === "damaged segment") fake.r2.get(segment)!.body += "!";
    if (fault === "checkpoint payload") fake.r2.delete([...fake.r2.keys()].find(k => k.includes("payloads/cp1-"))!);
    if (fault === "suffix decision") fake.r2.delete("run/" + decisionKey(grant.op_id));
    if (fault === "suffix payload") fake.r2.delete("run/" + entry.payload_blob_key);
    if (fault === "pending marker") fake.r2.set("run/pending/bad", { body: "", etag: '"bad"' });
    if (fault === "403") {
      const fetch = fake.fetch;
      fake.fetch = req => new URL(req.url).pathname.endsWith(segment)
        ? Promise.resolve(new Response(null, { status: 403 })) : fetch(req);
    }
    events.length = 0;
    const result = await open().ledger.recordRestriction({ ...restrict, op_id: "new" });
    expect(result.witnessed).toBe(true);
    expect(JSON.parse(fake.r2.get("run/" + entryKey(6))!.body)).toMatchObject({ kind: "RESTRICT", op_id: "new" });
    if (fault === "pending marker") expect(events).toEqual([]);
    else if (fault === "403") expect(events).toEqual([{ kind: "read", sequence: 0, size: 0 }]);
    else expect(events).toEqual([{ kind: "window-integrity", sequence: 2, size: 0 }]);
  });

it.each([StorageAuthError, StorageResponseError, UnsupportedConditionalError, StorageUnavailableError])(
  "does not retry terminal storage errors via full replay %#", async Failure => {
    const { open, events } = await checkpointFixture();
    for (const operation of ["grant", "reconcile"]) {
      const { logA, ledger, witnessB } = open();
      const get = logA.get.bind(logA);
      const history = vi.spyOn(witnessB, "getHistory");
      vi.spyOn(logA, "get").mockImplementation(key => key.startsWith("checkpoint-segments/")
        ? Promise.reject(new Failure()) : get(key));
      await expect(operation === "grant" ? ledger.proposeGrant(grant) : ledger.reconcilePendingDecisions(1))
        .rejects.toBeInstanceOf(Failure);
      expect(history).not.toHaveBeenCalled();
    }
    expect(events).toEqual([]);
  });

it("checks the recorded hash of a warm pre-boundary point lookup", async () => {
  const { ledger, fake, open } = setup();
  const { entry } = await ledger.proposeGrant(grant);
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "cp1");
  const warm = open().ledger;
  await warm.reconstruct();
  // The replacement decodes on its own, but differs from the signed index.
  const { entry_hash, ...fields } = { ...entry, ts: new Date(0).toISOString() };
  fake.r2.set("run/" + entryKey(entry.seq), {
    body: canonicalJson({ ...fields, entry_hash: sha256Hex(canonicalJson(fields)) }), etag: '"changed"',
  });
  await expect(warm.findProposalForOp(grant.op_id)).rejects.toThrow(/Checkpoint operation mismatch/);
  await expect(warm.commitGrant({ op_id: grant.op_id, epoch: 1, ref_seq: entry.seq })).rejects.toThrow(/Checkpoint operation mismatch/);
  expect(await warm.getDecision(grant.op_id)).toBeNull();
});

it.each([
  [10000, 60, 60], [10000, 100, 10], [10000, 100, 100], [50000, 60, 60], [10000, 200, 10],
])("witnesses a first withdrawal at %i entries with %i ms R2 and %i ms B2", async (n, r2, b2) => {
  const { ledger, fake, open } = seeded(n);
  // Each enabled async store adds work to every promise on Node 22, even after its ledger is idle.
  const contexts = vi.spyOn(AsyncLocalStorage.prototype, "run");
  onTestFinished(() => contexts.mockRestore());
  await ledger.writeBaselineCheckpoint(1, "cp1");
  const segments = (await ledger.getProposalPayload("cp1"))!.chunks as string[];
  const proof = vi.spyOn(DecisionProof.prototype, "read");
  onTestFinished(() => proof.mockRestore());
  const fetch = fake.fetch;
  fake.requests.length = 0;
  fake.fetch = async req => {
    if (fake.requests.length >= 23 + segments.length) throw new Error("Unexpected full scan");
    const ms = new URL(req.url).hostname === "witness.invalid" ? b2 : r2;
    await new Promise(resolve => setTimeout(resolve, ms));
    return fetch(req);
  };
  expect((await open().ledger.recordRestriction(restrict)).witnessed).toBe(true);
  expect(fake.requests).toHaveLength(23 + segments.length);
  expect({ stores: new Set(contexts.mock.contexts).size, coldProofs: proof.mock.calls.length })
    .toEqual({ stores: 1, coldProofs: 1 });
}, 120000);

it.each(["new", "recovered"])("gives a silent witness one second on a %s instance", async mode => {
  const { open, fake } = await checkpointFixture();
  const { ledger, witnessB } = open();
  if (mode === "recovered") await ledger.reconstruct();
  const silent = vi.spyOn(witnessB, "getHistoryFrom").mockImplementation(() => new Promise(() => {}));
  const start = performance.now();
  const result = await ledger.recordRestriction({ ...restrict, op_id: "timeout" });
  const elapsed = performance.now() - start;
  expect(elapsed).toBeGreaterThanOrEqual(950);
  expect(elapsed).toBeLessThan(1500);
  expect(silent).toHaveBeenCalledTimes(1);
  expect(result.witnessed).toBe(false);
  expect(fake.r2.has("run/" + entryKey(4))).toBe(true);
});

it("shares the remaining second across both signed witness reads", async () => {
  const { open } = await checkpointFixture();
  const { ledger, witnessB } = open();
  const range = witnessB.getHistoryFrom.bind(witnessB);
  const reads = vi.spyOn(witnessB, "getHistoryFrom")
    .mockImplementationOnce(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 650));
      return range(...args);
    })
    .mockImplementationOnce(() => new Promise(() => {}));
  const start = performance.now();
  expect((await ledger.recordRestriction({ ...restrict, op_id: "second-timeout" })).witnessed).toBe(false);
  expect(performance.now() - start).toBeLessThan(1500);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("refuses grants locally on a wrong payload key without fencing a sibling", async () => {
  const { open, fake, checkpoints } = await checkpointFixture();
  const { logA, witnessB, cipher: correct } = open();
  const events: CacheEvent[] = [];
  const cipher = new AesGcmPayloadCipher(randomBytes(32), "staging");
  const wrong = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints, onCacheEvent: e => events.push(e) });
  await expect(wrong.proposeGrant(grant)).rejects.toBeInstanceOf(PayloadDecryptionError);
  expect(events.filter(e => e.kind === "payload-key")).toEqual([{ kind: "payload-key", sequence: 2, size: 0 }]);
  expect(fake.r2.has("run/audit/fence.json")).toBe(false);
  // Covering the restriction must first decrypt the unwitnessed proposal.
  fake.failWrites = true;
  await expect(open().ledger.proposeGrant({ ...grant, op_id: "pending" })).rejects.toBeInstanceOf(StorageUnavailableError);
  fake.failWrites = false;
  expect(JSON.parse(fake.r2.get("run/" + entryKey(4))!.body)).toMatchObject({ kind: "PROPOSE", op_id: "pending" });
  expect((await witnessB.getHead())?.seq).toBe(3);
  const result = await wrong.recordRestriction({ ...restrict, op_id: "safe" });
  expect(result.witnessed).toBe(false);
  expect(JSON.parse(fake.r2.get("run/" + entryKey(5))!.body)).toMatchObject({ kind: "RESTRICT", op_id: "safe" });

  // Even if subsequent reads work, replace the failed instance before granting.
  vi.spyOn(cipher, "decrypt").mockImplementation(correct.decrypt.bind(correct));
  await expect(wrong.proposeGrant(grant)).rejects.toBeInstanceOf(PayloadDecryptionError);
  await expect(wrong.writeAtomicDecision({ op_id: "a", decision: "ABORT", ref_intent_id: "i" }))
    .rejects.toBeInstanceOf(PayloadDecryptionError);
  const sibling = open().ledger;
  const { entry } = await sibling.proposeGrant(grant);
  expect((await sibling.commitGrant({ epoch: 1, op_id: grant.op_id, ref_seq: entry.seq })).witnessed).toBe(true);
  expect(fake.r2.has("run/audit/fence.json")).toBe(false);
});

it.each([31, 32, 64, 65])("checks the signed segment count and warning at %i", async count => {
  const { logA, cipher, payload, proposal, resign, checkpoints, fake } = await signedFixture();
  const events: CacheEvent[] = [];
  const cp = new Checkpoints(logA, cipher, checkpoints,
    (sequence, size) => events.push({ kind: "checkpoint-segments", sequence, size }));
  // Repartition a small valid image to exercise the limits without allocating 128 MiB.
  const context = (i: number) => ({ op_id: "base", epoch: 1, op_type: "CHECKPOINT_SEGMENT_" + i });
  const original = fake.r2.get("run/checkpoint-segments/" + payload.chunks[0])!;
  const bytes = Buffer.from(JSON.parse(cipher.decrypt(original.body, context(0))), "base64");
  const chunks = Array.from({ length: count }, (_, i) => {
    const part = bytes.subarray(Math.floor(i * bytes.length / count), Math.floor((i + 1) * bytes.length / count));
    const body = cipher.encrypt(JSON.stringify(part.toString("base64")), context(i));
    const hash = sha256Hex(body);
    fake.r2.set("run/checkpoint-segments/" + hash, { body, etag: '"part"' });
    return hash;
  });
  fake.requests.length = 0;
  const loaded = cp.load(resign({ chunks }), proposal, 1);
  if (count > 64) await expect(loaded).rejects.toThrow(/64 supported segments/);
  else expect((await loaded).snapshot.checkpoint_seq).toBe(1);
  expect(fake.requests).toHaveLength(count > 64 ? 0 : count);
  expect(events).toEqual(count < 32 ? [] : [{ kind: "checkpoint-segments", sequence: 1, size: count }]);
});

for (const status of [500, 503]) {
  it.each(["unwitnessed COMMIT", "orphaned COMMIT decision", "new grant"])(
    "recovers %s with one fallback on locator HTTP " + status, async mode => {
      const { ledger, fake, open, events } = await checkpointFixture();
      if (mode !== "new grant") {
        const { entry } = await ledger.proposeGrant(grant);
        const ref = { op_id: grant.op_id, ref_seq: entry.seq };
        if (mode === "unwitnessed COMMIT") {
          fake.failWrites = true;
          expect((await ledger.commitGrant({ ...ref, epoch: 1 })).witnessed).toBe(false);
          fake.failWrites = false;
        } else {
          await ledger.writeAtomicDecision({ ...ref, decision: "COMMIT" });
        }
      }
      const fetch = fake.fetch;
      fake.fetch = req => req.method === "GET" && new URL(req.url).pathname.endsWith("/" + hint)
        ? Promise.resolve(new Response(null, { status })) : fetch(req);
      events.length = 0;
      const cold = open();
      if (mode === "new grant") {
        const { entry, witnessHead } = await cold.ledger.proposeGrant(grant);
        expect(entry).toMatchObject({ kind: "PROPOSE", op_id: grant.op_id, seq: 4 });
        expect(witnessHead).toEqual(toWitness(entry));
      } else {
        expect(await cold.ledger.reconcilePendingDecisions(1)).toEqual({ drivenCommits: [grant.op_id], drivenAborts: [] });
        const entry = JSON.parse(fake.r2.get("run/" + entryKey(5))!.body);
        expect(entry).toMatchObject({ kind: "COMMIT", op_id: grant.op_id, ref_seq: 4 });
        expect(await cold.witnessB.getHead()).toEqual(toWitness(entry));
      }
      expect(events).toEqual([{ kind: "read", sequence: 0, size: 0 }]);
      expect(fake.r2.has("run/audit/fence.json")).toBe(false);
    });
}

it.each([31, 32, 64, 65])("checks segment limits before issuing %i segments", async count => {
  const { logA, cipher, snapshot, entry, checkpoints, fake } = await signedFixture();
  // Keep the real encoding, signing and upload path with 1 KiB slices.
  class SmallSegments extends Checkpoints {
    protected override readonly segmentBytes = 1024;
  }
  const warn = vi.fn();
  const cp = new SmallSegments(logA, cipher, checkpoints, warn);
  snapshot.deletedOrders.push("x".repeat((count - 1) * 1024));
  fake.requests.length = 0;
  const issuing = cp.prepare(snapshot, [entry], "issue", 1);
  if (count > 64) await expect(issuing).rejects.toThrow(/64 supported segments/);
  else expect((await issuing).chunks).toHaveLength(count);
  expect(fake.requests).toHaveLength(count > 64 ? 0 : count);
  expect(warn.mock.calls).toEqual(count < 32 ? [] : [[snapshot.checkpoint_seq, count]]);
});

async function retryFixture(ledger: TwoPhaseLedger, label: string) {
  const withdrawal = { ...restrict, op_id: label + "-restrict" };
  const proposal = { ...grant, op_id: label + "-grant" };
  const restricted = await ledger.recordRestriction(withdrawal);
  const proposed = await ledger.proposeGrant(proposal);
  const commit = { op_id: proposal.op_id, epoch: 1, ref_seq: proposed.entry.seq };
  const committed = await ledger.commitGrant(commit);
  const cancel = await ledger.proposeGrant({ ...grant, op_id: label + "-cancel" });
  const abort = { op_id: cancel.entry.op_id, epoch: 1, ref_seq: cancel.entry.seq };
  const aborted = await ledger.abortGrant(abort);
  return [
    { result: restricted, retry: (l: TwoPhaseLedger) => l.recordRestriction(withdrawal) },
    { result: proposed, retry: (l: TwoPhaseLedger) => l.proposeGrant(proposal) },
    { result: committed, retry: (l: TwoPhaseLedger) => l.commitGrant(commit) },
    { result: aborted, retry: (l: TwoPhaseLedger) => l.abortGrant(abort) },
  ];
}

it.each([2500, 10000])("bounds identical retries before and after a checkpoint at %i entries", async n => {
  const fixture = setup();
  const { ledger, fake, open } = fixture;
  const before = await retryFixture(ledger, "before");
  seeded(n, fixture);
  await ledger.writeBaselineCheckpoint(1, "base");
  const after = await retryFixture(ledger, "after");
  await ledger.recordRestriction({ ...restrict, op_id: "latest" });

  for (const [side, cases] of [["before", before], ["after", after]] as const) {
    for (const mode of ["warm", "recovered", "cold"]) {
      // A fresh instance loads this one-segment checkpoint and six-entry
      // suffix. Only a pre-checkpoint version still needs a pinned GET and relist.
      const uncached = mode !== "warm" && side === "before" ? 2 : 0;
      const expected = { RESTRICT: 5, PROPOSE: 7, COMMIT: 8, ABORT: 8 };
      for (const { retry, result } of cases) {
        const instance = mode === "warm" ? ledger : open().ledger;
        if (mode === "recovered") await instance.reconstruct();
        fake.requests.length = 0;
        expect(await retry(instance)).toEqual(result);
        const kind = result.entry.kind;
        const recovery = mode === "cold" ? (kind === "RESTRICT" ? 31 : 32) : 0;
        expect(fake.requests.length, [mode, side, kind].join(" ")).toBe(expected[kind] + recovery + uncached);
      }
    }
  }
}, 120000);

it.each(["missing", "fork", "delete marker", "seq", "epoch", "head_hash", "updated_at"])(
  "rejects an invalid historical witness on retry (%s)", async fault => {
    const { fake, open } = await checkpointFixture();
    const cold = open().ledger;
    await cold.reconstruct();
    const original = fake.versions.pop()!;
    const record = JSON.parse(original.body);
    if (fault === "fork") {
      fake.addVersion(original.key, canonicalJson({ ...record, epoch: 2 }));
      for (let i = 0; i < 4; i++) fake.addVersion(original.key, original.body);
    } else if (fault === "delete marker") {
      fake.addVersion(original.key, "", true);
    } else if (fault !== "missing") {
      const changed = fault === "head_hash" ? sha256Hex("changed") :
        fault === "updated_at" ? "2025-01-01T00:00:00.000Z" : 2;
      fake.addVersion(original.key, canonicalJson({ ...record, [fault]: changed }));
    }
    const reason = fault === "missing" ? /gap/ : fault === "fork" ? /fork/ :
      fault === "delete marker" ? /delete marker/ : fault === "seq" ? /key or noncanonical/ : /head_hash mismatch/;
    await expect(cold.recordRestriction(restrict)).rejects.toThrow(reason);
    expect(fake.r2.has("run/" + entryKey(4))).toBe(false);
  });

it("rejects changed arguments for historical retries without appending", async () => {
  const { ledger, open, fake } = setup();
  await retryFixture(ledger, "old");
  await ledger.writeBaselineCheckpoint(1, "base");
  const recovered = open().ledger;
  await recovered.reconstruct();
  const payload = { copy_id: "different" };
  for (const instance of [ledger, recovered]) {
    await expect(instance.recordRestriction({ ...restrict, op_id: "old-restrict", payload })).rejects.toThrow(/Conflicting/);
    await expect(instance.proposeGrant({ ...grant, op_id: "old-grant", payload })).rejects.toThrow(/Conflicting/);
    await expect(instance.commitGrant({ op_id: "old-grant", epoch: 1, ref_seq: 4 })).rejects.toThrow(/mismatch/);
    await expect(instance.abortGrant({ op_id: "old-cancel", epoch: 1, ref_seq: 2 })).rejects.toThrow(/mismatch/);
  }
  expect(fake.versions).toHaveLength(7);
  expect(fake.r2.has("run/" + entryKey(8))).toBe(false);
});

it.each([
  { withdrawals: 0, grants: 0, calls: 24 },
  { withdrawals: 100, grants: 0, calls: 224 },
  { withdrawals: 54, grants: 23, calls: 270 },
])("measures a cold withdrawal after $withdrawals withdrawals and $grants grants", async ({ withdrawals, grants, calls }) => {
  const { ledger, fake, open } = await checkpointFixture();
  fake.pageSize = 1000;
  for (let i = 0; i < withdrawals; i++) await ledger.recordRestriction({ ...restrict, op_id: "w-" + i });
  for (let i = 0; i < grants; i++) {
    const op_id = "g-" + i;
    const { entry } = await ledger.proposeGrant({ ...grant, op_id });
    await ledger.commitGrant({ op_id, epoch: 1, ref_seq: entry.seq });
  }
  fake.requests.length = 0;
  expect((await open().ledger.recordRestriction({ ...restrict, op_id: "new" })).witnessed).toBe(true);
  expect(fake.requests.length).toBe(calls);
});

it("measures encrypted checkpoint bytes for 100,000 distinct UUID withdrawals", async () => {
  const { ledger, logA, cipher, checkpoints, fake } = setup();
  const snapshot = serialize(await ledger.audit());
  const ts = runtime.now().toISOString();
  let prev_hash = "0".repeat(64);
  const entries = Array.from({ length: 100_000 }, (_, i) => {
    const copy_id = randomUUID();
    snapshot.withdrawnCopies.push(copy_id);
    const fields = { kind: "RESTRICT" as const, op_type: restrict.op_type, op_id: randomUUID(),
      seq: i + 1, epoch: 1, ts, prev_hash, payload: { copy_id } };
    prev_hash = sha256Hex(canonicalJson(fields));
    return { ...fields, entry_hash: prev_hash };
  });
  snapshot.checkpoint_seq = entries.length;
  const cp = new Checkpoints(logA, cipher, checkpoints);
  const { chunks } = await cp.prepare(snapshot, entries, randomUUID(), 1);
  const bytes = chunks.reduce((sum, hash) =>
    sum + Buffer.byteLength(fake.r2.get("run/checkpoint-segments/" + hash)!.body), 0);
  expect(chunks).toHaveLength(10);
  expect(bytes / entries.length).toBeGreaterThanOrEqual(354);
  expect(bytes / entries.length).toBeLessThan(356);
}, 30000);

it("verifies a historical intent ABORT and uses full history only for a legacy witness", async () => {
  const { ledger, open } = setup();
  const intent = { epoch: 1, op_id: "cancel", ref_intent_id: "intent" };
  const first = await ledger.abortGrant(intent);
  await ledger.recordRestriction(restrict);
  await ledger.writeBaselineCheckpoint(1, "base");
  for (const legacy of [false, true]) {
    const recovered = open();
    if (legacy) Object.defineProperty(recovered.witnessB, "getRecord", { value: undefined });
    await recovered.ledger.reconstruct();
    const history = vi.spyOn(recovered.witnessB, "getHistory");
    expect(await recovered.ledger.abortGrant(intent)).toEqual(first);
    expect(history).toHaveBeenCalledTimes(legacy ? 1 : 0);
  }
});

it("propagates a failed witness point read without scanning the ledger", async () => {
  const { open } = await checkpointFixture();
  const { ledger, witnessB } = open();
  await ledger.reconstruct();
  const history = vi.spyOn(witnessB, "getHistory");
  vi.spyOn(witnessB, "getRecord").mockRejectedValueOnce(new StorageAuthError());
  await expect(ledger.recordRestriction(restrict)).rejects.toBeInstanceOf(StorageAuthError);
  expect(history).not.toHaveBeenCalled();
});

it("retries the verified overlap in exactly three calls without a witness point read", async () => {
  const { ledger, fake, witnessB } = await checkpointFixture();
  const params = { ...restrict, op_id: "overlap" };
  const result = await ledger.recordRestriction(params);
  const point = vi.spyOn(witnessB, "getRecord");
  fake.requests.length = 0;
  expect(await ledger.recordRestriction(params)).toEqual(result);
  expect(fake.requests).toHaveLength(3);
  expect(point).not.toHaveBeenCalled();
});

it("wraps a custom getRecord failure without exposing its message", async () => {
  const { open } = await checkpointFixture();
  const { ledger, witnessB } = open();
  await ledger.reconstruct();
  vi.spyOn(witnessB, "getRecord").mockRejectedValueOnce(new Error("adapter details"));
  const error = await ledger.recordRestriction(restrict).catch(e => e);
  expect(error).toBeInstanceOf(WitnessReadError);
  expect(error.message).toBe("Witness B unreachable");
});

it.each(["proposal", "abort", "proposal lookup", "decision lookup"])(
  "moves the verified overlap after a %s across external writes", async operation => {
    const f = await checkpointFixture();
    const { ledger, fake } = f;
    await ledger.reconstruct();
    seeded(1503, f);
    if (operation === "proposal") await ledger.proposeGrant(grant);
    else if (operation === "abort") await ledger.abortGrant({ epoch: 1, op_id: "cancel", ref_intent_id: "i" });
    else if (operation === "proposal lookup") await ledger.findProposalForOp("unknown");
    else await ledger.findSequencedDecisionForOp("unknown");
    fake.requests.length = 0;
    expect(await ledger.findProposalForOp("unknown")).toBeNull();
    expect(fake.requests).toHaveLength(3);
  }, 15000);

it.each([2500, 10000])("checks all %i prior log entries on a cold withdrawal with a silent witness", async n => {
  const { ledger, fake, open } = seeded(n);
  await ledger.writeBaselineCheckpoint(1, "base");
  const cold = open();
  vi.spyOn(cold.witnessB, "getHistoryFrom").mockImplementation(() => new Promise(() => {}));
  fake.requests.length = 0;
  expect((await cold.ledger.recordRestriction(restrict)).witnessed).toBe(false);
  const bodies = new Set(fake.requests.filter(r => r.method === "GET" && r.key.startsWith("run/log/")).map(r => r.key));
  expect(bodies.size).toBe(n + 2);
  expect(bodies.has("run/" + entryKey(1))).toBe(true);
  expect(fake.requests).toHaveLength(n === 2500 ? 2512 : 10020);
}, 60000);
