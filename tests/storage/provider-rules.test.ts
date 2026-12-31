import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { createStoresFromEnv, readStorageConfig } from "../../src/config/index.js";
import { acquireReconcileLock, releasedGeneration, releaseLease } from "../../src/ledger/lease.js";
import {
  AesGcmPayloadCipher,
  InMemoryObjectStore,
  InMemoryWitnessStore,
  canonicalJson,
  sha256Hex,
  StorageUnavailableError,
} from "../../src/ledger/wal.js";
import { checkSize, MAX_OBJECT_BYTES } from "../../src/ledger/errors.js";
import { LedgerCache } from "../../src/ledger/cache.js";
import { B2WitnessStore, R2ObjectStore } from "../../src/storage/index.js";
import { parsePage } from "../../src/storage/listing.js";
import { FakeS3, runtime, testEnv } from "./fakes.js";

const target = { bucket: "store", endpoint: "https://s3.invalid", region: "auto", accessKeyId: "fixture", secretAccessKey: "fixture" };
const cfg = () => readStorageConfig(testEnv());
const wkey = "witness/00000000000000000001.json";
const record = { seq: 1, epoch: 1, head_hash: sha256Hex("1"), updated_at: runtime.now().toISOString() };
const r2 = (res: () => Response) => new R2ObjectStore(cfg().r2, { ...runtime, fetch: async () => res() });
const err = (status: number, code: string) => new Response(`<Error><Code>${code}</Code></Error>`, { status });
const ctx = { op_id: "a", op_type: "X", epoch: 1 };

