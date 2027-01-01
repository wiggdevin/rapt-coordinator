import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { Db, PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcceptancePending, printHandler, PrintFailure, PrintHttpError, PrintRouter, ProdigiFulfillmentAdapter,
  type PrintStore, type StoredOrder } from "../../src/print/index.js";
import { PostgresPrintQueue, type PrintQueueOptions, type PrintTask } from "../../src/queue/index.js";
import { job, json, submission } from "../print/fixtures.js";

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
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid/print/");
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
      loadForSubmission: async t => submission({ ...job, client_order_id: t.orderId }),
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

  it.each([200, 403])("rechecks actions after an unreadable cancel and HTTP %i confirmation", async status => {
    await open();
    const { work, store, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(new Response("<html>"))
      .mockResolvedValueOnce(status === 200 ? json({ outcome: "Ok", order: wire }) : new Response(null, { status }))
      .mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "No" } }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(cancel);
    await work();
    await vi.waitFor(() => expect(store.recordCancellation).toHaveBeenCalledOnce(), wait);
    expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET", "GET", "GET"]);
    expect(alerts).toEqual([]);
  });

  it.each([undefined, "8"])("recovers from cancel POST 502 and GET 403 with Retry-After %s", async retryAfter => {
    await open();
    const { work, store, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 403, headers: retryAfter ? { "Retry-After": retryAfter } : {} }))
      .mockImplementationOnce(async () => {
        const [rate] = await sql(`SELECT blocked_until <= clock_timestamp() AS released FROM ${schema}.vendor_rate`);
        if (!rate.released) throw new Error("premature vendor call");
        return json({ outcome: "Ok", cancel: { isAvailable: "No" } });
      })
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(cancel);
    await work();
    await vi.waitFor(async () => expect(await sql(`SELECT output->>'code' AS code FROM ${schema}.job WHERE state='retry'`))
      .toEqual([{ code: "uncertain_cancel" }]), wait);
    if (retryAfter) {
      expect(await sql(`SELECT blocked_until >= started_on + interval '8 seconds' AS held
        FROM ${schema}.vendor_rate CROSS JOIN ${schema}.job WHERE state='retry'`)).toEqual([{ held: true }]);
    }
    await vi.waitFor(() => expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true }),
      { ...wait, timeout: 12000 });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET", "GET", "GET"]);
    expect(alerts).toEqual([]);
  });

  it.each(["on_hold", "unknown_status"] as const)("defers ambiguous %s cancellation 404s and alerts once until release", async attention => {
    await open({ retryLimit: 0 });
    const { work, saved, store, fetchImpl } = setup();
    saved.order.attention = attention;
    saved.acceptedAt = new Date(Date.now() - 20 * 86400000);
    for (const post of [new Response(""), new Response(null, { status: 502 })]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
        .mockResolvedValueOnce(post)
        .mockResolvedValueOnce(new Response("<html>", { status: 404 }));
    }
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "No" } }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(cancel);
    // Start at the backoff cap with a job older than the ordinary cleanup horizon.
    await sql(`UPDATE ${schema}.job SET created_on=now()-interval '20 days', output='{"deferrals":10}'`);
    await work();
    for (const count of [11, 12]) {
      await vi.waitFor(async () => expect(await sql(`SELECT retry_count, start_after BETWEEN now()+interval '4 minutes'
        AND now()+interval '5 minutes' AS capped FROM ${schema}.job WHERE state='retry' AND output->>'deferrals'='${count}'`))
        .toEqual([{ retry_count: 0, capped: true }]), wait);
      // The alert goes out after the COMMIT that shows the row above.
      await vi.waitFor(() => expect(alerts).toEqual(["uncertain_cancel"]), wait);
      expect(store.recordCancellation).not.toHaveBeenCalled();
      await sql(`UPDATE ${schema}.job SET start_after=now() WHERE state='retry'`);
    }
    await vi.waitFor(() => expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true }), wait);
    expect(alerts).toEqual(["uncertain_cancel"]);
    expect((await queue.stats()).dead).toBe(0);
  });

  it("waits for an uncommitted vendor hold at dispatch and keeps a blocked create cancellable", async () => {
    await open();
    const { work, store, fetchImpl } = setup(false);
    vi.spyOn(store, "canSubmit").mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      await sql(`BEGIN; UPDATE ${schema}.vendor_rate SET blocked_until=now()+interval '1 minute'`);
      return true;
    });
    await queue.enqueue(task);
    await work();
    // Observe the actual lock wait before committing the hold from this session.
    await vi.waitFor(async () => {
      await sql("SELECT pg_stat_clear_snapshot()");
      expect(await sql(`SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))
        AND query LIKE '%${schema}.vendor_rate%FOR SHARE%'`)).toHaveLength(1);
    }, wait);
    await sql("COMMIT");
    await vi.waitFor(async () => expect(await sql(`SELECT output->'replay' AS replay FROM ${schema}.job
      WHERE state='created' AND start_after>now()`)).toEqual([{ replay: false }]), wait);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await queue.cancel(task)).toBe(true);
  });

  it("records the one POST when dispatch COMMIT fails after fetch starts", async () => {
    await open();
    const { work, store, fetchImpl } = setup(false);
    const record = vi.spyOn(store, "recordOrder");
    const reply = Promise.withResolvers<Response>();
    fetchImpl.mockReturnValueOnce(reply.promise);
    await queue.enqueue(task);
    const pool = boss().getDb() as Required<Pick<Db, "beginTransaction">>;
    const begin = pool.beginTransaction.bind(pool);
    let timeout: string | undefined;
    vi.spyOn(pool, "beginTransaction").mockImplementationOnce(async () => {
      const tx = await begin();
      return { ...tx, commit: async () => {
        const { rows } = await tx.db.executeSql("SHOW idle_in_transaction_session_timeout");
        timeout = rows[0].idle_in_transaction_session_timeout;
        throw disconnect;
      } };
    });
    try {
      await work();
      await vi.waitFor(() => expect(alerts).toEqual(["internal"]), wait);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(timeout).toBe("5s");
    } finally {
      reply.resolve(json({ outcome: "Created", order: wire }));
    }
    await vi.waitFor(async () => expect(await sql(`SELECT state FROM ${schema}.job
      WHERE data->>'type'='print.submit'`)).toEqual([{ state: "completed" }]), wait);
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(task, expect.objectContaining({ vendorOrderId: wire.id }));
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST"]);
  });

  it("keeps two reservations without a dispatched request cancellable", async () => {
    await open();
    const start = vi.fn(async () => {});
    await queue.enqueue(task);
    await queue.work(async (_, _key, _signal, attempt) => {
      await attempt.beforeRequest();
      await attempt.beforeRequest();
      await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now()+interval '1 minute'`);
      await attempt.dispatch!(start);
    });
    await vi.waitFor(async () => expect(await sql(`SELECT state, output->'replay' AS replay FROM ${schema}.job
      WHERE state<'active' AND output->>'deferrals'='1'`)).toEqual([{ state: "created", replay: false }]), wait);
    expect(start).not.toHaveBeenCalled();
    expect(await queue.cancel(task)).toBe(true);
  });

  it("keeps an accepted cancel in replay through a held confirmation 404 and a later cooldown", async () => {
    await open();
    const { work, saved, store, fetchImpl } = setup();
    saved.order.attention = "on_hold";
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(json({ outcome: "Cancelled" }))
      .mockImplementationOnce(async () => {
        await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now()+interval '1 minute'`);
        return json({ outcome: "EntityNotFound" }, 404);
      })
      .mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "No" } }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(cancel);
    await work();
    await vi.waitFor(async () => expect(await sql(`UPDATE ${schema}.job SET start_after=now()
      WHERE state='retry' AND output->>'deferrals'='1' RETURNING id`)).toHaveLength(1), wait);
    await vi.waitFor(async () => expect(await sql(`SELECT 1 FROM ${schema}.job
      WHERE state<'active' AND output->>'deferrals'='2' AND started_on IS NULL`)).toHaveLength(1), wait);
    expect(await queue.cancel(cancel)).toBe(false);
    expect(await sql(`SELECT state, output->'replay' AS replay FROM ${schema}.job WHERE state<'active'`))
      .toEqual([{ state: "retry", replay: true }]);
    expect(store.recordCancellation).not.toHaveBeenCalled();
    await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now(); UPDATE ${schema}.job SET start_after=now() WHERE state='retry'`);
    await vi.waitFor(() => expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true }), wait);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET", "GET", "GET"]);
    expect(alerts).toEqual([]);
  });

  it("preserves retry when a hold commits between cancel actions GET and POST", async () => {
    await open();
    const { work, vendor, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }));
    const run = vendor.cancel.bind(vendor);
    vi.spyOn(vendor, "cancel").mockImplementation((id, context) => run(id, {
      ...context, beforeRequest: async () => {
        await context!.beforeRequest!();
        // The POST has a slot but has not yet passed its final dispatch check.
        if (fetchImpl.mock.calls.length === 1)
          await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now()+interval '1 minute'`);
      },
    }));
    await queue.enqueue(cancel);
    await work();
    await vi.waitFor(async () => expect(await sql(`SELECT state, output->'replay' AS replay FROM ${schema}.job
      WHERE state<'active' AND start_after>now()`)).toEqual([{ state: "retry", replay: true }]), wait);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect(await queue.cancel(cancel)).toBe(false);
  });

  it("preserves the uncertain cancel alert through an intervening 503", async () => {
    await open();
    const { work, saved, fetchImpl } = setup();
    saved.order.attention = "on_hold";
    for (let i = 0; i < 2; i++) {
      if (i) fetchImpl.mockResolvedValueOnce(new Response(null, { status: 503 }));
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
        .mockResolvedValueOnce(new Response(null, { status: 502 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }));
    }
    await queue.enqueue(cancel);
    await work();
    for (const calls of [3, 4, 7]) {
      await vi.waitFor(async () => {
        expect(fetchImpl).toHaveBeenCalledTimes(calls);
        expect((await queue.stats()).retrying).toBe(1);
      }, wait);
      expect(await sql(`SELECT output->'cancelAlerted' AS alerted FROM ${schema}.job WHERE state='retry'`))
        .toEqual([{ alerted: true }]);
      expect(alerts).toEqual(["uncertain_cancel"]);
      if (calls < 7) await sql(`UPDATE ${schema}.job SET start_after=now() WHERE state='retry'`);
    }
    expect(await sql(`SELECT retry_count FROM ${schema}.job WHERE state='retry'`)).toEqual([{ retry_count: 1 }]);
  });

  it("defers a held cancel and honors eight seconds after POST 502 and confirmation 404", async () => {
    await open({ retryLimit: 0 });
    const { work, saved, store, fetchImpl } = setup();
    saved.order.attention = "on_hold";
    let confirmedAt: string | undefined;
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockImplementationOnce(async () => {
        confirmedAt = (await sql("SELECT clock_timestamp()::text AS ts"))[0].ts;
        return new Response(null, { status: 404, headers: { "Retry-After": "8" } });
      });
    await queue.enqueue(cancel);
    await work();
    await vi.waitFor(() => expect(alerts).toEqual(["uncertain_cancel"]), wait);
    expect((await db.query(`SELECT retry_count, output->'replay' AS replay, output->'deferrals' AS deferrals,
      blocked_until >= $1::timestamptz + interval '8 seconds' AS held
      FROM ${schema}.vendor_rate CROSS JOIN ${schema}.job WHERE state='retry'`, [confirmedAt])).rows)
      .toEqual([{ retry_count: 0, replay: true, deferrals: 1, held: true }]);
    expect(store.recordCancellation).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("refuses withdrawal when a cooldown separates cancel POST from confirmation", async () => {
    await open();
    const { work, store, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockImplementationOnce(async () => {
        await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now()+interval '1 minute'`);
        return json({ outcome: "Cancelled" });
      })
      .mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "No" } }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(cancel);
    await work();
    await vi.waitFor(async () => expect(await sql(`SELECT 1 FROM ${schema}.job WHERE output->>'deferrals'='1'`)).toHaveLength(1), wait);
    expect(await queue.cancel(cancel)).toBe(false);
    expect((await queue.stats()).retrying).toBe(1);
    await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now(); UPDATE ${schema}.job SET start_after=now() WHERE state='retry'`);
    await vi.waitFor(() => expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true }), wait);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET", "GET"]);
  });

  it("holds the job and vendor for at least one second on a subsecond 429 hint", async () => {
    await open();
    await queue.enqueue(task);
    const attempts: number[] = [];
    await queue.work(async () => {
      attempts.push(performance.now());
      if (attempts.length === 1) throw new PrintHttpError(429, 10);
    });
    await vi.waitFor(() => expect(attempts).toHaveLength(2), wait);
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(1000);
    expect(await sql(`SELECT blocked_until >= min(started_on) + interval '1 second' AS held
      FROM ${schema}.vendor_rate CROSS JOIN ${schema}.job GROUP BY blocked_until`)).toEqual([{ held: true }]);
  });

  it.each([0, -10, NaN, Infinity])("defaults invalid 429 delay %s to one minute for both job and vendor", async delay => {
    await open();
    await queue.enqueue(task);
    await queue.work(async () => { throw new PrintHttpError(429, delay); });
    await vi.waitFor(async () => expect((await queue.stats()).retrying).toBe(1), wait);
    expect(await sql(`SELECT retry_count, start_after BETWEEN now()+interval '50 seconds' AND now()+interval '60 seconds' AS held,
      blocked_until BETWEEN now()+interval '50 seconds' AND now()+interval '60 seconds' AS blocked
      FROM ${schema}.job CROSS JOIN ${schema}.vendor_rate WHERE state='retry'`))
      .toEqual([{ retry_count: 0, held: true, blocked: true }]);
  });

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
      if (++calls === 1) throw new PrintHttpError(429, 3600000);
      return { vendor: "prodigi", clientOrderId: input.client_order_id, vendorOrderId: wire.id, status: "shipped" };
    });
    for (let generation = 1; generation <= 20; generation++) await queue.enqueue({ ...task, generation });
    await work();
    await vi.waitFor(async () => expect((await queue.stats()).retrying).toBeGreaterThan(0), wait);
    await queue.enqueue({ ...task, generation: 21 });
    // A claim racing the bulk hold can leave another completed row before
    // generation 21 is deferred. Check every live generation in one snapshot.
    const held = Array.from({ length: 21 }, (_, i) => ({ generation: i + 1, held: true }));
    await vi.waitFor(async () => expect(await sql(`SELECT (data->>'generation')::int AS generation,
      state<'active' AND start_after>now() AS held FROM ${schema}.job
      WHERE state<='active' ORDER BY generation`)).toEqual(held), wait);
    expect(load).toHaveBeenCalledOnce();
    expect(await queue.cancel({ ...task, generation: 20 })).toBe(true);
    expect(await queue.cancel({ ...task, generation: 21 })).toBe(true);
    await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now();
      UPDATE ${schema}.job SET start_after=now() WHERE state<'active'`);
    await vi.waitFor(async () => expect(await queue.stats()).toMatchObject({ pending: 0, active: 0, retrying: 0, dead: 0 }), wait);
    expect(calls).toBe(20);
    expect(lookup.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("keeps first error budget and short backoff after eight acceptance deferrals", async () => {
    await open();
    let attempts = 0;
    await queue.enqueue(cancel);
    await sql(`UPDATE ${schema}.job SET created_on=date_trunc('second',now()-interval '1 hour')`);
    const [original] = await sql(`SELECT created_on FROM ${schema}.job`);
    await queue.work(async () => {
      if (++attempts <= 8) throw new AcceptancePending();
      if (attempts === 9) throw new PrintHttpError(503);
    });
    // Advance only acceptance waits. Leave the vendor failure delay intact.
    for (let i = 1; i <= 8; i++) {
      await vi.waitFor(async () => expect(attempts === i && (await queue.stats()).retrying === 1).toBe(true), wait);
      const [row] = await sql(`SELECT created_on, output, start_after>now()+interval '3 seconds' AS backed_off
        FROM ${schema}.job WHERE state='retry'`);
      expect(row.created_on).toEqual(original.created_on);
      expect(row.output.deferrals).toBe(i);
      if (i === 2) expect(row.backed_off).toBe(true);
      await sql(`UPDATE ${schema}.job SET start_after=now() WHERE state='retry'`);
    }
    await vi.waitFor(async () => expect(attempts === 9 && (await queue.stats()).retrying === 1).toBe(true), wait);
    const [row] = await sql(`SELECT retry_count, start_after < now()+interval '5 seconds' AS soon FROM ${schema}.job WHERE state='retry'`);
    expect(row).toMatchObject({ retry_count: 0, soon: true });
    await vi.waitFor(() => expect(attempts).toBe(10), wait);
  });

  it("defers a clock step without lease expiry, replay or losing a non-JSON retry", async () => {
    await open({ expireSeconds: 2 });
    await sql(`INSERT INTO ${schema}.vendor_rate(vendor,available_at) VALUES ('prodigi',now()+interval '60 seconds')`);
    const seeded = await sql(`SELECT available_at FROM ${schema}.vendor_rate`);
    await queue.enqueue(task);
    const replay: boolean[] = [];
    await queue.work(async (_, _key, _signal, attempt) => {
      await attempt.beforeRequest();
      replay.push(attempt.replay);
      if (replay.length === 1) throw new PrintHttpError(500, undefined, true);
    });
    await vi.waitFor(async () => expect((await sql(`SELECT id FROM ${schema}.job
      WHERE state='created' AND start_after>now()+interval '30 seconds'`)).length).toBe(1), { timeout: 1500 });
    expect(await sql(`SELECT available_at FROM ${schema}.vendor_rate`)).toEqual(seeded);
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
    await sql(`INSERT INTO ${schema}.vendor_rate(vendor,available_at,blocked_until)
      VALUES ('prodigi',now(),now()+interval '1 minute')`);
    await work();
    await vi.waitFor(async () => expect((await sql(`SELECT 1 FROM ${schema}.job WHERE state='created'
      AND output->>'deferrals'='1'`)).length).toBe(1), wait);
    expect(await queue.cancel(task)).toBe(false);
    await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now(); UPDATE ${schema}.job SET start_after=now()
      WHERE state='created' AND output->>'deferrals'='1'`);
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
    await queue.enqueue(task);
    await queue.work(async () => { throw new PrintHttpError(429, 7200000); });
    await vi.waitFor(async () => expect((await queue.stats()).retrying).toBe(1), wait);
    expect(await sql(`SELECT start_after BETWEEN now()+interval '59 minutes' AND now()+interval '1 hour' AS capped
      FROM ${schema}.job WHERE state='retry'`)).toEqual([{ capped: true }]);
    const [block, params] = spy.mock.calls.find(([q]) => q.includes("WITH cooldown"))!;
    const bulkPlan = (await db.query("EXPLAIN " + block, params)).rows.map(r => r["QUERY PLAN"]).join("\n");
    expect(bulkPlan).not.toMatch(/Seq Scan on job_common/);
    expect(await sql(`SELECT blocked_until BETWEEN now()+interval '59 minutes' AND now()+interval '1 hour' AS capped
      FROM ${schema}.vendor_rate`)).toEqual([{ capped: true }]);
    await sql(`INSERT INTO ${schema}.vendor_rate(vendor,available_at) VALUES ('callback-expired',now()-interval '1 day')`);
    expect(await queue.claimCallback("fixture")).toBe(true);
    expect(await queue.claimCallback("fixture")).toBe(false);
    await sql(`UPDATE ${schema}.vendor_rate SET available_at=now()-interval '1 minute' WHERE vendor LIKE 'callback-%'`);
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

  it("defers the 429 recipient for the full delay without spending a retry", async () => {
    await open({ retryLimit: 1 });
    await queue.enqueue(task);
    await queue.work(async () => { throw new PrintHttpError(429, 6000); });
    await vi.waitFor(async () => expect((await queue.stats()).retrying).toBe(1), wait);
    expect(await sql(`SELECT retry_count, start_after >= blocked_until AS honored
      FROM ${schema}.job CROSS JOIN ${schema}.vendor_rate WHERE state='retry'`)).toEqual([{ retry_count: 0, honored: true }]);
    expect(await queue.cancel(task)).toBe(false);
  });

  it("survives repeated create 429s at retryLimit and looks up before every replay", async () => {
    await open({ retryLimit: 1 });
    const { work, fetchImpl, store } = setup(false);
    for (let i = 0; i < 2; i++) {
      fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "1" } }))
        .mockResolvedValueOnce(json({ outcome: "Ok", orders: [] }));
    }
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order: wire }));
    await queue.enqueue(task);
    await work();
    await vi.waitFor(async () => expect((await queue.stats()).dead || (await queue.stats()).pending &&
      await store.order(task, new AbortController().signal)).toBeTruthy(), wait);
    expect((await queue.stats()).dead).toBe(0);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "POST", "GET", "POST"]);
    expect(alerts).toEqual([]);
  });

  it("reclaims both expired callback rows for 60 concurrent rounds without deadlock", async () => {
    await open();
    const other = await PostgresPrintQueue.open({ schema });
    try {
      const claim = () => Promise.allSettled([queue.claimCallback("a"), other.claimCallback("b")]);
      await claim();
      let successful = 0;
      for (let i = 0; i < 60; i++) {
        await sql(`UPDATE ${schema}.vendor_rate SET available_at=now()-interval '1 minute'`);
        const results = await claim();
        successful += results.filter(r => r.status === "fulfilled" && r.value).length;
      }
      expect(successful).toBe(120);
      expect(await sql(`SELECT 1 FROM ${schema}.vendor_rate WHERE available_at>now()`)).toHaveLength(2);
    } finally { await other.stop(); }
  }, 90000);

  it.each(["on_hold", "unknown_status"] as const)("polls through a paused %s 404 until release", async attention => {
    await open();
    const { work, fetchImpl, store, saved } = setup();
    saved.order.attention = attention;
    const record = vi.spyOn(store, "recordOrder");
    fetchImpl.mockResolvedValueOnce(json({ outcome: "EntityNotFound" }, 404))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Complete" }, shipments: [{ status: "Shipped" }] } }));
    await queue.enqueue(poll);
    await work();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce(), wait);
    await vi.waitFor(async () => expect((await queue.stats()).active).toBe(0), wait);
    expect((await queue.stats()).dead).toBe(0);
    expect(record).not.toHaveBeenCalled();
    await sql(`UPDATE ${schema}.job SET start_after=now() WHERE state<'active'`);
    await vi.waitFor(async () => expect((await store.order(task, new AbortController().signal))?.order.status).toBe("shipped"), wait);
    expect(alerts).toEqual([]);
  });

  it("cancels an invisible id-only AlreadyExists after release", async () => {
    await open();
    const { work, fetchImpl, store, saved, vendor } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "AlreadyExists", order: { id: wire.id } }));
    saved.order = await vendor.submit(job, randomUUID());
    expect(saved.order.attention).toBe("unknown_status");
    fetchImpl.mockResolvedValueOnce(json({ outcome: "EntityNotFound" }, 404))
      .mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(json({ outcome: "Cancelled" }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    await queue.enqueue(cancel);
    await work();
    await vi.waitFor(async () => expect((await queue.stats()).dead || (await queue.stats()).retrying).toBe(1), wait);
    expect((await queue.stats()).dead).toBe(0);
    await vi.waitFor(() => expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true }), wait);
  });

  // The first case is a regression control for a hold already visible at reservation.
  it.each([1, 2])("stops a create when a 429 commits during submission check %i", async pauseAt => {
    await open({ limits: { prodigi: { concurrency: 2, requestsPerHour: 360000 } } });
    const { work, store, fetchImpl } = setup(false);
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const next = { ...task, generation: 2 };
    let checks = 0;
    vi.spyOn(store, "canSubmit").mockImplementation(async t => {
      if (t.generation === 2 && ++checks === pauseAt) {
        checking.resolve();
        await release.promise;
      }
      return true;
    });
    fetchImpl.mockImplementationOnce(async () => {
      await checking.promise;
      return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
    });
    try {
      await queue.enqueue(task);
      await work();
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce(), wait);
      await queue.enqueue(next);
      await vi.waitFor(async () => expect((await queue.stats()).retrying).toBe(1), wait);
    } finally {
      checking.resolve();
      release.resolve();
    }
    await vi.waitFor(async () => expect((await queue.stats()).active).toBe(0), wait);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(checks).toBe(pauseAt);
    expect(await queue.cancel(next)).toBe(true);
  });

  it("honors a cooldown imposed during an already reserved sleep", async () => {
    await open();
    await sql(`INSERT INTO ${schema}.vendor_rate(vendor,available_at) VALUES ('prodigi',now()+interval '1 second')`);
    await queue.enqueue(task);
    let sent = false;
    await queue.work(async (_, _key, _signal, attempt) => {
      await attempt.beforeRequest();
      sent = true;
    });
    await vi.waitFor(async () => expect((await queue.stats()).active).toBe(1), wait);
    await new Promise(resolve => setTimeout(resolve, 150));
    await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now()+interval '3 seconds'`);
    await vi.waitFor(async () => expect((await queue.stats()).active).toBe(0), wait);
    expect(sent).toBe(false);
    expect((await queue.stats()).pending).toBe(1);
  });

  it.each(["entry", "reservation"])("caps a day-long clock step at %s", async phase => {
    await open();
    const seed = () => sql(`INSERT INTO ${schema}.vendor_rate(vendor,available_at,blocked_until)
      VALUES ('prodigi',now(),now()+interval '1 day')`);
    if (phase === "entry") await seed();
    await queue.enqueue(task);
    await queue.work(async (_, _key, _signal, attempt) => {
      if (phase === "reservation") await seed();
      await attempt.beforeRequest();
    });
    await vi.waitFor(async () => expect((await sql(`SELECT 1 FROM ${schema}.job WHERE output->>'deferrals'='1'`)).length).toBe(1), wait);
    expect(await sql(`SELECT start_after BETWEEN now()+interval '59 minutes' AND now()+interval '1 hour' AS capped
      FROM ${schema}.job WHERE state='created'`)).toEqual([{ capped: true }]);
  });

  it.each(["block", "defer"] as const)("sanitizes an exhausted %s database failure", async method => {
    await open({ retryLimit: 0 });
    const worker = queue as unknown as Record<typeof method, () => Promise<void>>;
    vi.spyOn(worker, method).mockRejectedValueOnce(disconnect);
    await queue.enqueue(task);
    await queue.work(async () => { throw new PrintHttpError(429, 6000); });
    await vi.waitFor(async () => expect((await queue.stats()).dead).toBe(1), wait);
    expect(alerts).toEqual(["internal"]);
    expect(await sql(`SELECT source_output FROM ${schema}.job WHERE name='print_dead'`))
      .toEqual([{ source_output: { code: "internal" } }]);
  });

  it("carries the internal alert through HTTP retries and worker-written lease failures", async () => {
    await open();
    await queue.enqueue(task);
    await sql(`UPDATE ${schema}.job SET retry_delay=0,retry_backoff=false`);
    let calls = 0;
    await queue.work(async () => {
      if (++calls === 2) throw new PrintHttpError(503);
      if (calls < 4) throw disconnect;
    });
    await vi.waitFor(() => expect(calls).toBe(4), wait);
    expect(alerts).toEqual(["internal"]);
    const worker = queue as unknown as { process(job: object, handle: () => Promise<void>): Promise<{ output: object }> };
    const aborted = await worker.process({ data: task, signal: AbortSignal.abort(), output: { internalAlerted: true } },
      async () => { throw disconnect; });
    expect(aborted.output).toMatchObject({ internalAlerted: true });
  });

  it.each(["deferral", "poll"])("does not create a successor after losing a %s lease", async mode => {
    await open();
    await queue.enqueue(poll);
    const complete = vi.spyOn(boss(), "complete").mockResolvedValueOnce({ affected: 0, requested: 1, jobs: [] });
    const send = vi.spyOn(boss(), "send");
    await queue.work(async () => {
      if (mode === "deferral") throw new AcceptancePending();
      return new Date(Date.now() + 60000);
    });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce(), wait);
    await vi.waitFor(async () => expect((await queue.stats()).active).toBe(0), wait);
    expect(send).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
  });

  it("preserves replay and refuses withdrawal across a 429 followed by cooldown", async () => {
    await open();
    await queue.enqueue(task);
    const replay: boolean[] = [];
    await queue.work(async (_, _key, _signal, attempt) => {
      replay.push(attempt.replay);
      if (replay.length === 1) throw new PrintHttpError(429, 60000);
    });
    await vi.waitFor(async () => expect((await queue.stats()).retrying).toBe(1), wait);
    // Force the next claim while the vendor is still blocked, without waiting a minute.
    await sql(`UPDATE ${schema}.job SET start_after=now() WHERE state='retry'`);
    await vi.waitFor(async () => expect(await sql(`SELECT state, retry_count FROM ${schema}.job
      WHERE output->>'deferrals'='2'`)).toEqual([{ state: "retry", retry_count: 0 }]), wait);
    expect(await queue.cancel(task)).toBe(false);
    await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now();
      UPDATE ${schema}.job SET start_after=now() WHERE state='retry'`);
    await vi.waitFor(() => expect(replay).toEqual([false, true]), wait);
  });

  it("retains real retry count and replay through a cooldown", async () => {
    await open();
    await queue.enqueue(task);
    let calls = 0;
    const replay: boolean[] = [];
    await queue.work(async (_, _key, _signal, attempt) => {
      replay.push(attempt.replay);
      if (++calls === 1) throw new PrintHttpError(503);
      if (calls === 2) await sql(`INSERT INTO ${schema}.vendor_rate(vendor,available_at,blocked_until)
        VALUES ('prodigi',now(),now()+interval '1 minute')`);
      await attempt.beforeRequest();
    });
    await vi.waitFor(async () => expect(await sql(`SELECT retry_count, output->'replay' AS replay FROM ${schema}.job WHERE output->>'deferrals'='1'`))
      .toEqual([{ retry_count: 1, replay: true }]), wait);
    await sql(`UPDATE ${schema}.vendor_rate SET blocked_until=now(); UPDATE ${schema}.job SET start_after=now() WHERE state='retry'`);
    await vi.waitFor(() => expect(replay).toEqual([false, true, true]), wait);
  });

  it("keeps one-shot tombstones, refuses attempted withdrawal and isolates live counts", async () => {
    await open();
    await queue.enqueue(task);
    await queue.enqueue(poll);
    expect(await sql(`SELECT data->>'type' AS type, deletion_seconds=0 AS permanent FROM ${schema}.job ORDER BY type`))
      .toEqual([{ type: "print.reconcile", permanent: false }, { type: "print.submit", permanent: true }]);
    await sql(`UPDATE ${schema}.job SET retry_count=1;
      INSERT INTO ${schema}.job(name,state,source_name,output) VALUES ('print_dead','created','other',NULL),
        ('print_dead','failed','print_work','{"reason":"other"}')`);
    expect(await queue.cancel(task)).toBe(false);
    await sql(`UPDATE ${schema}.job SET state='active', started_on=now(),heartbeat_on=now()-interval '1 minute'
      WHERE data->>'type'='print.submit'`);
    expect(await queue.stats()).toMatchObject({ dead: 0, redriveConflicts: 0, stuck: 1 });
  });

  it("allows the follow-up POST slot after a lookup near the lease wait limit", async () => {
    await open({ expireSeconds: 16, limits: { prodigi: { concurrency: 1, requestsPerHour: 2400 },
      cardly: { concurrency: 1, requestsPerHour: 2400 } } });
    const { fetchImpl, work, store } = setup(false);
    await queue.enqueue(task);
    await sql(`UPDATE ${schema}.job SET retry_count=1`);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", orders: [] }))
      .mockResolvedValueOnce(json({ outcome: "Created", order: wire }));
    await work();
    await vi.waitFor(async () => expect(await store.order(task, new AbortController().signal)).toBeTruthy(), wait);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST"]);
  });

  it("alerts and refuses a short-lived artwork link", async () => {
    await open();
    const { store, fetchImpl, work } = setup(false);
    vi.spyOn(store, "loadForSubmission").mockResolvedValue({ job, artworkExpiresAt: new Date(Date.now() + 60000) });
    await queue.enqueue(task);
    await work();
    await vi.waitFor(async () => expect((await queue.stats()).dead).toBe(1), wait);
    expect(alerts).toEqual(["artwork_expiring"]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("retries an unreadable reference lookup after an uncertain create without a second POST", async () => {
    await open();
    const { store, fetchImpl, work } = setup(false);
    fetchImpl.mockResolvedValueOnce(new Response("<html>"))
      .mockResolvedValueOnce(json({ outcome: "Ok" }))
      .mockResolvedValueOnce(json({ outcome: "Ok", orders: [wire] }));
    await queue.enqueue(task);
    await sql(`UPDATE ${schema}.job SET retry_delay=0,retry_backoff=false`);
    await work();
    await vi.waitFor(async () => expect(await store.order(task, new AbortController().signal)).toBeTruthy(), wait);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "GET"]);
    expect(alerts).toEqual([]);
  });

  it.each([true, false])("recovers an unreadable create after lookup, found=%s", async found => {
    await open();
    const { store, fetchImpl, work } = setup(false);
    fetchImpl.mockResolvedValueOnce(new Response("<html>"))
      .mockResolvedValueOnce(json({ outcome: "ok", orders: found ? [wire] : [] }))
      .mockResolvedValueOnce(json({ outcome: "AlreadyExists", order: wire }));
    await queue.enqueue(task);
    await work();
    await vi.waitFor(async () => expect(await store.order(task, new AbortController().signal)).toBeTruthy(), wait);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(found ? ["POST", "GET"] : ["POST", "GET", "POST"]);
    const keys = fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")
      .map(([, init]) => JSON.parse(String(init?.body)).idempotencyKey);
    expect(new Set(keys).size).toBe(1);
    expect(alerts).toEqual([]);
  });
});
