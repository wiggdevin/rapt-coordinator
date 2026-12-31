import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createStoresFromEnv } from "../../src/config/index.js";
import { AuditFencedError } from "../../src/ledger/audit-fence.js";
import { LedgerCache } from "../../src/ledger/cache.js";
import { checkWitness, decode, entryKey, LogReader, toWitness } from "../../src/ledger/protocol.js";
import { type CacheEvent, canonicalJson, decisionKey, sha256Hex, StorageUnavailableError, LedgerIntegrityError, TwoPhaseLedger } from "../../src/ledger/wal.js";
import { fakeStores, runtime } from "./fakes.js";

const fence = "audit/fence.json";
const witness = "witness/00000000000000000001.json";

async function fixture(sequenced = true) {
  const { fake, env, logA, witnessB, cipher } = fakeStores();
  const checkpoints = { ledgerId: "test", ...generateKeyPairSync("ed25519") };
  const writer = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
  const grant = { op_id: "restore", epoch: 1, op_type: "REINSTATE_COPY" as const, payload: { copy_id: "copy" } };
  const { entry } = await writer.proposeGrant(grant);
  const ref = { op_id: grant.op_id, epoch: 1, ref_seq: entry.seq };
  if (sequenced) await writer.commitGrant(ref);
  else await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
  fake.requests.length = 0;
  const keys = { log: entryKey(1), witness, decision: decisionKey(grant.op_id), payload: entry.payload_blob_key! };
  const reads = (key: string) => fake.requests.filter(r => r.method === "GET" && r.key === key).length;
  const events: CacheEvent[] = [];
  const connect = (fetch = fake.fetch) => {
    const { logA, witnessB } = createStoresFromEnv(env, { ...runtime, fetch });
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints, onCacheEvent: event => events.push(event) });
    return { ledger, witnessB };
  };
  const open = (fetch = fake.fetch) => connect(fetch).ledger;
  return { fake, env, keys, reads, open, connect, events, writer, grant };
}

it.each(["log", "witness", "witness hash", "decision", "payload"] as const)(
  "keeps only verified %s bodies across an explicit audit", async kind => {
    const { fake, keys, reads, open } = await fixture();
    const key = kind === "witness hash" ? witness : keys[kind];
    const ledger = open(async request => {
      const response = await fake.fetch(request);
      if (new URL(request.url).pathname.endsWith("/" + key) && reads(key) === 1) {
        const body = await response.text();
        const invalid = kind === "witness hash" ? body.replace(/[0-9a-f]{64}/, "0".repeat(64))
          : kind === "decision" ? body.replace('"epoch":1', '"epoch":2') : body.slice(0, -1);
        return new Response(invalid, { headers: response.headers });
      }
      return response;
    });
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(LedgerIntegrityError);
    expect(fake.r2.has(fence)).toBe(true);
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(AuditFencedError);
    expect(reads(key)).toBe(1);
    await expect(ledger.audit()).resolves.toMatchObject({ witnessedSeq: 2 });
    expect(fake.r2.has(fence)).toBe(false);
    expect(reads(key)).toBe(2);
    await ledger.audit();
    expect(reads(key)).toBe(2);
  });

it.each(["log", "witness"] as const)("keeps the fence while stored %s data fails verification", async kind => {
  const { fake, keys, reads, open } = await fixture();
  const key = keys[kind];
  const object = kind === "log" ? fake.r2.get(key)! : fake.versions.find(v => v.key === key)!;
  object.body = "{";
  const ledger = open();
  await expect(ledger.reconstruct()).rejects.toBeInstanceOf(LedgerIntegrityError);
  await expect(ledger.audit()).rejects.toBeInstanceOf(LedgerIntegrityError);
  expect(fake.r2.has(fence)).toBe(true);
  await expect(open().reconstruct()).rejects.toBeInstanceOf(AuditFencedError);
  expect(reads(key)).toBe(2);
});

