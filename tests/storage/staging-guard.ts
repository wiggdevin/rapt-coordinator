import type { StorageEnvironment } from "../../src/config/index.js";
import type { S3Client } from "../../src/storage/s3.js";

export function requireStaging(env: StorageEnvironment, disabled: string) {
  if (disabled || env.RAPT_ENVIRONMENT !== "staging") throw new Error("Staging suite disabled");
}

/** Removes everything under the prefix of `client`, and looks again. */
export async function cleanup(client: S3Client, versions: boolean) {
  const items = await client.list("", versions);
  const results: PromiseSettledResult<unknown>[] = [];
  for (let i = 0; i < items.length; i += 20) {
    results.push(...await Promise.allSettled(items.slice(i, i + 20).map(async ({ key, versionId }) => {
      if (versions && !versionId) throw new Error("Missing cleanup version");
      return client.request("DELETE", key, { query: versionId ? { versionId } : {} });
    })));
  }
  const remaining = await client.list("", versions);
  if (remaining.length || results.some((r) => r.status === "rejected")) throw new Error("Staging cleanup failed");
}
