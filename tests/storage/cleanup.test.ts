import { expect, it } from "vitest";
import { readStorageConfig } from "../../src/config/index.js";
import { S3Client } from "../../src/storage/s3.js";
import { FakeS3, runtime, testEnv } from "./fakes.js";
import { cleanup } from "./staging-guard.js";

async function stored(prefix: string, refuse: (deletes: number) => boolean) {
  const fake = new FakeS3();
  let deletes = 0;
  const at = {
    ...runtime, fetch: async (request: Request) =>
      request.method === "DELETE" && refuse(++deletes) ? new Response("", { status: 503 }) : fake.fetch(request),
  };
  const all = readStorageConfig(testEnv());
  const own = readStorageConfig({ ...testEnv(), RAPT_STORE_PREFIX: prefix });
  const stores = [[own.r2, all.r2, false], [own.b2, all.b2, true]] as const;
  for (const [, everything] of stores) {
    for (let n = 0; n < 25; n++) await new S3Client(everything, at).request("PUT", `mine/${n}`, { body: "x" });
    await new S3Client(everything, at).request("PUT", "other/1", { body: "x" });
  }
  return stores.map(([target, everything, versions]) => ({
    target, versions, at, keys: async () => (await new S3Client(everything, at).list("", versions)).map(({ key }) => key),
  }));
}
const waits: number[] = [];
const wait = async (ms: number) => { waits.push(ms); };

it("repeats a delete that the storage refused, and leaves other prefixes alone", async () => {
  for (const { target, versions, at, keys } of await stored("mine/", (n) => n % 5 === 0)) {
    await cleanup(target, versions, at, wait);
    expect(await keys()).toEqual(["other/1"]);
  }
});

it("fails after four rounds if something is left", async () => {
  for (const { target, versions, at } of await stored("mine/", () => true)) {
    waits.length = 0;
    await expect(cleanup(target, versions, at, wait)).rejects.toThrow("Staging cleanup failed");
    expect(waits).toEqual([2000, 4000, 8000]);
  }
});

it.each(["", "mine"])("removes nothing without a prefix of its own — %j", async (prefix) => {
  for (const { target, versions, at, keys } of await stored(prefix, () => false)) {
    await expect(cleanup(target, versions, at, wait)).rejects.toThrow("prefix of its own");
    expect(await keys()).toHaveLength(26);
  }
});