it("keeps candidate versions local to the reader confirming its inventory", async () => {
  const { fake, connect, reads } = await fixture();
  const confirming = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let lists = 0;
  const { ledger, witnessB } = connect(async request => {
    const url = new URL(request.url);
    if (url.searchParams.has("versions") && ++lists === 2) {
      confirming.resolve();
      await resume.promise;
    }
    const response = await fake.fetch(request);
    return url.pathname.endsWith("/" + witness) && reads(witness) === 1
      ? new Response("{", { headers: response.headers }) : response;
  });
  const first = witnessB.getHistory();
  await confirming.promise;
  try {
    expect(witnessB.exportVersions()).toHaveLength(0);
    await expect(ledger.audit()).resolves.toMatchObject({ witnessedSeq: 2 });
  } finally {
    resume.resolve();
    await expect(first).rejects.toBeInstanceOf(LedgerIntegrityError);
  }
  await expect(witnessB.getHistory()).resolves.toHaveLength(2);
  expect(reads(witness)).toBe(2);
});

it("only remembers a pending decision after its signature verifies", async () => {
  const { fake, keys, reads, open } = await fixture(false);
  const ledger = open(async request => {
    const response = await fake.fetch(request);
    if (new URL(request.url).pathname.endsWith("/" + keys.decision) && reads(keys.decision) === 1) {
      return new Response((await response.text()).replace('"epoch":1', '"epoch":2'), { headers: response.headers });
    }
    return response;
  });
  expect((await ledger.audit()).orphanedDecisions.size).toBe(0);
  expect((await ledger.audit()).orphanedDecisions.has("restore")).toBe(true);
  expect((await ledger.audit()).orphanedDecisions.has("restore")).toBe(true);
  expect(reads(keys.decision)).toBe(2);
});

function alternateEntry(body: string) {
  const { entry_hash, ...fields } = decode(body);
  fields.ts = "2025-01-01T00:00:00.000Z";
  return canonicalJson({ ...fields, entry_hash: sha256Hex(canonicalJson(fields)) });
}

it.each([
  ["full", true], ["full", false], ["suffix", true], ["suffix", false],
] as const)("checks a %s log read before caching (witness present: %s)", async (mode, witnessed) => {
  const { fake, env, reads } = await fixture();
  const last = witnessed ? undefined : fake.versions.shift();
  const key = entryKey(2);
  const { logA, witnessB } = createStoresFromEnv(env, { ...runtime, fetch: async request => {
    const response = await fake.fetch(request);
    if (new URL(request.url).pathname.endsWith(key) && reads(key) === 1) {
      return new Response(alternateEntry(await response.text()), { headers: response.headers });
    }
    return response;
  } });
  const reader = new LogReader(logA, witnessB);
  const boundary = decode(fake.r2.get(entryKey(1))!.body);
  const read = () => mode === "full" ? reader.read() : reader.suffix(boundary);
  if (last) {
    expect((await read()).history).toHaveLength(1);
    fake.versions.unshift(last);
  } else {
    await expect(read()).rejects.toThrow(/head_hash mismatch/);
  }
  expect((await read()).history).toHaveLength(2);
  expect(reads(key)).toBe(2);
});

it("reads the boundary and tail again after a suffix read without witness history", async () => {
  const { fake, env, reads } = await fixture();
  const { logA, witnessB } = createStoresFromEnv(env, { ...runtime, fetch: fake.fetch });
  const reader = new LogReader(logA, witnessB);
  const boundary = decode(fake.r2.get(entryKey(1))!.body);
  const remember = vi.spyOn(reader.cache, "remember");
  const accept = vi.spyOn(witnessB, "acceptVersion");
  expect((await reader.readSuffix(boundary)).unavailable).toBe(true);
  expect(remember).not.toHaveBeenCalled();
  expect(accept).not.toHaveBeenCalled();
  expect((await reader.suffix(boundary)).history).toHaveLength(2);
  expect((await reader.suffix(boundary)).history).toHaveLength(2);
  expect([reads(entryKey(1)), reads(entryKey(2))]).toEqual([2, 2]);
});

