import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { PostgresPrintQueue } from "../../src/queue/index.js";

const connectionString = process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL;
if (!connectionString) console.warn("Skipping vendor spacing tests because no Postgres URL is set");

describe.skipIf(!connectionString)("vendor rate reservations", () => {
  it.concurrent.each([
    { requestsPerHour: 100, expireSeconds: 300, seed: 0, count: 5 },
    { requestsPerHour: 700, expireSeconds: 60, seed: 0, count: 5 },
    { requestsPerHour: 2400, expireSeconds: 16, seed: 1800, count: 4 },
  ])("spaces every call at $requestsPerHour/h with a $seed ms clock step", async ({ requestsPerHour, expireSeconds, seed, count }) => {
    const schema = "test_" + randomUUID().replaceAll("-", "");
    const db = new Client({ connectionString });
    await db.connect();
    const limit = { concurrency: 1, requestsPerHour };
    const queue = await PostgresPrintQueue.open({ schema, expireSeconds, limits: { prodigi: limit, cardly: limit } });
    try {
      const calls: number[] = [];
      for (let i = 0; i < count; ++i)
        await queue.enqueue({ orderId: String(i), generation: 1, vendor: "prodigi", type: "print.submit" });
      if (seed) await db.query(`INSERT INTO ${schema}.vendor_rate (vendor,available_at)
        VALUES ('prodigi',clock_timestamp()+$1*interval '1 ms')`, [seed]);
      const start = performance.now();
      await queue.work(async (_, _key, _signal, attempt) => {
        await attempt.beforeRequest();
        calls.push(performance.now());
      });
      await vi.waitFor(() => expect(calls.length).toBe(count), { timeout: 180000, interval: 250 });
      const gaps = calls.slice(1).map((t, i) => t - calls[i]!);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(3600000 / requestsPerHour);
      expect(calls[0]! - start).toBeGreaterThanOrEqual(seed);
    } finally {
      await queue.stop();
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.end();
    }
  }, 190000);
});
