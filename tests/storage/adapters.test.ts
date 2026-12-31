import { describe, expect, it } from "vitest";
import { createStoresFromEnv, readStorageConfig, requiredStorageVariables } from "../../src/config/index.js";
import { PreconditionFailedError, RecoveryFailClosedError } from "../../src/ledger/wal.js";
import { StorageAuthError, StorageUnavailableError, UnsupportedConditionalError } from "../../src/storage/index.js";
import { S3Client } from "../../src/storage/s3.js";
import { fakeStores, FakeS3, runtime, testEnv } from "./fakes.js";

describe("storage configuration and transport", () => {
  it.each(requiredStorageVariables)("names missing %s without values", (name) => {
    expect(() => createStoresFromEnv({ ...testEnv(), [name]: " " })).toThrow(`Missing ${name}`);
  });

  it("rejects malformed configuration before making any request", () => {
    for (const [name, value] of Object.entries({
      WAL_AES_GCM_KEY_HEX: "z".repeat(64), CLOUDFLARE_ACCOUNT_ID: "bad/path",
      WITNESS_B_ENDPOINT: "http://example.invalid", RAPT_STORE_PREFIX: "a/../",
    })) {
      expect(() => createStoresFromEnv({ ...testEnv(), [name]: value })).toThrow(`Invalid ${name}`);
    }
  });

  it("signs path-style conditional requests with an injected time and R2 region", async () => {
    const fake = new FakeS3();
    let valid = false;
    const { logA } = createStoresFromEnv(testEnv(), {
      ...runtime,
      fetch: async (req) => {
        const auth = req.headers.get("authorization") ?? "";
        valid = new URL(req.url).pathname === "/log-staging/nested/abc%20%2B%23" &&
          req.headers.get("x-amz-date") === "20260101T000000Z" &&
          auth.includes("/auto/s3/aws4_request") && auth.includes("if-none-match") && req.redirect === "error";
        return fake.fetch(req);
      },
    });
    await logA.putIfAbsent("nested/abc +#", "body");
    expect(valid).toBe(true);
    await expect(logA.putIfAbsent("../escape", "body")).rejects.toBeInstanceOf(RecoveryFailClosedError);
  });

  it.each([401, 403])("does not retry or expose a provider error on %i", async (status) => {
    let calls = 0;
    const { logA } = createStoresFromEnv(testEnv(), {
      ...runtime, fetch: async () => { calls++; return new Response("sensitive detail", { status }); },
    });
    const err = await logA.get("key").catch((e) => e);
    expect(err).toBeInstanceOf(StorageAuthError);
    expect(err.message).toBe("S3 authorization failed");
    expect(calls).toBe(1);
  });

  it("retries network and 5xx reads with bounded jitter and never replays an ambiguous R2 write", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const { logA } = createStoresFromEnv(testEnv(), {
      ...runtime, sleep: async (ms) => { sleeps.push(ms); },
      fetch: async () => {
        if (++calls % 2) throw new Error("sensitive network detail");
        return new Response(null, { status: 503 });
      },
    });
    await expect(logA.get("key")).rejects.toThrow("S3 unavailable");
    expect(sleeps).toEqual([50, 100]);
    await expect(logA.putIfAbsent("key", "body")).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(calls).toBe(7);
  });

  it("returns 501 for either B2 conditional PUT and leaves no versions behind", async () => {
    const fake = new FakeS3();
    const client = new S3Client(readStorageConfig(testEnv()).b2, { ...runtime, fetch: fake.fetch });
    for (const header of ["If-Match", "If-None-Match"]) {
      await expect(client.request("PUT", "key", { body: "body", headers: { [header]: "*" } }))
        .rejects.toBeInstanceOf(UnsupportedConditionalError);
    }
    expect(fake.conditionalB2Writes).toBe(2);
    expect(fake.versions).toHaveLength(0);
  });

  it.each([
    "<ListBucketResult><IsTruncated>false</IsTruncated>",
    "<ListBucketResult/>",
    "<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>1</KeyCount></ListBucketResult>",
    "<Error/>",
    "<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>a</Key></Contents></ListBucketResult>",
    "<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>a</Key></Contents>" +
      "<NextContinuationToken>loop</NextContinuationToken></ListBucketResult>",
  ])("rejects incomplete or looping XML listings (%#)", async (body) => {
    const { logA } = createStoresFromEnv(testEnv(), { ...runtime, fetch: async () => new Response(body) });
    await expect(logA.list("")).rejects.toBeInstanceOf(RecoveryFailClosedError);
  });
});