it("keeps identical witness versions as candidates until their log entry verifies", async () => {
  const { fake, connect, reads } = await fixture(false);
  const { witnessB } = connect();
  fake.addVersion(witness, fake.versions[0]!.body);
  const history = await witnessB.getHistory();
  expect(history).toHaveLength(1);
  expect(reads(witness)).toBe(2);
  expect(witnessB.exportVersions()).toHaveLength(0);
  checkWitness(decode(fake.r2.get(entryKey(1))!.body), history[0]!, witnessB);
  expect(witnessB.exportVersions()).toHaveLength(2);
  expect(await witnessB.getHistory()).toEqual(history);
  expect(reads(witness)).toBe(2);
});

function alternateHead(body: string) {
  return body.replace(/[0-9a-f]{64}/, "0".repeat(64));
}

it.each(["current head", "unconfirmed write"])("rechecks the witness after a mismatch at the %s", async mode => {
  const { fake, connect, reads } = await fixture(false);
  const head = toWitness(decode(fake.r2.get(entryKey(1))!.body));
  if (mode === "unconfirmed write") fake.versions.length = 0;
  const { ledger, witnessB } = connect(async request => {
    if (request.method === "PUT") {
      if (!fake.versions.length) await fake.fetch(request);
      return new Response(null, { status: 503 });
    }
    const response = await fake.fetch(request);
    return new URL(request.url).pathname.endsWith(witness) && reads(witness) === 1
      ? new Response(alternateHead(await response.text()), { headers: response.headers }) : response;
  });
  await expect(witnessB.commitHead(head)).rejects.toThrow(/fork/);
  expect(witnessB.exportVersions()).toHaveLength(0);
  await expect(ledger.audit()).resolves.toMatchObject({ witnessedSeq: 1 });
  expect(reads(witness)).toBe(2);
});

it("starts a new witness observation after an interrupted log read", async () => {
  const { fake, keys, open, reads } = await fixture();
  let offline = true;
  const ledger = open(async request => {
    const url = new URL(request.url);
    if (offline && url.pathname.endsWith(keys.log)) return new Response(null, { status: 503 });
    const response = await fake.fetch(request);
    return url.pathname.endsWith(witness) && reads(witness) === 1
      ? new Response(alternateHead(await response.text()), { headers: response.headers }) : response;
  });
  await expect(ledger.audit()).rejects.toBeInstanceOf(StorageUnavailableError);
  offline = false;
  await expect(ledger.audit()).resolves.toMatchObject({ witnessedSeq: 2 });
  expect(reads(witness)).toBe(2);
});

it.each(["reset", "failed read"])("discards primed versions after a %s", async mode => {
  const { fake, env, reads } = await fixture();
  const { witnessB } = createStoresFromEnv(env, { ...runtime, fetch: fake.fetch });
  const version = fake.versions.find(v => v.key === witness)!;
  witnessB.primeVersions([[JSON.stringify([witness, version.id]), "{"]]);
  if (mode === "reset") witnessB.resetVersions();
  else await expect(witnessB.getRecord(1)).rejects.toBeInstanceOf(LedgerIntegrityError);
  await expect(witnessB.getRecord(1)).resolves.toEqual(JSON.parse(version.body));
  expect(reads(witness)).toBe(1);
});

it("checks the point witness of a repeated proposal before caching it", async () => {
  const { fake, reads, open, grant, writer } = await fixture();
  const boundary = decode(fake.r2.get(entryKey(1))!.body);
  const fetch = async (request: Request) => {
    const response = await fake.fetch(request);
    return new URL(request.url).pathname.endsWith(witness) && reads(witness) === 1
      ? new Response(alternateHead(await response.text()), { headers: response.headers }) : response;
  };
  const ledger = open(fetch);
  await writer.writeBaselineCheckpoint(1, "baseline");
  fake.requests.length = 0;
  await expect(ledger.proposeGrant(grant)).rejects.toThrow(/head_hash mismatch/);
  await expect(ledger.proposeGrant(grant)).resolves.toMatchObject({ entry: boundary });
  await expect(ledger.proposeGrant(grant)).resolves.toMatchObject({ entry: boundary });
  expect(reads(witness)).toBe(2);
});

