import type { StorageEnvironment } from "../../src/config/index.js";
import type { S3Client } from "../../src/storage/s3.js";

export function requireStaging(env: StorageEnvironment, disabled: string) {
  if (disabled || env.RAPT_ENVIRONMENT !== "staging") throw new Error("Staging suite disabled");
}

/** Removes everything under the prefix of `client`. Looks again and repeats, as the client never repeats a DELETE itself. */
export async function cleanup(client: S3Client, versions: boolean, wait = (ms: number) => new Promise((done) => setTimeout(done, ms))) {
  for (let round = 0; round < 4; round++) {
    if (round) await wait(1000 * 2 ** round);
    const items = await client.list("", versions);
    if (!items.length) return;
    for (let i = 0; i < items.length; i += 20) {
      await Promise.allSettled(items.slice(i, i + 20).map(async ({ key, versionId }) => {
        if (!versions || versionId) await client.request("DELETE", key, { query: versionId ? { versionId } : {} });
      }));
    }
  }
  if ((await client.list("", versions)).length) throw new Error("Staging cleanup failed");
}
