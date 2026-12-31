import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { B2WitnessStore, R2ObjectStore } from "../../../src/storage/index.js";
import { readStorageConfig, requiredStorageVariables } from "../../../src/config/index.js";
import { canonicalJson, PreconditionFailedError, sha256Hex } from "../../../src/ledger/wal.js";
import { requireStaging } from "../staging-guard.js";
import { S3Client } from "../../../src/storage/s3.js";

const reason = process.env.RAPT_LIVE_STAGING !== "1"
  ? "requires RAPT_LIVE_STAGING=1"
  : requiredStorageVariables.some((name) => !process.env[name]?.trim())
    ? "required staging variables missing"
    : "";
if (reason) console.info(`Skipping live storage tests — ${reason}`);

function stagingRun() {
  requireStaging(process.env, reason);
  const env = {
    ...process.env,
    RAPT_STORE_PREFIX: (process.env.RAPT_STORE_PREFIX ?? "") + `storage-drill/${randomUUID()}/`,
  };
  const { r2, b2 } = readStorageConfig(env);
  return { r2, b2, logA: new R2ObjectStore({ ...r2, maxKeys: 2 }), witnessB: new B2WitnessStore({ ...b2, maxKeys: 2 }) };
}

async function cleanup(client: S3Client, versions: boolean) {
  const items = await client.list("", versions);
  const results = await Promise.allSettled(items.map(({ key, versionId }) => {
    if (versions && !versionId) throw new Error("Missing cleanup version");
    return client.request("DELETE", key, { query: versionId ? { versionId } : {} });
  }));
  const remaining = await client.list("", versions);
  if (remaining.length || results.some((r) => r.status === "rejected")) throw new Error("Staging cleanup failed");
}

describe.skipIf(!!reason)("opt-in staging storage", () => {
  it("enforces R2 conditional creates, replacements and deletes", async () => {
    const { logA, r2 } = stagingRun();
    const key = "locks/shell-mutation.json";
    try {
      const large = "compressible text ".repeat(512);
      const first = await logA.putIfAbsent(key, large);
      expect(await logA.get(key)).toEqual(first);
      await expect(logA.putIfAbsent(key, "b")).rejects.toBeInstanceOf(PreconditionFailedError);
      const current = await logA.putIfMatch(key, "b", first.etag);
      await expect(logA.putIfMatch(key, "c", first.etag)).rejects.toBeInstanceOf(PreconditionFailedError);
      await expect(logA.deleteIfMatch(key, first.etag)).rejects.toBeInstanceOf(PreconditionFailedError);
      expect((await logA.get(key))?.body).toBe("b");
      await logA.putIfAbsent("locks/a", "a");
      await logA.putIfAbsent("locks/b", "b");
      expect(await logA.list("locks/")).toEqual(["locks/a", "locks/b", key]);
      await logA.deleteIfMatch(key, current.etag);
      expect(await logA.get(key)).toBeNull();
    } finally {
      await cleanup(new S3Client(r2), false);
    }
  }, 120_000);

  it("verifies identical B2 versions and rejects a fork hidden behind a later duplicate", async () => {
    const { witnessB, b2 } = stagingRun();
    const client = new S3Client(b2);
    const key = "witness/00000000000000000001.json";
    const record = { seq: 1, epoch: 1, updated_at: new Date().toISOString(), head_hash: sha256Hex("drill") };
    try {
      const body = "compressible text ".repeat(512);
      const large = await client.request("PUT", "large", { body });
      const versionId = large.headers.get("x-amz-version-id");
      if (!versionId) throw new Error("Missing staging version");
      expect((await client.request("GET", "large", { query: { versionId } })).body).toBe(body);
      await witnessB.commitHead(record);
      await client.request("PUT", key, { body: canonicalJson(record) });
      expect(await witnessB.getHead()).toEqual(record);
      await client.request("PUT", key, { body: canonicalJson({ ...record, epoch: 2 }) });
      await client.request("PUT", key, { body: canonicalJson(record) });
      await expect(witnessB.getHead()).rejects.toThrow(/fork/);
    } finally {
      await cleanup(client, true);
    }
  }, 120_000);
});