async function signedWindow() {
  const { writer, grant, fake, open, reads, events } = await fixture();
  await writer.writeBaselineCheckpoint(1, "baseline");
  const op_id = "next";
  const { entry } = await writer.proposeGrant({ ...grant, op_id });
  await writer.commitGrant({ epoch: 1, op_id, ref_seq: entry.seq });
  const keys = { log: entryKey(entry.seq), witness: fake.versions[0]!.key, decision: decisionKey(op_id), payload: entry.payload_blob_key! };
  fake.requests.length = 0;
  return { fake, open, reads, events, keys, writer };
}

it.each(["log", "witness", "decision", "payload"] as const)(
  "fences persistent %s damage in the signed window", async kind => {
    const { fake, open, reads, keys, events } = await signedWindow();
    const key = keys[kind];
    const stored = kind === "witness" ? fake.versions.find(v => v.key === key)! : fake.r2.get(key)!;
    stored.body = kind === "witness" ? alternateHead(stored.body) : "{";
    const ledger = open();
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(LedgerIntegrityError);
    expect(reads(entryKey(1))).toBe(1);
    expect(events).toContainEqual({ kind: "window-integrity", sequence: 3, size: 0 });
    expect(fake.r2.has(fence)).toBe(true);
    await expect(ledger.audit()).rejects.toBeInstanceOf(LedgerIntegrityError);
    expect(fake.r2.has(fence)).toBe(true);
  });

it("reports a signed window integrity failure and replays from genesis once", async () => {
  const { fake, open, reads, events, keys } = await signedWindow();
  const ledger = open(async request => {
    const response = await fake.fetch(request);
    return new URL(request.url).pathname.endsWith(keys.log) && reads(keys.log) === 1
      ? new Response("{", { headers: response.headers }) : response;
  });
  const state = await ledger.reconstruct();
  expect(state).toMatchObject({ witnessedSeq: 6, logASeq: 6 });
  expect(reads(keys.log)).toBe(2);
  expect(reads(entryKey(1))).toBe(1);
  expect(events).toEqual([{ kind: "window-integrity", sequence: 3, size: 0 }]);
  expect(fake.r2.has(fence)).toBe(false);
  expect(state).toEqual(await open().audit());
});

it("refreshes all unverified witness versions on the next audit", async () => {
  const { fake, open } = await fixture();
  let first = true;
  const ledger = open(async request => {
    const response = await fake.fetch(request);
    return first && new URL(request.url).searchParams.has("versionId")
      ? new Response(alternateHead(await response.text()), { headers: response.headers }) : response;
  });
  await expect(ledger.audit()).rejects.toThrow(/head_hash mismatch/);
  first = false;
  await expect(ledger.audit()).resolves.toMatchObject({ witnessedSeq: 2 });
  expect(fake.r2.has(fence)).toBe(false);
});

it("keeps overlapping readers independent through the Log A comparison", async () => {
  const { fake, reads, writer, connect } = await fixture();
  const listing = Promise.withResolvers<void>();
  const resumeLog = Promise.withResolvers<void>();
  const newest = Promise.withResolvers<void>();
  const resumeWitness = Promise.withResolvers<void>();
  const { ledger, witnessB } = connect(async request => {
    const url = new URL(request.url);
    if (url.searchParams.get("prefix") === "log/seq-") {
      listing.resolve();
      await resumeLog.promise;
    }
    if (url.searchParams.has("versionId") && url.pathname.endsWith("03.json")) {
      newest.resolve();
      await resumeWitness.promise;
    }
    const response = await fake.fetch(request);
    return url.pathname.endsWith(witness) && reads(witness) === 1
      ? new Response(alternateHead(await response.text()), { headers: response.headers }) : response;
  });
  const first = ledger.audit();
  await listing.promise;
  await writer.recordRestriction({ op_id: "other", epoch: 1, op_type: "WITHDRAW_COPY", payload: { copy_id: "other" } });
  const second = witnessB.getHistory();
  await newest.promise;
  resumeLog.resolve();
  try {
    await expect(first).rejects.toThrow(/head_hash mismatch/);
  } finally {
    resumeWitness.resolve();
  }
  const history = await second;
  await expect(ledger.audit()).resolves.toMatchObject({ witnessedSeq: 3 });
  expect(history[0]).toEqual(toWitness(decode(fake.r2.get(entryKey(1))!.body)));
});

