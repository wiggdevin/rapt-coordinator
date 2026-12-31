import { describe, expect, it, vi } from "vitest";
import { createStoresFromEnv, readStorageConfig } from "../../src/config/index.js";
import { canonicalJson, PreconditionFailedError, RecoveryFailClosedError, sha256Hex, StorageUnavailableError } from "../../src/ledger/wal.js";
import { B2WitnessStore, InvalidEtagError, R2ObjectStore, StorageResponseError } from "../../src/storage/index.js";
import { FakeS3, runtime, testEnv } from "./fakes.js";

const cfg = () => readStorageConfig(testEnv());
const record = { seq: 1, epoch: 1, head_hash: sha256Hex("1"), updated_at: runtime.now().toISOString() };
const key = "witness/00000000000000000001.json";

describe("S3 response boundaries", () => {
  it.each(["", "<Error><Code>NoSuchBucket</Code></Error>", "<Error><Code>Other</Code></Error>", "<Code>NoSuchKey</Code>"])(
    "never treats an ambiguous 404 as absence (%#)", async (body) => {
      const { logA } = createStoresFromEnv(testEnv(), { fetch: async () => new Response(body, { status: 404 }) });
      await expect(logA.get("key")).rejects.toBeInstanceOf(RecoveryFailClosedError);
    });
  it("reports a locked create as a precondition failure", async () => {
    const log = new R2ObjectStore(cfg().r2, { fetch: async () =>
      new Response("<Error><Code>ObjectLockedByBucketPolicy</Code></Error>", { status: 409 }) });
    await expect(log.putIfAbsent("key", "body")).rejects.toBeInstanceOf(PreconditionFailedError);
  });
  it("does not reinterpret a lost conditional PUT and missing read-back as absence", async () => {
    const log = new R2ObjectStore(cfg().r2, { fetch: async (req) => {
      if (req.method === "PUT") throw new Error();
      return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    } });
    await expect(log.putIfAbsent("key", "body")).rejects.toBeInstanceOf(StorageUnavailableError);
  });
  it("validates strong ETags and reads back a weak PUT receipt", async () => {
    const fake = new FakeS3();
    const log = new R2ObjectStore(cfg().r2, { fetch: async (req) => {
      const res = await fake.fetch(req);
      if (req.method === "PUT") res.headers.set("etag", 'W/"weak"');
      return res;
    } });
    const stored = await log.putIfAbsent("key", "body");
    expect(await log.get("key")).toEqual(stored);
    await expect(log.putIfMatch("key", "body", 'W/"weak"')).rejects.toBeInstanceOf(InvalidEtagError);
    await expect(log.deleteIfMatch("key", "*")).rejects.toBeInstanceOf(InvalidEtagError);
  });
  it("enforces response size both with and without Content-Length", async () => {
    for (const res of [new Response(null, { headers: { "content-length": "20000000" } }),
      new Response(new Uint8Array(16 * 1024 * 1024 + 1))]) {
      const log = new R2ObjectStore(cfg().r2, { fetch: async () => res });
      await expect(log.get("key")).rejects.toBeInstanceOf(StorageResponseError);
    }
  });
  it("sets an abort deadline and signs the exact payload hash", async () => {
    const fake = new FakeS3();
    const body = "hello λ";
    let signed = false;
    const log = new R2ObjectStore(cfg().r2, { fetch: async (req) => {
      signed = req.headers.get("x-amz-content-sha256") === sha256Hex(body) &&
        !!req.headers.get("authorization")?.includes("x-amz-content-sha256");
      return fake.fetch(req);
    } });
    await log.putIfAbsent("key", body);
    expect(signed).toBe(true);
    const deadlines = vi.spyOn(AbortSignal, "timeout");
    const signals: AbortSignal[] = [];
    const stalled = new R2ObjectStore(cfg().r2, {
      ...runtime, timeoutMs: 20, fetch: (req) => new Promise((_resolve, reject) => {
        signals.push(req.signal);
        if (req.signal.aborted) return reject(new Error());
        req.signal.addEventListener("abort", () => reject(new Error()));
      }),
    });
    try {
      await expect(stalled.get("key")).rejects.toBeInstanceOf(StorageUnavailableError);
      expect(deadlines.mock.calls).toEqual([[20], [20], [20]]);
      expect(new Set(signals).size).toBe(3);
      expect(signals.every(signal => signal.aborted && signal.reason.name === "TimeoutError")).toBe(true);
    } finally { deadlines.mockRestore(); }
  }, 15000);
  it("honors capped Retry-After for 429 and 408 then retries identical B2 bytes", async () => {
    const fake = new FakeS3();
    const waits: number[] = [];
    const bodies: string[] = [];
    const b2 = new B2WitnessStore(cfg().b2, {
      ...runtime, sleep: async (n) => { waits.push(n); },
      fetch: async (req) => {
        if (req.method === "PUT") {
          bodies.push(await req.clone().text());
          if (bodies.length === 1) return new Response("", { status: 429, headers: { "retry-after": "90" } });
          if (bodies.length === 2) return new Response("", { status: 408, headers: { "retry-after": "1" } });
        }
        return fake.fetch(req);
      },
    });
    expect(await b2.commitHead(record)).toEqual(record);
    expect(bodies).toEqual(Array(3).fill(canonicalJson(record)));
    expect(waits).toEqual([5000, 1000]);
  });
  it("rejects DOCTYPE and out-of-prefix listing responses", async () => {
    for (const body of [
      "<!DOCTYPE ListBucketResult><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
      "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>other</Key></Contents></ListBucketResult>",
    ]) {
      const log = new R2ObjectStore(cfg().r2, { fetch: async () => new Response(body) });
      await expect(log.list("log/")).rejects.toBeInstanceOf(RecoveryFailClosedError);
    }
  });
  it("caps distinct pagination cursors and sends max-keys", async () => {
    const fake = new FakeS3();
    const log = new R2ObjectStore(cfg().r2.withLimits(1, 2), { fetch: fake.fetch });
    for (const k of ["a", "b", "c"]) await log.putIfAbsent(k, k);
    await expect(log.list("")).rejects.toThrow(/page limit/);
  });
  it("requires pinned version echoes and canonical witness bytes", async () => {
    const fake = new FakeS3();
    fake.addVersion(key, JSON.stringify(record, null, 2));
    await expect(new B2WitnessStore(cfg().b2, { fetch: fake.fetch }).getHead()).rejects.toThrow(/canonical/);
    fake.versions[0]!.body = canonicalJson(record);
    const b2 = new B2WitnessStore(cfg().b2, { fetch: async (req) => {
      const res = await fake.fetch(req);
      res.headers.delete("x-amz-version-id");
      return res;
    } });
    await expect(b2.getHead()).rejects.toThrow(/hidden/);
  });
  it("rejects mixed environments, whitespace and ambiguous prefixes", () => {
    for (const override of [
      { RAPT_ENVIRONMENT: "other" }, { RAPT_ENVIRONMENT: "production" },
      { R2_BUCKET_WAL: "fixture-production" }, { WITNESS_B_BUCKET: "fixture-production" },
      { WITNESS_B_REGION: "region\n" }, { RAPT_STORE_PREFIX: "/unsafe" },
      { RAPT_STORE_PREFIX: "a//b" }, { RAPT_STORE_PREFIX: "a b" },
    ]) expect(() => createStoresFromEnv({ ...testEnv(), ...override })).toThrow(RecoveryFailClosedError);
  });
});

it("recognizes an in-flight create after a transient missing read-back and a retry 412", async () => {
  const fake = new FakeS3();
  let first = true;
  let hide = true;
  const store = new R2ObjectStore(cfg().r2, { fetch: async (req) => {
    if (req.method === "PUT" && first) {
      first = false;
      await fake.fetch(req);
      throw new Error("response lost");
    }
    if (req.method === "GET" && hide) {
      hide = false;
      return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    }
    return fake.fetch(req);
  } });
  expect(await store.putIfAbsent("key", "body")).toEqual(await store.get("key"));
  expect(fake.requests.filter((r) => r.method === "PUT")).toHaveLength(2);
});
