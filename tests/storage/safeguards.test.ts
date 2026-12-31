import { inspect } from "node:util";
import { expect, it, vi } from "vitest";
import { createStoresFromEnv, readStorageConfig } from "../../src/config/index.js";
import { acquireReconcileLock, releaseLease } from "../../src/ledger/lease.js";
import {
  InMemoryObjectStore, StorageUnavailableError, TwoPhaseLedger,
} from "../../src/ledger/wal.js";
import { StorageResponseError } from "../../src/storage/index.js";
import { FakeS3, fakeStores, runtime, testEnv } from "./fakes.js";

const withdraw = { epoch: 1, op_type: "WITHDRAW_COPY" as const, op_id: "block", payload: { copy_id: "c" } };
const request = { ...withdraw, op_type: "REINSTATE_COPY" as const };

it("handles a released higher generation after an ambiguous lease write", async () => {
  const store = new InMemoryObjectStore();
  await store.putIfAbsent("k", JSON.stringify({ state: "released", generation: 3, nonce: "next" }));
  store.putIfMatch = async () => { throw new StorageUnavailableError(); };
  expect(await releaseLease(store, "k", 1, '"1"')).toEqual({ status: "superseded", generation: 3 });
});

it("keeps S3 configuration out of enumeration, cloning, spread and default inspection", () => {
  const { r2, b2 } = readStorageConfig(testEnv());
  for (const config of [r2, b2, r2.withLimits(2), b2.withLimits(2)]) {
    expect(Object.entries(config)).toEqual([]);
    expect(structuredClone(config)).toEqual({});
    expect({ ...config }).toEqual({});
    expect(inspect(config, { customInspect: false })).toBe("StorageTarget {}");
  }
});

it("rejects duplicate historical key labels, including escape aliases", () => {
  const env = testEnv();
  for (const label of ["old", "o\\u006cd"]) {
    const json = `{"old":"${env.WAL_AES_GCM_KEY_HEX}","${label}":"${env.WAL_AES_GCM_KEY_HEX}"}`;
    expect(() => readStorageConfig({ ...env, WAL_AES_GCM_HISTORICAL_KEYS_JSON: json })).toThrow(/HISTORICAL/);
  }
});

it("rejects R2 origins for the independent witness", () => {
  for (const endpoint of ["https://invalid.r2.cloudflarestorage.com", "https://r2.CLOUDFLARESTORAGE.com./"]) {
    expect(() => readStorageConfig({ ...testEnv(), WITNESS_B_ENDPOINT: endpoint })).toThrow(/WITNESS_B_ENDPOINT/);
  }
});

it("rejects invalid XML identifiers before any durable write", async () => {
  const { fake, logA, witnessB, cipher } = fakeStores();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  for (const op_id of ["a\uffff", "a\ufffe", "a\ud800", "a\u001f"]) {
    await expect(ledger.proposeGrant({ ...request, op_id })).rejects.toThrow(/identifier/);
    await expect(ledger.recordRestriction({ ...withdraw, op_id })).rejects.toThrow(/identifier/);
  }
  expect(fake.requests).toHaveLength(0);
  expect((await ledger.recordRestriction({ ...withdraw, op_id: "a🦋" })).witnessed).toBe(true);
});

it("distinguishes an unwitnessed proposal from a permanent mismatch", async () => {
  const { fake, logA, witnessB, cipher } = fakeStores();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  fake.failWrites = true;
  await expect(ledger.proposeGrant(request)).rejects.toThrow(StorageUnavailableError);
  fake.failWrites = false;
  await expect(ledger.commitGrant({ epoch: 1, op_id: request.op_id, ref_seq: 1 })).rejects.toThrow(/Retry the proposal/);
  await expect(ledger.commitGrant({ epoch: 1, op_id: "other", ref_seq: 1 })).rejects.toThrow(/mismatch/);
});

it.each([301, 307, 501])("rejects a witness status of %i without degrading a restriction", async status => {
  const fake = new FakeS3();
  const { logA, witnessB, cipher } = createStoresFromEnv(testEnv(), { ...runtime, fetch: async req => {
    if (new URL(req.url).hostname !== "witness.invalid") return fake.fetch(req);
    expect(req.redirect).toBe("manual");
    return new Response(null, { status });
  } });
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  await expect(ledger.recordRestriction(withdraw)).rejects.toThrow(StorageResponseError);
  expect(fake.r2.size).toBe(0);
});

it("rejects embedded errors on a 200 PUT or DELETE with an ETag", async () => {
  const { logA } = createStoresFromEnv(testEnv(), { ...runtime, fetch: async () =>
    new Response("<Error><Code>SlowDown</Code></Error>", { headers: { etag: '"e"' } }) });
  await expect(logA.putIfAbsent("k", "b")).rejects.toThrow(StorageResponseError);
  await expect(logA.deleteIfMatch("k", '"e"')).rejects.toThrow(StorageResponseError);
});

it("waits a second after a 429 and retries release before the next reconciliation", async () => {
  const fake = new FakeS3();
  const waits: number[] = [];
  let writes = 0;
  const { logA } = createStoresFromEnv(testEnv(), { ...runtime, sleep: async ms => { waits.push(ms); }, fetch: async req => {
    if (req.method === "PUT" && ++writes === 2) return new Response(null, { status: 429 });
    return fake.fetch(req);
  } });
  await (await acquireReconcileLock(logA, runtime.now)).release();
  await (await acquireReconcileLock(logA, runtime.now)).release();
  expect(writes).toBe(5);
  expect(waits).toEqual([1000]);
});

it("bounds a silent witness across three sequence collisions and cancels its in-flight request", async () => {
  const fake = new FakeS3();
  const inFlight = Promise.withResolvers<void>();
  let witnessCalls = 0;
  let puts = 0;
  let aborted = false;
  const { logA, witnessB, cipher } = createStoresFromEnv(testEnv(), { ...runtime, fetch: async req => {
    if (new URL(req.url).hostname === "witness.invalid") {
      witnessCalls++;
      inFlight.resolve();
      return new Promise<Response>((_, reject) => req.signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error());
      }));
    }
    if (req.method === "PUT" && ++puts <= 3) return new Response(null, { status: 412 });
    return fake.fetch(req);
  } });
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, restrictionPreflightMs: 50 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const restriction = ledger.recordRestriction(withdraw);
    await inFlight.promise;
    vi.advanceTimersByTime(49);
    expect(aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect((await restriction).witnessed).toBe(false);
  } finally {
    vi.useRealTimers();
  }
  expect(puts).toBe(4);
  expect(witnessCalls).toBe(1);
  expect(aborted).toBe(true);
  expect(await logA.list("log/")).toHaveLength(1);
});

it("times out an uncooperative witness even if it ignores cancellation", async () => {
  const { logA, witnessB, cipher } = fakeStores();
  witnessB.getHistory = () => new Promise(() => {});
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, restrictionPreflightMs: 25 });
  expect((await ledger.recordRestriction(withdraw)).witnessed).toBe(false);
  expect(await logA.list("log/")).toHaveLength(1);
}, 1000);
