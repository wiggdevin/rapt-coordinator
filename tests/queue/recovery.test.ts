import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcceptancePending, printHandler, PrintFailure, PrintHttpError, PrintRouter, ProdigiFulfillmentAdapter,
  type PrintStore, type StoredOrder } from "../../src/print/index.js";
import { PostgresPrintQueue, type PrintQueueOptions, type PrintTask } from "../../src/queue/index.js";
import { job, json } from "../print/fixtures.js";

const connectionString = process.env.DATABASE_DIRECT_URL || process.env.DATABASE_URL;
const task: PrintTask = { type: "print.submit", vendor: "prodigi", generation: 1, orderId: job.client_order_id };
const cancel = { ...task, type: "print.cancel" as const };
const poll = { ...task, type: "print.reconcile" as const };
const wire = { id: "vendor", merchantReference: task.orderId, status: { stage: "InProgress" } };
const wait = { timeout: 8000, interval: 50 };
const disconnect = Object.assign(new Error("fixture"), { code: "57P01" });

if (!connectionString) console.warn("Skipping print recovery tests because no Postgres URL is set");
describe.skipIf(!connectionString)("print recovery", { timeout: 15000 }, () => {
  let db: Client, schema: string, queue: PostgresPrintQueue;
  let alerts: string[];
  const sql = async (query: string) => (await db.query(query)).rows;
  const boss = () => (queue as unknown as { boss: PgBoss }).boss;
  async function open(options: PrintQueueOptions = {}) {
    queue = await PostgresPrintQueue.open({ schema, onError: e => alerts.push(e.message),
      limits: { prodigi: { concurrency: 1, requestsPerHour: 360000 }, cardly: { concurrency: 1, requestsPerHour: 360000 } }, ...options });
    return queue;
  }
  beforeEach(async () => {
    alerts = [];
    schema = "test_" + randomUUID().replaceAll("-", "");
    db = new Client({ connectionString });
    await db.connect();
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid");
    vi.stubEnv("PRINT_CALLBACK_BASE_URL", undefined);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.query("ROLLBACK");
    await queue?.stop();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  });

  function setup(bound = true) {
    const fetchImpl = vi.fn<typeof fetch>();
    const dispatchDeletionTicket = vi.fn(async () => ({ ticketId: "fixture", expectedCompletionDays: 5 }));
    const vendor = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), fetchImpl, deletionDispatcher: { dispatchDeletionTicket } });
    const saved: StoredOrder = { acceptedAt: new Date(), disposition: "active",
      order: { vendor: "prodigi", clientOrderId: task.orderId, vendorOrderId: wire.id, status: "accepted" } };
    let current = bound ? saved : null;
    const store: PrintStore = {
      order: async () => current, clientOrderId: async t => t.orderId, canSubmit: async () => true,
      loadForSubmission: async t => ({ ...job, client_order_id: t.orderId }),
      recordOrder: async (_, order) => current = { ...saved, order },
      recordCancellation: vi.fn(), recordDeletion: vi.fn(),
    };
    const work = () => queue.work(printHandler(new PrintRouter(vendor), store, queue));
    return { fetchImpl, dispatchDeletionTicket, store, saved, vendor, work };
  }
  async function recovered() {
    await vi.waitFor(async () => expect(await queue.stats()).toMatchObject({ active: 0, retrying: 0 }), wait);
    expect((await queue.stats()).dead).toBe(0);
    expect(alerts).toEqual(["internal"]);
  }

  it("records cancellation after loss of the rate backend", async () => {
    await open();
    const { work, store, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(json({ outcome: "Cancelled" }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(cancel);
    await sql(`BEGIN; LOCK TABLE ${schema}.vendor_rate IN SHARE MODE`);
    await work();
    // Only terminate the session blocked by this test's own table lock.
    await vi.waitFor(async () => {
      await sql("SELECT pg_stat_clear_snapshot()");
      const result = await sql(`SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity
        WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
          AND query LIKE '%INSERT INTO ${schema}.vendor_rate%' AND wait_event_type='Lock'`);
      expect(result).toEqual([{ killed: true }]);
    }, wait);
    await sql("ROLLBACK");
    await recovered();
    expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true });
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("retries 57P01 during cleanup enqueue", async () => {
    await open();
    const { work, saved, store, vendor } = setup(false);
    saved.disposition = "cleanup";
    vi.spyOn(vendor, "submit").mockResolvedValue(saved.order);
    vi.spyOn(vendor, "cancel").mockResolvedValue({ cancelled: true });
    await queue.enqueue(task);
    vi.spyOn(queue, "enqueue").mockRejectedValueOnce(disconnect);
    await work();
    await vi.waitFor(() => expect(alerts.length).toBeGreaterThan(0), wait);
    await recovered();
    await vi.waitFor(() => expect(store.recordCancellation).toHaveBeenCalledOnce(), wait);
    expect(store.recordDeletion).toHaveBeenCalledOnce();
  });

  it("retries 57P01 in the reschedule transaction", async () => {
    await open();
    const { work, fetchImpl } = setup();
    fetchImpl.mockImplementation(async () => json({ outcome: "Ok", order: wire }));
    await queue.enqueue(poll);
    vi.spyOn(boss(), "complete").mockRejectedValueOnce(disconnect);
    await work();
    await vi.waitFor(() => expect(alerts.length).toBeGreaterThan(0), wait);
    await recovered();
    expect((await queue.stats()).pending).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retries ECONNRESET from the deletion dispatcher", async () => {
    await open();
    const { work, dispatchDeletionTicket, store } = setup();
    dispatchDeletionTicket.mockRejectedValueOnce(Object.assign(new Error(), { code: "ECONNRESET" }));
    await queue.enqueue({ ...task, type: "print.vendor-deletion" });
    await work();
    await vi.waitFor(() => expect(alerts.length).toBeGreaterThan(0), wait);
    await recovered();
    expect(store.recordDeletion).toHaveBeenCalledOnce();
  });

  it("recovers a failed recordOrder with one POST", async () => {
    await open();
    const { work, fetchImpl, store } = setup(false);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order: wire }))
      .mockResolvedValueOnce(json({ outcome: "Ok", orders: [wire] }));
    vi.spyOn(store, "recordOrder").mockRejectedValueOnce(disconnect);
    await queue.enqueue(task);
    await work();
    await vi.waitFor(() => expect(alerts.length).toBeGreaterThan(0), wait);
    await recovered();
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET"]);
    expect((await store.order(task, new AbortController().signal))?.order.vendorOrderId).toBe(wire.id);
  });

  it("retries stop during a signal wait without paging", async () => {
    await open({ stopTimeoutMs: 1000 });
    const entered = Promise.withResolvers<void>();
    await queue.enqueue(task);
    await queue.work(async (_, _key, signal) => {
      entered.resolve();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    });
    await entered.promise;
    await queue.stop();
    expect(alerts).toEqual([]);
    expect(await (await open()).stats()).toMatchObject({ retrying: 1, dead: 0 });
  });

  it("pages once on first internal error and again at exhaustion", async () => {
    await open({ retryLimit: 2 });
    await queue.enqueue(task);
    await sql(`UPDATE ${schema}.job SET retry_delay=0`);
    await queue.work(async () => { throw disconnect; });
    await vi.waitFor(async () => expect((await queue.stats()).dead).toBe(1), wait);
    expect(alerts).toEqual(["internal", "internal"]);
  });

  it("holds untouched submits during cooldown and limits replay lookups", async () => {
    await open();
    const { work, store, vendor } = setup(false);
    vi.spyOn(store, "order").mockResolvedValue(null);
    const load = vi.spyOn(store, "loadForSubmission");
    const lookup = vi.spyOn(vendor, "lookup").mockResolvedValue(null);
    let calls = 0;
    vi.spyOn(vendor, "submit").mockImplementation(async (input, _, context) => {
      await context?.beforeRequest?.();
      if (++calls === 1) throw new PrintHttpError(429, 2000);
      return { vendor: "prodigi", clientOrderId: input.client_order_id, vendorOrderId: wire.id, status: "shipped" };
    });
    for (let generation = 1; generation <= 20; generation++) await queue.enqueue({ ...task, generation });
    await work();
    await vi.waitFor(async () => expect((await queue.stats()).retrying).toBeGreaterThan(0), wait);
    await queue.enqueue({ ...task, generation: 21 });
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(load).toHaveBeenCalledOnce();
    // Existing pending rows were held in place, without creating successor rows.
    await vi.waitFor(async () => expect(await sql(`SELECT 1 FROM ${schema}.job WHERE state='completed'`))
      .toHaveLength(1), { timeout: 500 });
    expect(await queue.cancel({ ...task, generation: 20 })).toBe(true);
    expect(await queue.cancel({ ...task, generation: 21 })).toBe(true);
    await vi.waitFor(async () => expect(await queue.stats()).toMatchObject({ pending: 0, active: 0, retrying: 0, dead: 0 }), wait);
    expect(calls).toBe(20);
    expect(lookup.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("keeps first error budget and short backoff after eight acceptance deferrals", async () => {
    await open();
    let attempts = 0;
    await queue.enqueue(cancel);
    await queue.work(async () => {
      if (++attempts <= 8) throw new AcceptancePending();
      if (attempts === 9) throw new PrintHttpError(503);
    });
    // Advance only acceptance waits. Leave the vendor failure delay intact.
    for (let i = 1; i <= 8; i++) {
      await vi.waitFor(async () => expect(attempts === i &&
        (await sql(`UPDATE ${schema}.job SET start_after=now() WHERE state<'active' RETURNING 1`)).length === 1).toBe(true), wait);
    }
    await vi.waitFor(async () => expect(attempts === 9 && (await queue.stats()).retrying === 1).toBe(true), wait);
    const [row] = await sql(`SELECT retry_count, start_after < now()+interval '5 seconds' AS soon FROM ${schema}.job WHERE state='retry'`);
    expect(row).toMatchObject({ retry_count: 0, soon: true });
    await vi.waitFor(() => expect(attempts).toBe(10), wait);
  });

  it("defers a clock step without lease expiry, replay or losing a non-JSON retry", async () => {
    await open({ expireSeconds: 2 });
    await sql(`INSERT INTO ${schema}.vendor_rate(vendor,available_at) VALUES ('prodigi',now()+interval '60 seconds')`);
    await queue.enqueue(task);
    const replay: boolean[] = [];
    await queue.work(async (_, _key, _signal, attempt) => {
      await attempt.beforeRequest();
      replay.push(attempt.replay);
      if (replay.length === 1) throw new PrintHttpError(500, undefined, true);
    });
    await vi.waitFor(async () => expect((await sql(`SELECT id FROM ${schema}.job
      WHERE state='created' AND start_after>now()+interval '30 seconds'`)).length).toBe(1), { timeout: 1500 });
    await sql(`UPDATE ${schema}.vendor_rate SET available_at=now(); UPDATE ${schema}.job SET start_after=now() WHERE state='created'`);
    await vi.waitFor(() => expect(replay).toEqual([false, true]), wait);
    expect(alerts).toEqual([]);
  });

  it("refreshes vendor attention on redrive and refuses withdrawal before restart", async () => {
    await open();
    const { saved, work, store, fetchImpl } = setup();
    saved.order.attention = "vendor_issues";
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(task);
    await work();
    await vi.waitFor(async () => expect((await queue.stats()).dead).toBe(1), wait);
    await queue.stop();
    await open();
    expect(await queue.redrive(task)).toBe(1);
    expect(await queue.cancel(task)).toBe(false);
    await work();
    await vi.waitFor(async () => expect(await queue.stats()).toMatchObject({ pending: 1, active: 0 }), wait);
    expect((await queue.stats()).dead).toBe(0);
    expect((await store.order(task, new AbortController().signal))?.order.attention).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("separates redrive conflicts and excludes stuck jobs on other queues", async () => {
    await open();
    await queue.enqueue(poll);
    await queue.work(async () => { throw new PrintFailure("validation"); });
    await vi.waitFor(async () => expect((await queue.stats()).dead).toBe(1), wait);
    await sql(`UPDATE ${schema}.job SET state='retry' WHERE name='print_dead'`);
    expect((await queue.stats()).dead).toBe(1);
    await sql(`UPDATE ${schema}.job SET state='active', started_on=now()-interval '1 day' WHERE name='print_dead'`);
    expect(await queue.stats()).toMatchObject({ dead: 0, stuck: 0 });
    await sql(`UPDATE ${schema}.job SET state='created', started_on=NULL WHERE name='print_dead'`);
    await queue.schedule(poll, new Date(Date.now() + 60000));
    expect(await queue.redrive(poll)).toBe(0);
    expect(await queue.stats()).toMatchObject({ dead: 0, redriveConflicts: 1 });
  });

  it("indexes live stats, prunes callback rows and uses pg-boss default monitor intervals", async () => {
    await open();
    const handle = boss().getDb();
    expect((handle as unknown as { config: object }).config).toMatchObject({ monitorIntervalSeconds: 60, superviseIntervalSeconds: 60 });
    await sql(`INSERT INTO ${schema}.job(name,state,completed_on) SELECT 'print_work','completed',now()
      FROM generate_series(1,20000); ANALYZE ${schema}.job`);
    const spy = vi.spyOn(handle, "executeSql");
    await queue.stats();
    const [query, args] = spy.mock.calls[0]!;
    const plan = (await db.query("EXPLAIN " + query, args)).rows.map(r => r["QUERY PLAN"]).join("\n");
    expect.soft(plan).toMatch(/Index/);
    expect.soft(plan).not.toMatch(/Seq Scan on job_common/);
    await sql(`INSERT INTO ${schema}.vendor_rate(vendor,available_at) VALUES ('callback-expired',now()-interval '1 day')`);
    expect(await queue.claimCallback("fixture")).toBe(true);
    expect(await queue.claimCallback("fixture")).toBe(false);
    expect(await sql(`SELECT 1 FROM ${schema}.vendor_rate WHERE vendor LIKE 'callback-%'`)).toHaveLength(1);
  });

  it("alerts on download warnings while preserving the next poll", async () => {
    await open();
    const { work, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: {
      ...wire.status, issues: [{ errorCode: "items.assets.NotDownloaded" }],
    } } }));
    await queue.enqueue(poll);
    await work();
    await vi.waitFor(() => expect(alerts).toEqual(["vendor_attention"]), wait);
    await vi.waitFor(async () => expect(await queue.stats()).toMatchObject({ active: 0, pending: 1, dead: 0 }), { timeout: 1000 });
  });

  it("recovers an InProgress conflict by reusing the POST key after an empty lookup", async () => {
    await open();
    const { work, fetchImpl, store } = setup(false);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "InProgress" }, 409))
      .mockResolvedValueOnce(json({ outcome: "Ok", orders: [] }))
      .mockResolvedValueOnce(json({ outcome: "AlreadyExists", order: wire }));
    await queue.enqueue(task);
    await work();
    await vi.waitFor(async () => expect(await store.order(task, new AbortController().signal)).toBeTruthy(), wait);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "POST"]);
    const keys = fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")
      .map(([, init]) => JSON.parse(String(init?.body)).idempotencyKey);
    expect(keys[0] === keys[1] && !!keys[0]).toBe(true);
    expect(alerts).toEqual([]);
  });

  it("keeps held cancellation pending beyond the cleanup window until visible", async () => {
    await open();
    const { work, fetchImpl, store, saved } = setup();
    saved.order.attention = "on_hold";
    saved.acceptedAt = new Date(Date.now() - 86400000);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "EntityNotFound" }, 404))
      .mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(json({ outcome: "Cancelled" }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(cancel);
    await sql(`UPDATE ${schema}.job SET created_on=now()-interval '1 day'`);
    await work();
    await vi.waitFor(() => expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true }), wait);
    expect(alerts).toEqual([]);
  });

  it("does not page for lease expiry", async () => {
    await open({ expireSeconds: 1, superviseIntervalSeconds: 1 });
    await queue.enqueue(task);
    await queue.work(async (_, _key, signal, attempt) => {
      if (attempt.replay) return;
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    });
    await vi.waitFor(async () => expect((await queue.stats()).retrying).toBe(1), wait);
    expect(alerts).toEqual([]);
  });
});