describe("R2", () => {
  it("elects one winner out of twelve concurrent creates", async () => {
    const { logA } = fakeStores();
    const key = "decisions/op.json";
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => logA.putIfAbsent(key, String(i))),
    );
    const failures = results.filter((r) => r.status === "rejected");
    expect(failures).toHaveLength(11);
    for (const failure of failures) expect(failure.reason).toBeInstanceOf(PreconditionFailedError);
    expect((await logA.get(key))?.body).toBe(String(results.findIndex((r) => r.status === "fulfilled")));
  });

  it("updates and releases a lease only at the current ETag", async () => {
    const { logA } = fakeStores();
    const key = "locks/shell-mutation.json";
    expect(await logA.get(key)).toBeNull();
    const first = await logA.putIfAbsent(key, "a");
    const second = await logA.putIfMatch(key, "b", first.etag);
    await expect(logA.putIfMatch(key, "c", first.etag)).rejects.toBeInstanceOf(PreconditionFailedError);
    await expect(logA.deleteIfMatch(key, first.etag)).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(await logA.get(key)).toEqual(second);
    await logA.deleteIfMatch(key, second.etag);
    expect(await logA.get(key)).toBeNull();
  });

  it("paginates, round-trips escaped keys and isolates the configured prefix", async () => {
    const { logA, fake } = fakeStores("run+/");
    const keys = ["a&b", "ab", "ac", "ad", "ae", "af", "ag"];
    fake.r2.set("another", { body: "", etag: '"other"' });
    for (const key of keys) await logA.putIfAbsent(key, "");
    expect(await logA.list("a")).toEqual(keys);
    expect(fake.requests.filter((r) => r.method === "GET")).toHaveLength(4);
  });
});

it.each(["staging", "production"])("requires signed %s recovery and reports only setting names", environment => {
  const env = { ...testEnv(), RAPT_ENVIRONMENT: environment, R2_BUCKET_WAL: "log-" + environment,
    WITNESS_B_BUCKET: "history-" + environment, WAL_CHECKPOINT_LEDGER_ID: undefined, WAL_CHECKPOINT_PUBLIC_KEY_PEM: undefined };
  expect(() => createStoresFromEnv(env)).toThrow(/^Missing WAL_CHECKPOINT_LEDGER_ID and WAL_CHECKPOINT_PUBLIC_KEY_PEM$/);
  expect(() => readStorageConfig({ ...env, WAL_CHECKPOINT_LEDGER_ID: "fixture" }))
    .toThrow(/^Missing WAL_CHECKPOINT_PUBLIC_KEY_PEM$/);
});

it("permits unsigned recovery only for an explicitly local namespace", () => {
  const env = { ...testEnv(), RAPT_ENVIRONMENT: "local", R2_BUCKET_WAL: "log-local", WITNESS_B_BUCKET: "history-local",
    WAL_CHECKPOINT_LEDGER_ID: undefined, WAL_CHECKPOINT_PUBLIC_KEY_PEM: undefined };
  expect(createStoresFromEnv(env).checkpoints).toBeUndefined();
  expect(() => readStorageConfig({ ...env, R2_BUCKET_WAL: "log-local-staging" })).toThrow(/mismatch/);
  expect(() => readStorageConfig({ ...env, WITNESS_B_BUCKET: "history-production-local" })).toThrow(/mismatch/);
  expect(() => readStorageConfig({ ...env, WAL_CHECKPOINT_LEDGER_ID: "partial" })).toThrow(/PUBLIC_KEY_PEM/);
});

it.each(["staging", "production"])("rejects a local bucket component in %s", environment => {
  const env = { ...testEnv(), RAPT_ENVIRONMENT: environment, R2_BUCKET_WAL: "log-" + environment,
    WITNESS_B_BUCKET: "history-" + environment };
  for (const name of ["R2_BUCKET_WAL", "WITNESS_B_BUCKET"] as const) {
    expect(() => readStorageConfig({ ...env, [name]: env[name] + "-local" })).toThrow(/mismatch/);
  }
});