it("rejects a missing DELETE target", async () => {
  await expect(r2(() => err(404, "NoSuchKey")).deleteIfMatch("k", '"e"')).rejects.toThrow(/404/);
});
it("rejects a partial object response", async () => {
  await expect(r2(() => new Response("part", { status: 206, headers: { etag: '"e"' } })).get("k")).rejects.toThrow(
    /206/,
  );
});
it("rejects invalid UTF-8", async () => {
  await expect(
    r2(() => new Response(new Uint8Array([0xff, 0x41]), { headers: { etag: '"e"' } })).get("k"),
  ).rejects.toThrow(/encoding/);
});
it("preserves the UTF-8 byte order mark", async () => {
  expect((await r2(() => new Response("\ufeffx", { headers: { etag: '"e"' } })).get("k"))!.body).toBe("\ufeffx");
});
it("accepts an object exactly at the response cap", async () => {
  expect(
    (await r2(() => new Response("x".repeat(MAX_OBJECT_BYTES), { headers: { "content-length": String(MAX_OBJECT_BYTES), etag: '"e"' } })).get("k"))!.body.length,
  ).toBe(MAX_OBJECT_BYTES);
});
it("rejects delimiters in bucket names", () => {
  expect(() => new R2ObjectStore({ ...target, bucket: "a?b" })).toThrow();
});
it("requires HTTPS", () => {
  expect(() => new R2ObjectStore({ ...target, endpoint: "http://a.invalid" })).toThrow();
});
it("rejects a null listed version ID", async () => {
  const f = new FakeS3();
  f.addVersion(wkey, canonicalJson(record));
  f.versions[0]!.id = "null";
  await expect(new B2WitnessStore(cfg().b2, { ...runtime, fetch: f.fetch }).getHead()).rejects.toThrow(
    /Invalid Witness B version/,
  );
});
it("rejects a hidden version on pinned read", async () => {
  const f = new FakeS3();
  f.addVersion(wkey, canonicalJson(record));
  const s = new B2WitnessStore(cfg().b2, {
    ...runtime,
    fetch: async (r) => {
      const x = await f.fetch(r);
      if (r.url.includes("versionId")) x.headers.set("x-amz-delete-marker", "true");
      return x;
    },
  });
  await expect(s.getHead()).rejects.toThrow(/hidden/);
});
it("rejects a null version receipt", async () => {
  const f = new FakeS3();
  const s = new B2WitnessStore(cfg().b2, {
    ...runtime,
    fetch: async (r) => {
      const x = await f.fetch(r);
      if (r.method === "PUT") x.headers.set("x-amz-version-id", "null");
      return x;
    },
  });
  await expect(s.commitHead(record)).rejects.toThrow(/missing version ID/);
});
it("detects versions lost between inventory passes", async () => {
  const f = new FakeS3();
  f.pageSize = 100;
  f.addVersion(wkey, canonicalJson(record));
  f.addVersion(wkey, canonicalJson(record));
  let lists = 0;
  const s = new B2WitnessStore(cfg().b2, {
    ...runtime,
    fetch: async (r) => {
      if (new URL(r.url).searchParams.has("versions") && ++lists === 2) f.versions.pop();
      return f.fetch(r);
    },
  });
  await expect(s.getHead()).rejects.toThrow(/disappeared/);
});
const page = (x: string) => () => parsePage(`<ListBucketResult>${x}</ListBucketResult>`, false);
it("rejects repeated pagination fields", () => {
  expect(page("<IsTruncated>true</IsTruncated><IsTruncated>false</IsTruncated>")).toThrow();
});
it("rejects empty truncated pages", () => {
  expect(page("<IsTruncated>true</IsTruncated><NextContinuationToken>t</NextContinuationToken>")).toThrow();
});
it("rejects delimited listings", () => {
  expect(page("<IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>log/</Prefix></CommonPrefixes>")).toThrow();
});
it("requires an explicit environment marker in both buckets", () => {
  for (const environment of ["staging", "production"])
    expect(() =>
      readStorageConfig({
        ...testEnv(),
        RAPT_ENVIRONMENT: environment,
        R2_BUCKET_WAL: "log",
        WITNESS_B_BUCKET: "history",
      }),
    ).toThrow(/mismatch/);
});
it("requires a bare witness origin", () => {
  expect(() => readStorageConfig({ ...testEnv(), WITNESS_B_ENDPOINT: "https://w.invalid/path" })).toThrow(
    /WITNESS_B_ENDPOINT/,
  );
});
it("authenticates the key label even for identical key material", () => {
  const k = randomBytes(32);
  const c = new AesGcmPayloadCipher(
    new Map([
      ["a", k],
      ["b", k],
    ]),
    "staging",
    "a",
  );
  const e = JSON.parse(c.encrypt("x", ctx));
  expect(() => c.decrypt(JSON.stringify({ ...e, kid: "b" }), ctx)).toThrow();
});
it("rejects the wrong envelope algorithm", () => {
  const c = new AesGcmPayloadCipher(randomBytes(32), "staging");
  const e = JSON.parse(c.encrypt("x", ctx));
  expect(() => c.decrypt(JSON.stringify({ ...e, alg: "none" }), ctx)).toThrow();
});
it("uses a fresh nonce for each encryption", () => {
  const c = new AesGcmPayloadCipher(randomBytes(32), "staging");
  expect(new Set(Array.from({ length: 50 }, () => JSON.parse(c.encrypt("x", ctx)).iv)).size).toBe(50);
});
const cacheOver = (get: () => { body: string; etag: string }) => {
  const log = new InMemoryObjectStore();
  log.get = async () => get();
  return new LedgerCache(log, new InMemoryWitnessStore());
};
it("refreshes a cached object after its ETag changes", async () => {
  const c = cacheOver(() => ({ body: "new", etag: "2" }));
  c.remember("k", { body: "old", etag: "1" });
  expect((await c.read({ key: "k", etag: "2" })).body).toBe("new");
});
it("rejects a changed ETag between list and get", async () => {
  await expect(cacheOver(() => ({ body: "new", etag: "2" })).read({ key: "k", etag: "1" })).rejects.toThrow(
    /changed/,
  );
});
it("matches checkpoint proposal and commit operation IDs", async () => {
  const hash = "a".repeat(64);
  const store = Object.assign(new InMemoryObjectStore(), { listObjects: async () => [] });
  await store.putIfAbsent(`checkpoints/0000000000000002-${hash}.json`, "bundle");
  const witness = Object.assign(new InMemoryWitnessStore(), { primeVersions() {}, resetVersions() {} });
  const cache = new LedgerCache(store, witness);
  await cache.prime({ encrypt: () => "", decrypt: () => JSON.stringify({ objects: [], versions: [] }) });
  const common = { epoch: 1, ts: record.updated_at, prev_hash: hash, entry_hash: hash };
  for (const op_id of ["x", "y"]) {
    expect(
      cache.verifyAnchor(
        [
          { ...common, seq: 1, kind: "PROPOSE", op_id, op_type: "BASELINE_CHECKPOINT" },
          { ...common, seq: 2, kind: "COMMIT", ref_seq: 1, op_id: "x" },
        ],
        [record, { ...record, seq: 2, head_hash: hash }],
      ),
    ).toBe(op_id === "x");
  }
});
it("requires a holder before treating an ambiguous release as superseded", async () => {
  const store = new InMemoryObjectStore();
  await store.putIfAbsent("k", JSON.stringify({ generation: 2 }));
  store.putIfMatch = async () => {
    throw new StorageUnavailableError("x");
  };
  await expect(releaseLease(store, "k", 1, '"0"')).rejects.toThrow(StorageUnavailableError);
});
it("increments reconcile generations after each release", async () => {
  const store = new InMemoryObjectStore();
  for (const generation of [1, 2, 3]) {
    const lock = await acquireReconcileLock(store, runtime.now);
    expect(JSON.parse((await store.get("locks/wal-reconcile.json"))!.body).generation).toBe(generation);
    await lock.release();
  }
});
it("allows takeover at the exact expiry", async () => {
  const store = new InMemoryObjectStore();
  await store.putIfAbsent(
    "locks/wal-reconcile.json",
    JSON.stringify({ generation: 1, holder_id: "h", expires_at: runtime.now().toISOString() }),
  );
  await acquireReconcileLock(store, runtime.now);
});
it("rejects work at the exact lease expiry", async () => {
  let t = runtime.now().getTime();
  const l = await acquireReconcileLock(new InMemoryObjectStore(), () => new Date(t));
  t += 300_000;
  expect(() => l.check()).toThrow(/expired/);
});
it("rejects unexpected released marker fields", () => {
  expect(() =>
    releasedGeneration(JSON.stringify({ state: "released", generation: 1, nonce: "n", holder_id: "h" })),
  ).toThrow();
});
it("accepts an object exactly at the request cap", () => {
  checkSize("x".repeat(MAX_OBJECT_BYTES));
});

