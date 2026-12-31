import { randomBytes, createCipheriv } from "node:crypto";
import { inspect } from "node:util";
import { expect, it } from "vitest";
import { createStoresFromEnv, readStorageConfig } from "../../src/config/index.js";
import { releaseLease, writeLease } from "../../src/ledger/lease.js";
import { canonicalJson, PayloadDecryptionError, PreconditionFailedError, RecoveryFailClosedError, sha256Hex } from "../../src/ledger/wal.js";
import { B2WitnessStore, InvalidEtagError, R2ObjectStore } from "../../src/storage/index.js";
import { S3Client } from "../../src/storage/s3.js";
import { parsePage } from "../../src/storage/listing.js";
import { FakeS3, runtime, testEnv } from "./fakes.js";

const cfg = () => readStorageConfig(testEnv());
const key = "witness/00000000000000000001.json";
const record = { seq: 1, epoch: 1, head_hash: sha256Hex("1"), updated_at: runtime.now().toISOString() };
const context = { epoch: 1, op_id: "op", op_type: "CACHE" };

it("requests identity encoding for both inventories and object reads", async () => {
  const fake = new FakeS3();
  const encodings: (string | null)[] = [];
  const { logA, witnessB } = createStoresFromEnv(testEnv(), { ...runtime, fetch: req => {
    if (req.method === "GET") encodings.push(req.headers.get("accept-encoding"));
    return fake.fetch(req);
  } });
  await logA.list("");
  await logA.get("key");
  await witnessB.commitHead(record);
  expect(encodings.length).toBeGreaterThan(4);
  expect(new Set(encodings)).toEqual(new Set(["identity"]));
});

it("bounds simultaneous version reads to sixteen and accepts reordered confirmation", async () => {
  const fake = new FakeS3();
  fake.pageSize = 100;
  for (let i = 0; i < 24; i++) fake.addVersion(key, canonicalJson(record));
  let active = 0;
  let peak = 0;
  let lists = 0;
  const b2: B2WitnessStore = new B2WitnessStore(cfg().b2, { ...runtime, fetch: async req => {
    if (new URL(req.url).searchParams.has("versions")) {
      if (++lists === 2) {
        fake.versions.reverse();
        // A concurrent cache eviction makes a redundant third listing observable.
        b2.resetVersions();
      }
      return fake.fetch(req);
    }
    peak = Math.max(++active, peak);
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    return fake.fetch(req);
  } });
  expect(await b2.getHead()).toEqual(record);
  expect(peak).toBeLessThanOrEqual(16);
  expect(lists).toBe(2);
});

it.each(["NextKeyMarker", "NextVersionIdMarker"])("requires %s on the first truncated page", missing => {
  const marker = missing === "NextKeyMarker" ? "NextVersionIdMarker" : "NextKeyMarker";
  expect(() => parsePage(`<ListVersionsResult><IsTruncated>true</IsTruncated><Version><Key>k</Key><VersionId>v</VersionId></Version><${marker}>x</${marker}></ListVersionsResult>`, true)).toThrow(RecoveryFailClosedError);
});

