import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { FakeS3, runtime, testEnv } from "../storage/fakes.js";
import { measureCards } from "./costs.js";

const pair = generateKeyPairSync("ed25519");
const env = {
  ...testEnv(), WAL_CHECKPOINT_PUBLIC_KEY_PEM: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  WAL_CHECKPOINT_PRIVATE_KEY_PEM: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

it("measures what the gate asks for, and finds every record again", async () => {
  const limits = JSON.parse(readFileSync("docs/ops/ledger-thresholds.json", "utf8"));
  const fake = new FakeS3();
  const costs = await measureCards(env, limits.minimum.cards, { ...runtime, fetch: fake.fetch });
  expect(Object.keys(costs).sort()).toEqual(Object.keys({ ...limits.minimum, ...limits.maximum }).sort());
  // Two for each card and for the batch, one for the withdrawal and one for the deletion, all in place before the checkpoint.
  expect(costs).toMatchObject({ cards: 40, records: 84 });
  for (const ms of Object.values(costs)) expect(ms).toBeGreaterThan(0);
});

it("fails if the ledger lost something", async () => {
  const fake = new FakeS3();
  const lossy = async (request: Request) => {
    // Once the last entry is there, the log forgets a card in the middle.
    if (new URL(request.url).pathname.includes("checkpoint")) {
      for (const key of fake.r2.keys()) if (/0{10,}4\.json$/.test(key)) fake.r2.delete(key);
    }
    return fake.fetch(request);
  };
  await expect(measureCards(env, 3, { ...runtime, fetch: lossy })).rejects.toThrow("Sequence gap in Log A");
});