// Same-operation retry after a possibly stored PUT.
for (const second of [409, 403, 501])
  it("resolves a late write after retry status " + second, async () => {
    const f = new FakeS3();
    let puts = 0;
    let late: Request | undefined;
    const s = createStoresFromEnv(testEnv(), {
      ...runtime,
      fetch: async (r) => {
        if (r.method === "PUT") {
          if (++puts === 1) {
            late = r.clone();
            return err(503, "SlowDown");
          }
          await f.fetch(late!);
          return err(second, second === 409 ? "ConditionalRequestConflict" : "X");
        }
        return f.fetch(r);
      },
    });
    expect((await s.logA.putIfAbsent("log/seq-000000000001.json", "body")).body).toBe("body");
  });
it("retries the first conditional request conflict once", async () => {
  const f = new FakeS3();
  let puts = 0;
  const s = createStoresFromEnv(testEnv(), {
    ...runtime,
    fetch: async (r) => (r.method === "PUT" && ++puts === 1 ? err(409, "ConditionalRequestConflict") : f.fetch(r)),
  });
  expect((await s.logA.putIfAbsent("k", "body")).body).toBe("body");
});

it.each(["raptprod", "rapt-prod1", "rapt-prd2", "raptlive", "rapt-preprod"])(
  "refuses %s in staging bucket parts",
  (name) => {
    for (const field of ["R2_BUCKET_WAL", "WITNESS_B_BUCKET"]) {
      expect(() => readStorageConfig({ ...testEnv(), [field]: name + "-staging" })).toThrow(/mismatch/);
    }
  },
);

it("accepts staging suffixes and treats empty optional key settings as unset", () => {
  const { cipher } = readStorageConfig({
    ...testEnv(),
    WAL_AES_GCM_KEY_ID: "",
    WAL_AES_GCM_HISTORICAL_KEYS_JSON: "",
    R2_BUCKET_WAL: "log-staging-abcdef",
    WITNESS_B_BUCKET: "history-staging-0123456789",
  });
  expect(JSON.parse(cipher.encrypt("data", ctx)).kid).toBe("default");
});
