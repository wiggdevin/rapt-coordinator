import { createServer } from "node:http";
import { worker } from "./vendor.js";
import { PrintHttpError, PrintRouter, ProdigiFulfillmentAdapter, printHandler, type StoredOrder, type PrintStore } from "../../src/print/index.js";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgresPrintQueue, type PrintTask, printKey } from "../../src/queue/index.js";

const url = process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL;
async function query(sql: string) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try { return (await client.query(sql)).rows; } finally { await client.end(); }
}
const task: PrintTask = { type: "print.submit", orderId: "sample", generation: 1, vendor: "prodigi" };
const limits = { prodigi: { concurrency: 6, requestsPerHour: 36_000_000 } };
const queues: PostgresPrintQueue[] = [];
let schema: string;
async function open(options = {}) {
  const q = await PostgresPrintQueue.open({ schema, limits, monitorIntervalSeconds: 1, superviseIntervalSeconds: 1, ...options });
  queues.push(q);
  return q;
}
function freshSchema() {
  schema = "test_" + randomUUID().replaceAll("-", "");
}
const wait = { timeout: 30000, interval: 100 };
if (!url) console.warn("Skipping print Postgres integration and burst tests: DATABASE_DIRECT_URL and DATABASE_URL are unset");
// PostgreSQL startup and worker polling must fit inside the test deadline, too.
describe.skipIf(!url)("pg-boss print queue", { timeout: wait.timeout + 5000 }, () => {
  afterEach(async () => {
    await Promise.all(queues.splice(0).map(q => q.stop()));
    const admin = new Client({ connectionString: url });
    await admin.connect();
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  it("drains 1500 orders exactly once at the vendor after SIGKILL and redelivery", async () => {
    freshSchema();
    const q = await open({ expireSeconds: 3, limits: { ...limits, cardly: limits.prodigi } });
    const jobs = Array.from({ length: 1500 }, (_, i) => ({ ...task, orderId: String(i) }));
    const orders = new Map<string, string>();
    const saved = new Map<string, StoredOrder>();
    let posts = 0, lookups = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      let body = "";
      for await (const chunk of req) body += chunk;
      const wire = (ref: string) => ({
        id: "fake-" + ref, merchantReference: ref, status: { stage: "Complete" }, shipments: [{ status: "Shipped" }],
      });
      if (req.method === "GET") {
        lookups++;
        const ref = url.searchParams.get("merchantReferences")!;
        res.end(JSON.stringify({ outcome: "Ok", orders: [...orders.values()].includes(ref) ? [wire(ref)] : [] }));
      } else {
        posts++;
        const { merchantReference: ref, idempotencyKey: key } = JSON.parse(body);
        const outcome = orders.has(key) ? "AlreadyExists" : "Created";
        if (!orders.has(key)) orders.set(key, ref);
        res.end(JSON.stringify({ outcome, order: wire(orders.get(key)!) }));
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test listener");
    const port = address.port;
    try {
      await q.enqueue(jobs[0]!);
      const child = fork("node_modules/vite-node/vite-node.mjs", ["tests/queue/crash-worker.ts"], {
        execArgv: [], env: { ...process.env, TEST_SCHEMA: schema, TEST_PORT: String(port) },
      });
      try {
        await once(child, "message", { signal: AbortSignal.timeout(12000) });
        expect(posts).toBe(1);
        expect(saved.size).toBe(0);
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      } finally {
        if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
      }
      const mixed = jobs.flatMap((j, i) => i % 3 ? [j] : [j, j]).slice(1);
      const results = await Promise.all(mixed.map(j => q.enqueue(j)));
      expect(results.filter(Boolean)).toHaveLength(1499);
      await worker(q, port, saved);
      await worker(await open(), port, saved);
      await vi.waitFor(async () => {
        expect(await q.stats()).toMatchObject({ active: 0, pending: 0, retrying: 0, dead: 0 });
      }, { ...wait, timeout: 45000 });
      expect({ posts, lookups, saved: saved.size }).toEqual({ posts: 1500, lookups: 1, saved: 1500 });
      expect(orders).toEqual(new Map(jobs.map(j => [printKey(j), j.orderId])));
      expect(await q.enqueue(jobs[0]!)).toBe(false);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }, 65000);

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
        throw new PrintHttpError(503);
      }
      if (++polls === 1) return new Date(Date.now() + 100);
    });
    await vi.waitFor(async () => {
      expect(await q.stats()).toMatchObject({ pending: 0, active: 0, retrying: 0, dead: 1 });
    }, wait);
    expect([polls, failures]).toEqual([2, 2]);
  }, 35000);

  it("shares vendor limits across processes and respects Retry-After", async () => {
    freshSchema();
    const options = { limits: {
      prodigi: { concurrency: 1, requestsPerHour: 12000 },
      cardly: { concurrency: 1, requestsPerHour: 12000 },
    } };
    const first = await open(options);
    const second = await open(options);
    const calls: { generation: number; at: number; held: boolean }[] = [];
    const cardly: number[] = [];
    const active = { prodigi: 0, cardly: 0 };
    let peak = 0;
    let rejectedAt: number | undefined;
    // Force the previously intermittent order. Only generation 2 is initially eligible.
    await first.enqueue({ ...task, generation: 2 });
    for (const q of [first, second]) {
      await q.work(async ({ vendor, generation }, _key, _signal, attempt) => {
        await attempt.beforeRequest();
        const at = performance.now();
        peak = Math.max(peak, ++active[vendor]);
        try {
          const [rate] = await query(`SELECT clock_timestamp() < blocked_until AS held
            FROM ${schema}.vendor_rate WHERE vendor='prodigi'`);
          if (vendor === "cardly") {
            if (rate.held) cardly.push(at);
            return;
          }
          calls.push({ generation, at, held: rate.held });
          if (generation === 2) await first.enqueue(task);
          if (generation === 1 && rejectedAt === undefined) {
            await first.enqueue({ ...task, generation: 3 });
            rejectedAt = performance.now();
            throw new PrintHttpError(429, 4300);
          }
        } finally {
          active[vendor]--;
        }
      });
    }
    // Requests already on their way cannot be recalled. The hold begins when the 429 is recorded.
    await vi.waitFor(async () => expect((await first.stats()).retrying).toBe(1), wait);
    await second.enqueue({ ...task, generation: 4 });
    for (const generation of [1, 2, 3])
      await second.enqueue({ ...task, vendor: "cardly", orderId: "cardly", generation });
    await vi.waitFor(async () => {
      expect(await first.stats()).toMatchObject({ active: 0, pending: 0, retrying: 0, dead: 0 });
    }, wait);
    expect(peak).toBe(1);
    expect(calls.slice(0, 2).map(c => c.generation)).toEqual([2, 1]);
    const after = calls.slice(2);
    expect(after.map(c => c.generation).sort()).toEqual([1, 3, 4]);
    for (const call of after) {
      expect(call.at - rejectedAt!).toBeGreaterThanOrEqual(4250);
      expect(call.held).toBe(false);
    }
    expect(cardly).toHaveLength(3);
    expect(cardly[2]! - cardly[0]!).toBeGreaterThanOrEqual(450);
  }, 35000);

  it("waits for running handlers during shutdown and refuses active cancellation", async () => {
    freshSchema();
    const q = await open();
    const gate = Promise.withResolvers<void>();
    let finished = false;
    await q.enqueue(task);
    await q.work(async () => { await gate.promise; finished = true; });
    try {
      await vi.waitFor(async () => expect((await q.stats()).active).toBe(1), wait);
      expect(await q.cancel(task)).toBe(false);
      const stop = q.stop();
      gate.resolve();
      await stop;
    } finally { gate.resolve(); }
    queues.pop();
    expect(finished).toBe(true);
    expect((await (await open()).stats()).active).toBe(0);
  });

  it("serializes cold starts, prioritizes cleanup and charges no slots for local work", async () => {
    freshSchema();
    // Serialize fetch statements on one connection. SKIP LOCKED can otherwise
    // bypass any higher-priority job that a competing fetch has locked.
    const opts = { max: 1, schedule: false, limits: { prodigi: { concurrency: 1, requestsPerHour: 700 } } };
    const [q, other] = await Promise.all([open(opts), open(opts)]);
    const types = ["print.cancel", "print.vendor-deletion", "print.submit", "print.reconcile"] as const;
    for (const type of [...types].reverse()) await q.enqueue({ ...task, type });
    const seen: string[] = [];
    let active = 0, peak = 0;
    await q.work(async t => {
      peak = Math.max(peak, ++active);
      seen.push(t.type);
      await sleep(50);
      active--;
    });
    await vi.waitFor(async () => {
      expect(await q.stats()).toMatchObject({ pending: 0, active: 0, retrying: 0, dead: 0 });
    }, wait);
    expect(peak).toBe(1);
    expect(seen).toEqual([...types]);
    expect(await query(`select * from ${schema}.vendor_rate`)).toHaveLength(0);
    // PostgreSQL 16 cannot subtract an infinite timestamp from a finite one.
    const [column] = await query(`select column_default from information_schema.columns
      where table_schema='${schema}' and table_name='vendor_rate' and column_name='blocked_until'`);
    expect(column.column_default).not.toContain("infinity");
    const allowed = await Promise.all([q.claimCallback("sample"), other.claimCallback("sample")]);
    expect(allowed.filter(Boolean)).toHaveLength(1);
    expect(await other.claimCallback("different")).toBe(true);
    const [policy] = await query(`select retry_limit, retry_delay, retry_delay_max from ${schema}.job limit 1`);
    let horizon = 0;
    for (let i = 0; i < policy.retry_limit; i++) horizon += Math.min(policy.retry_delay * 2 ** i, policy.retry_delay_max);
    expect(horizon).toBeGreaterThanOrEqual(8 * 3600);
  });

  it.each([1, 4])("limits one vendor to %i concurrent handlers across two instances", async concurrency => {
    freshSchema();
    const opts = { limits: { prodigi: { concurrency, requestsPerHour: 700 } } };
    const [first, second] = await Promise.all([open(opts), open(opts)]);
    const ids = Array.from({ length: 10 * concurrency }, (_, i) => String(i));
    for (const orderId of ids) await first.enqueue({ ...task, orderId });

    const completed: string[] = [];
    let active = 0, peak = 0;
    // Hold the first wave until all slots fill, even on a slow runner.
    const release = Promise.withResolvers<void>();
    try {
      await Promise.all([first, second].map(q => q.work(async ({ orderId }) => {
        peak = Math.max(peak, ++active);
        await release.promise;
        await sleep(200);
        active--;
        completed.push(orderId);
      })));
      await vi.waitFor(() => expect(peak).toBeGreaterThanOrEqual(concurrency), wait);
    } finally {
      release.resolve();
    }
    await vi.waitFor(async () => {
      expect(await first.stats()).toMatchObject({ pending: 0, active: 0, retrying: 0, dead: 0 });
    }, wait);
    expect(completed).toHaveLength(ids.length);
    expect(new Set(completed)).toEqual(new Set(ids));
    expect(peak).toBe(concurrency);
  });

  it("dead-letters permanent errors immediately and recovers acceptance on scoped redrive", async () => {
    freshSchema();
    const onError = vi.fn();
    const q = await open({ onError });
    const primary = new ProdigiFulfillmentAdapter();
    const result = { vendor: "prodigi" as const, clientOrderId: "example", vendorOrderId: "sample", status: "shipped" as const };
    const lookup = vi.spyOn(primary, "lookup").mockResolvedValue(result);
    const submit = vi.spyOn(primary, "submit").mockResolvedValue(result);
    const { job, submission } = await import("../print/fixtures.js");
    let recorded = false;
    const store: PrintStore = {
      clientOrderId: async () => result.clientOrderId, order: async () => null,
      loadForSubmission: async () => submission({ ...job, client_order_id: result.clientOrderId }), canSubmit: async () => true,
      recordOrder: async () => {
        if (!lookup.mock.calls.length) throw new PrintHttpError(401);
        recorded = true;
        return { order: result, disposition: "active", acceptedAt: new Date() };
      },
      recordCancellation: vi.fn(), recordDeletion: vi.fn(),
    };
    await q.enqueue(task);
    await q.work(printHandler(new PrintRouter(primary), store, q));
    await vi.waitFor(async () => expect((await q.stats()).dead).toBe(1), wait);
    expect(onError.mock.calls[0]![0].message).toBe("http_401");
    expect((await query(`select source_output from ${schema}.job where name='print_dead'`))[0].source_output).toEqual({ code: "http_401" });
    expect(await q.redrive({ ...task, generation: 2 })).toBe(0);
    expect(await q.redrive(task)).toBe(1);
    await vi.waitFor(() => expect(recorded).toBe(true), wait);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(await q.enqueue(task)).toBe(false);
  });

  it("separates retries, refuses withdrawal after start and caps non-JSON 500 at two attempts", async () => {
    freshSchema();
    const q = await open();
    let attempts = 0;
    await q.enqueue(task);
    await q.work(async () => { attempts++; throw new PrintHttpError(500, undefined, true); });
    await vi.waitFor(async () => expect(await q.stats()).toMatchObject({ retrying: 1, pending: 0 }), wait);
    expect(await q.cancel(task)).toBe(false);
    await vi.waitFor(async () => expect((await q.stats()).dead).toBe(1), wait);
    expect(attempts).toBe(2);
  }, 10000);

  it("bounds shutdown when a handler never settles", async () => {
    freshSchema();
    const q = await open({ stopTimeoutMs: 1000 });
    const entered = Promise.withResolvers<void>();
    await q.enqueue(task);
    await q.work(async () => { entered.resolve(); await new Promise(() => {}); });
    await entered.promise;
    const start = Date.now();
    await q.stop();
    queues.pop();
    expect(Date.now() - start).toBeLessThan(2000);
    expect(await (await open()).stats()).toMatchObject({ dead: 0, retrying: 1 });
  });

  it("interrupts throttle waits without discarding the job", async () => {
    freshSchema();
    const onError = vi.fn();
    const q = await open({ limits: { prodigi: { concurrency: 1, requestsPerHour: 360 } }, stopTimeoutMs: 5000, onError });
    await q.enqueue(task);
    const waiting = Promise.withResolvers<void>();
    await q.work(async (_, _key, _signal, attempt) => {
      await attempt.beforeRequest();
      waiting.resolve();
      await attempt.beforeRequest();
    });
    await waiting.promise;
    await vi.waitFor(async () => expect((await query(`SELECT 1 FROM ${schema}.vendor_rate WHERE available_at>now()+interval '12 seconds'`)).length).toBe(1), wait);
    const start = Date.now();
    await q.stop();
    queues.pop();
    expect(Date.now() - start).toBeLessThan(2000);
    expect(await (await open()).stats()).toMatchObject({ dead: 0, retrying: 1 });
    expect(onError).not.toHaveBeenCalled();
    expect(await query(`SELECT retry_count FROM ${schema}.job WHERE state='retry'`)).toEqual([{ retry_count: 0 }]);
  });
});