it("releases the checkpoint anchor after accepting the bundle", async () => {
  const { logA, witnessB, cipher } = fakeStores();
  await new LedgerCache(logA, witnessB).save(1, "a".repeat(64), cipher);
  const cache = new LedgerCache(logA, witnessB);
  await cache.prime(cipher);
  expect(cache.verifyAnchor([], [])).toBe(false);
  cache.accept();
  expect(cache.verifyAnchor([], [])).toBe(true);
  expect(cache.discard()).toBe(false);
});

it("reports a read event for an invalid checkpoint locator", async () => {
  const { fake, open, events, reads } = await signedWindow();
  fake.r2.get("checkpoint-index/latest.json")!.body = "{}";
  await expect(open().reconstruct()).resolves.toMatchObject({ witnessedSeq: 6 });
  expect(reads(entryKey(1))).toBe(1);
  expect(events).toEqual([{ kind: "read", sequence: 0, size: 0 }]);
});

it("reports the audited boundary when repair replays before the first checkpoint", async () => {
  const { fake, writer, open, events, reads } = await fixture();
  const ledger = open(async request => {
    const response = await fake.fetch(request);
    return new URL(request.url).pathname.endsWith(entryKey(3)) && reads(entryKey(3)) === 1
      ? new Response("{", { headers: response.headers }) : response;
  });
  expect((await ledger.audit()).witnessedSeq).toBe(2);
  await writer.recordRestriction({ op_id: "third", epoch: 1, op_type: "WITHDRAW_COPY", payload: { copy_id: "copy" } });
  fake.requests.length = 0;
  await ledger.reconcilePendingDecisions(1);
  expect(events).toEqual([{ kind: "window-integrity", sequence: 2, size: 0 }]);
  expect(reads(entryKey(3))).toBe(2);
  expect(fake.r2.has(fence)).toBe(false);
});

it("reports a read event for an unavailable signed checkpoint locator", async () => {
  const { fake, open, events } = await signedWindow();
  const ledger = open(request => new URL(request.url).pathname.endsWith("/checkpoint-index/latest.json")
    ? Promise.resolve(new Response(null, { status: 503 })) : fake.fetch(request));
  await expect(ledger.reconstruct()).resolves.toMatchObject({ witnessedSeq: 6 });
  expect(events).toEqual([{ kind: "read", sequence: 0, size: 0 }]);
});

it("records a restriction when the parallel witness reads time out during a cold audit", async () => {
  const { writer, fake, open } = await signedWindow();
  const restriction = { op_id: "before", epoch: 1, op_type: "WITHDRAW_COPY" as const, payload: { copy_id: "copy" } };
  await writer.recordRestriction(restriction);
  fake.pageSize = 1000;
  const listing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const inFlight = Promise.withResolvers<void>();
  const pinned = new Set<string>();
  let aborted = 0;
  let paused = false;
  const ledger = open(async request => {
    const url = new URL(request.url);
    if (!paused && url.searchParams.get("prefix") === "log/seq-") {
      paused = true;
      listing.resolve();
      await resume.promise;
    }
    if (paused && url.searchParams.has("versionId")) {
      pinned.add(url.pathname);
      if (pinned.size === 6) inFlight.resolve();
      return new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => {
        aborted++;
        reject(request.signal.reason);
      }));
    }
    return fake.fetch(request);
  });
  const audit = ledger.audit();
  await listing.promise;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const withdrawal = ledger.recordRestriction({ ...restriction, op_id: "during" });
    await Promise.race([inFlight.promise, withdrawal]);
    expect(pinned.size).toBe(6);
    vi.advanceTimersByTime(1000);
    const result = await withdrawal;
    expect(aborted).toBe(6);
    expect(result.witnessed).toBe(false);
    expect(decode(fake.r2.get(entryKey(result.entry.seq))!.body)).toMatchObject({ kind: "RESTRICT", op_id: "during" });
  } finally {
    vi.useRealTimers();
    resume.resolve();
    await audit;
  }
});
