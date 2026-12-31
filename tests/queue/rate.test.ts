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
    // Leave enough wait budget to sleep in the handler instead of deferring the job.
    { requestsPerHour: 3600, expireSeconds: 24, seed: 1250, count: 4 },
  ])("spaces every call at $requestsPerHour/h with a $seed ms clock step", async ({ requestsPerHour, expireSeconds, seed, count }) => {
    const schema = "test_" + randomUUID().replaceAll("-", "");
    const db = new Client({ connectionString });
    await db.connect();
    const limit = { concurrency: 1, requestsPerHour };
    const queue = await PostgresPrintQueue.open({ schema, expireSeconds, limits: { prodigi: limit, cardly: limit } });
    try {
      const intervalMs = 3600000 / requestsPerHour;
      const slotsUs: number[] = [];
      const pastSlotMs: number[] = [];
      for (let i = 0; i < count; ++i)
        await queue.enqueue({ orderId: String(i), generation: 1, vendor: "prodigi", type: "print.submit" });
      // Keep PostgreSQL's microsecond precision through the seed and gap calculations.
      const { rows: [clock] } = await db.query("SELECT clock_timestamp()::text AS start");
      if (seed) await db.query(`INSERT INTO ${schema}.vendor_rate (vendor,available_at)
        VALUES ('prodigi', $1::timestamptz + $2 * interval '1 ms')`, [clock.start, seed]);
      await queue.work(async (_, _key, _signal, attempt) => {
        await attempt.beforeRequest();
        // available_at is the next slot. With one worker in this schema, the row
        // cannot advance again until this handler returns.
        const { rows: [rate] } = await db.query(`SELECT
          extract(epoch FROM available_at - $1 * interval '1 ms' - $2::timestamptz) * 1000000 AS slot_us,
          extract(epoch FROM clock_timestamp() - (available_at - $1 * interval '1 ms')) * 1000 AS past_slot_ms
          FROM ${schema}.vendor_rate WHERE vendor = 'prodigi'`, [intervalMs, clock.start]);
        slotsUs.push(Number(rate.slot_us));
        pastSlotMs.push(Number(rate.past_slot_ms));
      });
      await vi.waitFor(() => expect(slotsUs.length).toBe(count), { timeout: 180000, interval: 250 });
      const gapsMs = slotsUs.slice(1).map((slot, i) => (slot - slotsUs[i]!) / 1000);
      expect(Math.min(...gapsMs)).toBeGreaterThanOrEqual(intervalMs);
      expect(slotsUs[0]! / 1000).toBeGreaterThanOrEqual(seed);
      // Allow 5 ms only for timer granularity.
      expect(Math.min(...pastSlotMs)).toBeGreaterThanOrEqual(-5);
    } finally {
      await queue.stop();
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.end();
    }
  }, 190000);
});