it("checks direct endpoints against the installed pg driver without connecting", async () => {
  const base = "postgresql://localhost:5432/db";
  const socket = "postgresql:///db?host=/var/run/postgresql";
  const local: [string, number] = ["localhost", 5432];
  const cases: [raw: string, expected?: [string, number], pgPort?: string | null][] = [
    ["postgresql://p%6fstgres.example.invalid:5432/db?x=a b"],
    [base + "?h%6fst=other&x=a b"],
    ["postgresql://localhost/db?port=5432&p%6frt=5433&x=a b"],
    ["postgresql://localhost/db?%70ort=5432&x=a b", local],
    [base + "?p%6frt=5432&x=a b"], ["postgresql://localhost/db?p%6frt=5432&x=a b"],
    ["postgresql:///db?h%6fst=localhost&port=5432&x=a b"],
    [base + "?h%6fst=localhost&p%6frt=5432&x=%zz"],
    ["postgresql://db%2Dpooler.example.invalid:5432/db"],
    ["postgresql://db%2d%70%6f%6f%6c%65%72%2eexample.invalid:5432/db"],
    [base + "?host=%25zz"],
    ["postgresql://my%5fdb.example.invalid:5432/db", ["my_db.example.invalid", 5432]],
    ["postgresql://host1,db-pooler.example.invalid:5432/db"],
    ["postgresql://host1:5432,host2:6432/db"],
    ["postgresql://host1,host2:5432/db", ["host1,host2", 5432]],
    ["postgresql://user@/db"], ["postgresql://:5432/db"], ["postgresql:///db?HOST=localhost"],
    ["postgresql:///db?host=&host=localhost"], ["postgresql://?port=5432"],
    ["postgresql://localhost/db", undefined, "06432"], ["postgresql://localhost/db", undefined, " 6432 "],
    ["postgresql://localhost/db", undefined, "+6432"], ["postgresql://localhost/db", undefined, "6543"],
    [socket, ["/var/run/postgresql", 5432], "5432"], [socket, ["/var/run/postgresql", 5432], null],
    [socket], ["socket:/var/run/postgresql?db=mydb"],
    [base + "?port=5432,5433", local], [base + "?port=5432, 5433"], [base + "?port=,5432"], [base + "?port=5432,"],
    [base + "?PORT=6432"], [base + "?HOST=db-pooler.example.invalid"], [base + "?PGBOUNCER=1"],
    ["postgresql://localhost/db?PORT=5432", local, "5432"], ["postgresql://localhost/db?PORT=5432"],
    [base + "?port=5432&port=06432"], [base + "?port=5432&port="],
    [base + "?host=good&host=db-pooler.example.invalid"], [base + "?pgbouncer=false&pgbouncer=true"],
    [base + "?port=5432&port=5433", ["localhost", 5433]],
    [base + "?host=one&host=two", ["two", 5432]],
  ];
  for (const separator of [" ", "%"]) {
    const password = randomUUID() + separator + "test";
    cases.push([`postgresql://user:${password}@localhost:5432/db`, local]);
  }
  try {
    vi.stubEnv("PGHOST", "db-pooler.example.invalid");
    for (const [index, [raw, expected, pgPort = "6432"]] of cases.entries()) {
      vi.stubEnv("PGPORT", pgPort ?? undefined);
      vi.stubEnv("DATABASE_DIRECT_URL", raw);
      // The driver may itself refuse a malformed URL. Never report connection strings.
      let resolved: [string, number] | undefined;
      try {
        const client = new Client({ connectionString: raw });
        resolved = [client.host, client.port];
      } catch { /* invalid inputs must also fail the guard */ }
      // max=0 stops construction immediately after URL validation.
      const result = await PostgresPrintQueue.open({ max: 0 }).catch((error: Error) => error.message);
      expect.soft(result, `endpoint case ${index}`).toBe(expected ? "Invalid print worker options" : "Direct Postgres connection required");
      if (expected) {
        const url = new URL(raw);
        const host = url.searchParams.getAll("host").at(-1) || decodeURIComponent(url.hostname);
        const port = url.searchParams.getAll("port").at(-1) || url.port || pgPort || "5432";
        expect.soft([host, parseInt(port, 10)], `URL case ${index}`).toEqual(expected);
        expect.soft(resolved, `driver case ${index}`).toEqual(expected);
      }
    }
  } finally { vi.unstubAllEnvs(); }
});

