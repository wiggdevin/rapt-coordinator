import { expect, it } from "vitest";
import { readStorageConfig } from "../../src/config/index.js";
import { S3Client } from "../../src/storage/s3.js";
import { FakeS3, runtime, testEnv } from "./fakes.js";
import { cleanup } from "./staging-guard.js";

async function stored(refuse: (deletes: number) => boolean) {
  const fake = new FakeS3();
  let deletes = 0;
  const fetch = async (request: Request) =>
    request.method === "DELETE" && refuse(++deletes) ? new Response("", { status: 503 }) : fake.fetch(request);
  const { r2, b2 } = readStorageConfig(testEnv());
  const at = { ...runtime, fetch };
  for (const config of [r2, b2]) for (let n = 0; n < 25; n++) await new S3Client(config, at).request("PUT", `a/${n}`, { body: "x" });
  return [[new S3Client(r2, at), false], [new S3Client(b2, at), true]] as const;
}
const waits: number[] = [];
const wait = async (ms: number) => { waits.push(ms); };

it("repeats a delete that the storage refused, in both stores", async () => {
  for (const [client, versions] of await stored((n) => n % 5 === 0)) {
    await cleanup(client, versions, wait);
    expect(await client.list("", versions)).toEqual([]);
  }
});

it("fails after four rounds if something is left", async () => {
  for (const [client, versions] of await stored(() => true)) {
    waits.length = 0;
    await expect(cleanup(client, versions, wait)).rejects.toThrow("Staging cleanup failed");
    expect(waits).toEqual([2000, 4000, 8000]);
  }
});
