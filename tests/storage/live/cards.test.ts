import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readStorageConfig, requiredStorageVariables } from "../../../src/config/index.js";
import { S3Client } from "../../../src/storage/s3.js";
import { measureCards } from "../../cards/costs.js";
import { cleanup, requireStaging } from "../staging-guard.js";

const disabled = process.env.RAPT_LIVE_STAGING !== "1" || requiredStorageVariables.some((name) => !process.env[name]?.trim())
  ? "disabled" : "";

it.skipIf(!!disabled)("records cards, a withdrawal, a deletion and a checkpoint on staging storage", async () => {
  requireStaging(process.env, disabled);
  const env = { ...process.env, RAPT_STORE_PREFIX: (process.env.RAPT_STORE_PREFIX ?? "") + `card-costs/${randomUUID()}/` };
  const { r2, b2 } = readStorageConfig(env);
  try {
    const { minimum } = JSON.parse(readFileSync("docs/ops/ledger-thresholds.json", "utf8"));
    const costs = await measureCards(env, minimum.cards);
    expect(costs.cards).toBe(minimum.cards);
    // The gate checks the numbers, and fails without them.
    if (process.env.RAPT_LEDGER_METRICS_FILE) writeFileSync(process.env.RAPT_LEDGER_METRICS_FILE, JSON.stringify(costs), { flag: "wx" });
  } finally {
    const cleaned = await Promise.allSettled([cleanup(new S3Client(r2), false), cleanup(new S3Client(b2), true)]);
    if (cleaned.some(({ status }) => status === "rejected")) throw new Error("Staging cleanup failed");
  }
}, 900_000);