it("rejects a missing ETag and DOCTYPE in an error body", async () => {
  const log = new R2ObjectStore(cfg().r2, { fetch: async () => new Response("") });
  await expect(log.get("a")).rejects.toBeInstanceOf(InvalidEtagError);
  const missing = new R2ObjectStore(cfg().r2, { fetch: async () =>
    new Response("<!DOCTYPE Error><Error><Code>NoSuchKey</Code></Error>", { status: 404 }) });
  await expect(missing.get("a")).rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it.each(["wrong ID", "wrong bytes"])("does not claim an uncertain create with %s", async kind => {
  const fake = new FakeS3();
  const log = new R2ObjectStore(cfg().r2, { ...runtime, fetch: async req => {
    if (req.method === "GET") return fake.fetch(req);
    await fake.fetch(req);
    if (kind === "wrong ID") fake.writeIds.set("a", "other");
    else fake.r2.get("a")!.body = "different";
    return new Response(null, { status: 503 });
  } });
  await expect(log.putIfAbsent("a", "same")).rejects.toBeInstanceOf(PreconditionFailedError);
});

it("retries If-Match only with the unchanged ETag and write ID", async () => {
  const fake = new FakeS3();
  const ids: (string | null)[] = [];
  const log = new R2ObjectStore(cfg().r2, { ...runtime, fetch: async req => {
    if (req.headers.has("if-match") && ids.push(req.headers.get("x-amz-meta-write-id")) === 1)
      return new Response(null, { status: 503 });
    return fake.fetch(req);
  } });
  const first = await log.putIfAbsent("a", "first");
  await log.putIfMatch("a", "second", first.etag);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
});

it("reports superseded after a lost release ACK and a newer holder", async () => {
  const fake = new FakeS3();
  const log = new R2ObjectStore(cfg().r2, { ...runtime, fetch: async req => {
    const response = await fake.fetch(req);
    if (req.headers.has("if-match")) {
      fake.r2.set("lock", { body: JSON.stringify({ lease_generation: 2, holder_id: "other" }), etag: '"next"' });
      fake.writeIds.set("lock", "other");
      throw new Error();
    }
    return response;
  } });
  const lease = await writeLease(log, "lock", { lease_generation: 1, holder_id: "first" });
  expect(await releaseLease(log, "lock", 1, lease.etag)).toEqual({ status: "superseded", generation: 2 });
});

it("types 409 as a retryable conflict", async () => {
  const log = new R2ObjectStore(cfg().r2, { fetch: async () =>
    new Response("<Error><Code>ConditionalRequestConflict</Code></Error>", { status: 409 }) });
  await expect(log.putIfAbsent("key", "body")).rejects.toMatchObject({ status: 409, retryable: true });
});

it("limits UTF-8 request bytes before any transport", async () => {
  const fake = new FakeS3();
  const client = new S3Client(cfg().b2, { ...runtime, fetch: fake.fetch });
  const result = await client.request("PUT", "a", { body: "λ".repeat(8388609) }).then(() => "accepted", e => e.name);
  expect(result).toBe("StorageSizeError");
  expect(fake.requests).toHaveLength(0);
});

it("hides configuration on inspection and serialization", () => {
  const env = testEnv();
  const config = readStorageConfig(env);
  for (const obj of [config, config.r2, config.b2]) {
    for (const value of [env.CLOUDFLARE_ACCOUNT_ID, env.R2_BUCKET_WAL, env.WITNESS_B_BUCKET, env.R2_ACCESS_KEY_ID, env.WAL_AES_GCM_KEY_HEX])
      expect([JSON.stringify(obj), inspect(obj)].some(s => s.includes(value))).toBe(false);
  }
});

it.each(["prod", "prd", "live", "production", "raptproduction"])("rejects %s in staging", part => {
  for (const name of ["R2_BUCKET_WAL", "WITNESS_B_BUCKET"]) {
    expect(() => readStorageConfig({ ...testEnv(), [name]: part + "-staging" })).toThrow(/mismatch/);
  }
});

it("binds environment and rotates keys by label", () => {
  const env = { ...testEnv(), WAL_AES_GCM_KEY_ID: "old" };
  const body = readStorageConfig(env).cipher.encrypt("data", context);
  const prod = readStorageConfig({ ...env, RAPT_ENVIRONMENT: "production", R2_BUCKET_WAL: "log-production",
    WITNESS_B_BUCKET: "history-production" });
  expect(() => prod.cipher.decrypt(body, context)).toThrow(PayloadDecryptionError);
  const rotated = { ...testEnv(), WAL_AES_GCM_KEY_ID: "new", WAL_AES_GCM_HISTORICAL_KEYS_JSON: JSON.stringify({ old: env.WAL_AES_GCM_KEY_HEX }) };
  const cipher = readStorageConfig(rotated).cipher;
  expect(cipher.decrypt(body, context)).toBe("data");
  expect(JSON.parse(cipher.encrypt("data", context)).kid).toBe("new");
  for (const bad of ["{bad", "[]", '{"old":"bad"}', JSON.stringify({ new: env.WAL_AES_GCM_KEY_HEX })]) {
    expect(() => readStorageConfig({ ...rotated, WAL_AES_GCM_HISTORICAL_KEYS_JSON: bad })).toThrow(/HISTORICAL_KEYS_JSON/);
  }
});

it.each([[1, 16], [12, 4]] as const)("rejects otherwise authentic iv=%i tag=%i envelopes", (ivLen, tagLen) => {
  const bytes = randomBytes(32);
  const iv = randomBytes(ivLen);
  const kid = "current";
  const cipher = readStorageConfig({ ...testEnv(), WAL_AES_GCM_KEY_ID: kid, WAL_AES_GCM_KEY_HEX: bytes.toString("hex") }).cipher;
  const c = createCipheriv("aes-256-gcm", bytes, iv, { authTagLength: tagLen });
  c.setAAD(Buffer.from(JSON.stringify(["staging", kid, context.op_id, context.op_type, context.epoch])));
  const ct = Buffer.concat([c.update("payload"), c.final()]);
  const body = JSON.stringify({ alg: "aes-256-gcm", kid, iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") });
  expect(() => cipher.decrypt(body, context)).toThrow(PayloadDecryptionError);
});

it("keeps the live suite staging-only even with complete production settings", async () => {
  const { requireStaging } = await import("./staging-guard.js");
  expect(() => requireStaging(testEnv(), "disabled")).toThrow(/disabled/);
  expect(() => requireStaging({ ...testEnv(), RAPT_ENVIRONMENT: "production" }, "")).toThrow(/disabled/);
  expect(() => requireStaging(testEnv(), "")).not.toThrow();
  for (const name of ["R2_BUCKET_WAL", "WITNESS_B_BUCKET"]) {
    const env = { ...testEnv(), RAPT_ENVIRONMENT: "production", R2_BUCKET_WAL: "log-production",
      WITNESS_B_BUCKET: "history-production", [name]: "production-staging" };
    expect(() => readStorageConfig(env)).toThrow(/mismatch/);
  }
});

it("does not infer supersession from a higher marker without a holder", async () => {
  const fake = new FakeS3();
  const store = new R2ObjectStore(cfg().r2, { ...runtime, fetch: async req => {
    if (req.method === "PUT") {
      fake.r2.set("lock", { body: JSON.stringify({ generation: 2, nonce: "n", state: "released" }), etag: '"later"' });
      return new Response(null, { status: 503 });
    }
    return fake.fetch(req);
  } });
  await expect(releaseLease(store, "lock", 1, '"old"')).rejects.toMatchObject({ name: "StorageUnavailableError" });
});

it.each(["success", "lost"])("rejects conflicting witness bytes after a %s receipt", async mode => {
  const fake = new FakeS3();
  const store = new B2WitnessStore(cfg().b2, { ...runtime, fetch: async req => {
    const response = await fake.fetch(req);
    if (req.method === "PUT") {
      fake.versions[0]!.body = canonicalJson({ ...record, epoch: 2 });
      if (mode === "lost") return new Response(null, { status: 503 });
    }
    return response;
  } });
  await expect(store.commitHead(record)).rejects.toThrow(/fork/);
});