it("rejects livelocking limits, transaction poolers and production fallback", async () => {
  try {
    vi.stubEnv("PGPORT", "5432");
    vi.stubEnv("DATABASE_DIRECT_URL", "postgresql://localhost/db");
    await expect(PostgresPrintQueue.open({ limits: { prodigi: { concurrency: 4, requestsPerHour: 60 } } })).rejects.toThrow(/expiry/);
    for (const options of [{ expireSeconds: NaN }, { stopTimeoutMs: -5 }, { stopTimeoutMs: 999 }])
      await expect.soft(PostgresPrintQueue.open(options)).rejects.toThrow(/Invalid print worker/);
    for (const host of ["localhost/db?POOL_MODE=transaction", "localhost/db?PgBouncer=true",
      "localhost:6432/db", "localhost/db?PORT=6432", "localhost/db?HOST=db-pooler.example.invalid",
      "db%2dpooler.example.invalid/db", "db-pooler%2eexample.invalid/db", "db%zz.invalid/db",
      "localhost/db?pgbouncer=%20true", "localhost/db?pool_mode=%20transaction",
      "localhost/db?port=5432&port=6432", "localhost/db?port=6543&port=5432",
      "localhost/db?host=db%2dpooler.example.invalid", "localhost/db?host=%ff",
      "/db", "/db?host=", "/db?HOST=localhost", "/db?host=localhost&host=",
      ...["06432", "%2b6432", "6432.0", "6432x", "06432,5432", "5432,06432", "06543", "5432,,5432"]
        .flatMap(port => [`localhost/db?port=${port}`, `localhost:${port}/db`]),
      "localhost/db?port=5432,6432", "localhost/db?Port=6543%2C5432",
      "db-pooler.example.invalid/db", "localhost/db?pool_mode=TRANSACTION", "localhost:6543/db", "localhost/db?pgbouncer=true"]) {
      vi.stubEnv("DATABASE_DIRECT_URL", "postgresql://" + host);
      // A failed guard must not reach a real connection during this test.
      await expect(PostgresPrintQueue.open({ max: 0 })).rejects.toThrow(/Direct Postgres/);
    }
    vi.stubEnv("PGPORT", "6432");
    vi.stubEnv("DATABASE_DIRECT_URL", "postgresql://localhost/db");
    await expect(PostgresPrintQueue.open({ max: 0 })).rejects.toThrow(/Direct Postgres/);
    for (const direct of ["localhost:5432/db", "/db?host=%2Ftmp&port=5432", "localhost/db?port=5432,5433"]) {
      vi.stubEnv("DATABASE_DIRECT_URL", "postgresql://" + direct);
      await expect(PostgresPrintQueue.open({ max: 0 })).rejects.toThrow(/Invalid print worker/);
    }
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_DIRECT_URL", undefined);
    await expect(PostgresPrintQueue.open()).rejects.toThrow(/Direct Postgres/);
  } finally { vi.unstubAllEnvs(); }
});
