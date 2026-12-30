import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgresPrintQueue, type PrintTask, printKey } from "../../src/queue/index.js";

const url = process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL;
const task: PrintTask = { type: "print.submit", orderId: "sample", generation: 1, vendor: "prodigi" };
const limits = { prodigi: { concurrency: 6, requestsPerHour: 36_000_000 } };
const queues: PostgresPrintQueue[] = [];
let schema: string;
async function open(options = {}) {
  const q = await PostgresPrintQueue.open({ schema, limits, ...options });
  queues.push(q);
  return q;
}
function freshSchema() {
  schema = "test_" + randomUUID().replaceAll("-", "");
}
const wait = { timeout: 30000, interval: 100 };
if (!url) console.warn("Skipping print Postgres integration and burst tests: DATABASE_URL is unset");
describe.skipIf(!url)("pg-boss print queue", () => {
  afterEach(async () => {
    await Promise.all(queues.splice(0).map(q => q.stop()));
    const admin = new Client({ connectionString: url });
    await admin.connect();
    try {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  it("drains 1500 orders exactly once at the vendor after SIGKILL and redelivery", async () => {
    freshSchema();
    const q = await open({ expireSeconds: 3 });
    const jobs = Array.from({ length: 1500 }, (_, i) => ({ ...task, orderId: String(i) }));
    const mixed = jobs.flatMap((j, i) => i % 3 ? [j] : [j, j]);
    const results = await Promise.all(mixed.map(j => q.enqueue(j)));
    expect(results.filter(Boolean)).toHaveLength(1500);

    const orders = new Map<string, string>();
    const attempts: string[] = [];
    function submit(orderId: string, key: string) {
      attempts.push(orderId);
      if (!orders.has(key)) orders.set(key, orderId);
    }
    const child = fork(new URL("./crash-worker.mjs", import.meta.url), [schema], { execArgv: [] });
    try {
      const [claimed] = await once(child, "message", { signal: AbortSignal.timeout(10000) });
      submit(claimed.orderId, claimed.key);
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    } finally {
      if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    }
    const second = await open();
    for (const worker of [q, second]) {
      await worker.work(async (job, key) => submit(job.orderId, key));
    }
    await vi.waitFor(async () => {
      expect(await q.stats()).toMatchObject({ active: 0, pending: 0, dead: 0 });
    }, wait);
    expect(attempts.filter(id => id === attempts[0])).toHaveLength(2);
    expect(orders).toEqual(new Map(jobs.map(j => [printKey(j), j.orderId])));
    expect(await q.enqueue(jobs[0]!)).toBe(false);
    expect(await q.enqueue({ ...jobs[0]!, generation: 2 })).toBe(true);
  }, 60000);

  it("cancels scheduled jobs, repeats polls atomically and dead-letters failures", async () => {
    freshSchema();
    const q = await open({ retryLimit: 1 });
    expect(await q.schedule(task, new Date(Date.now() + 60000))).toBe(true);
    expect(await q.cancel(task)).toBe(true);
    expect(await q.cancel(task)).toBe(false);
    let polls = 0, failures = 0;
    await q.enqueue({ ...task, type: "print.reconcile" });
    await q.enqueue({ ...task, type: "print.cancel" });
    await q.work(async job => {
      if (job.type === "print.cancel") {
        failures++;
        throw new Error("simulated");
      }
      if (++polls === 1) return new Date(Date.now() + 100);
    });
    await vi.waitFor(async () => {
      expect(await q.stats()).toMatchObject({ pending: 0, active: 0, dead: 1 });
    }, wait);
    expect([polls, failures]).toEqual([2, 2]);
  }, 35000);

  it("shares vendor limits across processes and respects Retry-After", async () => {
    freshSchema();
    const options = { limits: {
      prodigi: { concurrency: 1, requestsPerHour: 36000 },
      cardly: { concurrency: 1, requestsPerHour: 36000 },
    } };
    const first = await open(options);
    const second = await open(options);
    const calls = { prodigi: [] as number[], cardly: [] as number[] };
    const active = { prodigi: 0, cardly: 0 };
    let peak = 0;
    const attempts: number[] = [];
    for (const vendor of ["prodigi", "cardly"] as const) {
      for (const generation of [1, 2, 3]) await first.enqueue({ ...task, vendor, generation, orderId: vendor });
    }
    for (const q of [first, second]) {
      await q.work(async ({ vendor, generation }) => {
        calls[vendor].push(Date.now());
        peak = Math.max(peak, ++active[vendor]);
        await new Promise(resolve => setTimeout(resolve, 50));
        active[vendor]--;
        if (vendor === "prodigi" && generation === 1 && attempts.push(Date.now()) === 1)
          throw Object.assign(new Error("rate limited"), { retryAfterMs: 4300 });
      });
    }
    await vi.waitFor(async () => {
      expect(await first.stats()).toMatchObject({ active: 0, pending: 0, dead: 0 });
    }, wait);
    expect(peak).toBe(1);
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(4250);
    expect(calls.cardly[2]! - calls.cardly[0]!).toBeGreaterThanOrEqual(180);
  }, 35000);

  it("waits for running handlers during shutdown and refuses active cancellation", async () => {
    freshSchema();
    const q = await open();
    const gate = Promise.withResolvers<void>();
    let finished = false;
    await q.enqueue(task);
    await q.work(async () => { await gate.promise; finished = true; });
    await vi.waitFor(async () => expect((await q.stats()).active).toBe(1));
    expect(await q.cancel(task)).toBe(false);
    const stop = q.stop();
    gate.resolve();
    await stop;
    queues.pop();
    expect(finished).toBe(true);
    expect((await (await open()).stats()).active).toBe(0);
  });
});
