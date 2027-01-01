import type { StorageEnvironment } from "../../src/config/index.js";
import { S3Client, type S3Options, type StorageRuntime } from "../../src/storage/s3.js";

export function requireStaging(env: StorageEnvironment, disabled: string) {
  if (disabled || env.RAPT_ENVIRONMENT !== "staging") throw new Error("Staging suite disabled");
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Removes everything under the prefix of `target`, never a whole bucket. Repeats, as the client never repeats a DELETE itself. */
export async function cleanup(target: S3Options, versions: boolean, runtime?: StorageRuntime, wait: (ms: number) => Promise<unknown> = pause) {
  if (!target.prefix?.endsWith("/")) throw new Error("Cleanup needs a prefix of its own");
  const client = new S3Client(target, runtime);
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
