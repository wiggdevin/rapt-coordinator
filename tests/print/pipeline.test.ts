import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CardlyFulfillmentAdapter, PrintRouter, ProdigiFulfillmentAdapter, printHandler,
  type PrintOrderResult, type PrintStore, type StoredOrder,
} from "../../src/print/index.js";
import { MemoryPrintQueue, printKey, type PrintTask } from "../../src/queue/index.js";
import { job, json, submission } from "./fixtures.js";

const gift = { ...job, fulfillment_mode: "direct_gift_mail" as const };
const task: PrintTask = { type: "print.submit", generation: 1, orderId: "ref", vendor: "prodigi" };
const order: PrintOrderResult = {
  vendor: "prodigi", vendorOrderId: "sample", clientOrderId: job.client_order_id, status: "accepted",
};
function setup(testMode = false) {
  const fetchImpl = vi.fn<typeof fetch>();
  const primary = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), fetchImpl });
  const fallback = new CardlyFulfillmentAdapter({
    apiKey: randomUUID(), testMode, fetchImpl, artworkId: async () => "sample-art", vendorOrderId: async () => "sample",
    price: credits => ({ unitCostCents: credits * 100, shippingCostCents: 0, estimatedDispatchDays: 2 }),
  });
  const router = new PrintRouter(primary, fallback, "cardly");
  let saved: StoredOrder | null = null;
  const store: PrintStore = {
    clientOrderId: async () => job.client_order_id, canSubmit: async () => true,
    loadForSubmission: async () => submission(), order: async () => saved,
    recordOrder: async (_, value) => { return saved = { order: value, acceptedAt: saved?.acceptedAt ?? new Date(), disposition: "active" }; },
    recordCancellation: vi.fn(), recordDeletion: vi.fn(),
  };
  const queue = new MemoryPrintQueue();
  return { store, primary, fallback, fetchImpl, router, queue };
}

describe("US direct gift mail", () => {
  it("only routes opted-in US direct gifts to Cardly and preserves existing vendor bindings", () => {
    const { primary, fallback, router } = setup();
    expect(router.route(job)).toBe("prodigi");
    expect(router.route(gift)).toBe("cardly");
    expect(router.route({ ...gift, sku: "GLOBAL-GRE-MOH-7X5-DIR", recipient: { ...gift.recipient, country_code: "GB" } })).toBe("prodigi");
    const disabled = new PrintRouter(primary, fallback, "");
    expect(() => disabled.route(gift)).toThrow(/configuration/);
    expect(() => new PrintRouter(primary).adapter("cardly")).toThrow(/configuration/);
    expect(() => router.route({ ...job, sku: "GLOBAL-GRE-MOH-7X5-DIR" })).toThrow(/validation/);
    expect(disabled.adapter("cardly")).toBe(fallback);
    expect(() => new PrintRouter(primary, undefined, "cardly").route(gift)).toThrow(/configuration/);
  });

  it("maps quote credits, submits a pre-uploaded artwork and polls the saved order", async () => {
    const { router, fallback, fetchImpl } = setup();
    const response = (data: unknown) => json({ state: { status: "OK" }, data });
    const created = { id: "sample", status: "new" };
    fetchImpl.mockResolvedValueOnce(response({ order: { creditCost: 2 } }))
      .mockResolvedValueOnce(response({ order: created }))
      .mockResolvedValueOnce(response({ ...created, items: [{ timings: { shipped: "now" } }] }));
    expect((await router.quote(gift)).unitCostCents).toBe(200);
    const key = printKey(task);
    expect(await fallback.submit(gift, key)).toMatchObject({ vendor: "cardly", vendorOrderId: "sample" });
    const [, init] = fetchImpl.mock.calls[1]!;
    expect(new Headers(init?.headers).get("Idempotency-Key") === key).toBe(true);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      lines: [{ artwork: "sample-art", shipToMe: false, quantity: 1, recipient: { country: "US" } }],
    });
    expect((await fallback.lookup(job.client_order_id))?.status).toBe("shipped");
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["quote", "place", "sample"].map(p =>
      "https://api.card.ly/v2/orders/" + p));
    expect((await fallback.cancel("sample")).cancelled).toBe(false);
    expect((await fallback.requestDeletion("sample")).status).toBe("outstanding");
    await expect(fallback.verifyWebhook("", null)).rejects.toThrow(/disabled/);
    await expect(fallback.submit(job, key)).rejects.toThrow(/validation/);
  });
});

describe("generation-fenced print worker", () => {
  it("replays a lost acknowledgement, schedules one poll and stops on shipment", async () => {
    const { store, primary, router, queue } = setup();
    const submit = vi.spyOn(primary, "submit").mockResolvedValue(order);
    vi.spyOn(primary, "lookupByVendorId").mockResolvedValueOnce(order)
      .mockResolvedValueOnce({ ...order, status: "shipped" });
    vi.spyOn(queue, "schedule").mockImplementationOnce(async () => { throw new Error("interrupted"); });
    const handle = printHandler(router, store, queue);
    await expect(handle(task, printKey(task), new AbortController().signal, { replay: false, beforeRequest: async () => {} })).rejects.toThrow(/interrupted/);
    expect(await queue.enqueue(task)).toBe(true);
    expect(await queue.enqueue(task)).toBe(false);
    await queue.runDue(handle, Infinity);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(job, printKey(task), expect.objectContaining({ generation: 1 }));
    expect(await queue.enqueue(task)).toBe(false);
    await queue.runDue(handle, Infinity);
    expect((await queue.stats()).pending).toBe(1);
    await queue.runDue(handle, Infinity);
    expect((await queue.stats()).pending).toBe(0);
    expect((await store.order(task, new AbortController().signal))?.order.status).toBe("shipped");
  });

  it("records unresolved deletion and cancellation against the original vendor without reloading media", async () => {
    const { store, primary, router, queue } = setup();
    await store.recordOrder(task, order);
    const load = vi.spyOn(store, "loadForSubmission");
    vi.spyOn(primary, "cancel").mockResolvedValue({ cancelled: false, reason: "unavailable" });
    vi.spyOn(primary, "requestDeletion").mockResolvedValue({
      vendor: "prodigi", vendorOrderId: order.vendorOrderId, status: "outstanding", ticketId: "sample", expectedCompletionDays: 7,
    });
    const deletion = { ...task, type: "print.vendor-deletion" as const };
    const cancel = { ...task, type: "print.cancel" as const };
    await queue.enqueue(deletion);
    await queue.enqueue(cancel);
    await queue.runDue(printHandler(router, store, queue));
    expect(load).not.toHaveBeenCalled();
    expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: false, reason: "unavailable" });
    expect(store.recordDeletion).toHaveBeenCalledWith(deletion, expect.objectContaining({
      vendorOrderId: order.vendorOrderId, expectedCompletionDays: 7, nextAction: "await_vendor_proof", status: "outstanding",
    }));
    vi.spyOn(primary, "requestDeletion").mockResolvedValue({
      vendor: "prodigi", vendorOrderId: order.vendorOrderId, status: "confirmed",
    });
    await expect(printHandler(router, store, queue)(deletion, printKey(deletion), new AbortController().signal, { replay: false, beforeRequest: async () => {} }))
      .rejects.toThrow(/invalid_response/);
  });

  it("keeps failed tasks pending and rejects extra payload fields", async () => {
    const { queue } = setup();
    await queue.enqueue(task);
    await expect(queue.runDue(async () => { throw new Error("failure"); })).rejects.toThrow(/failure/);
    expect(await queue.cancel(task)).toBe(false);
    expect(await queue.enqueue({ ...task, generation: 2 })).toBe(true);
    expect(printKey({ ...task, vendor: "cardly" })).toBe(printKey(task));
    expect(() => printKey({ ...task, unexpected: true } as PrintTask)).toThrow();
  });

  it("persists acceptance on delete during submit and enqueues both cleanup jobs immediately", async () => {
    const { store, primary, router, queue } = setup();
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<PrintOrderResult>();
    vi.spyOn(primary, "submit").mockImplementation(async () => { started.resolve(); return response.promise; });
    const handle = printHandler(router, store, queue);
    await queue.enqueue(task);
    const running = queue.runDue(handle);
    await started.promise;
    const record = vi.spyOn(store, "recordOrder").mockResolvedValue({ order, disposition: "cleanup", acceptedAt: new Date() });
    response.resolve(order);
    await running;
    expect(record).toHaveBeenCalledWith(task, order);
    const seen: string[] = [];
    await queue.runDue(async t => { seen.push(t.type); });
    expect(seen).toEqual(["print.cancel", "print.vendor-deletion"]);
  });

  it("recovers cleanup by client reference without resubmission or media", async () => {
    for (const type of ["print.cancel", "print.vendor-deletion"] as const) {
      const { store, primary, router, queue } = setup();
      const lookup = vi.spyOn(primary, "lookup").mockResolvedValue({ ...order, status: "cancelled" });
      vi.spyOn(primary, "requestDeletion").mockResolvedValue({
        vendor: "prodigi", vendorOrderId: order.vendorOrderId, status: "outstanding", ticketId: "fixture",
      });
      const load = vi.spyOn(store, "loadForSubmission");
      await queue.enqueue({ ...task, type });
      await queue.runDue(printHandler(router, store, queue));
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(load).not.toHaveBeenCalled();
      expect(type === "print.cancel" ? store.recordCancellation : store.recordDeletion).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses deleted jobs quietly, propagates abort and checks the fence just before POST", async () => {
    const { store, router, queue, fetchImpl } = setup();
    const run = printHandler(router, store, queue);
    const controller = new AbortController();
    const attempt = { replay: false, beforeRequest: vi.fn() };
    vi.spyOn(store, "loadForSubmission").mockResolvedValueOnce(null);
    await run(task, printKey(task), controller.signal, attempt);
    expect(attempt.beforeRequest).not.toHaveBeenCalled();
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid/print/");
    try {
      const gate = vi.spyOn(store, "canSubmit").mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await run(task, printKey(task), controller.signal, attempt);
      expect(gate).toHaveBeenCalledTimes(2);
      expect(attempt.beforeRequest).toHaveBeenCalledOnce();
      expect(fetchImpl).not.toHaveBeenCalled();
      let seenSignal: AbortSignal | undefined;
      vi.spyOn(store, "loadForSubmission").mockImplementationOnce(async (_, signal) => {
        seenSignal = signal;
        controller.abort();
        return submission();
      });
      await expect(run(task, printKey(task), controller.signal, attempt)).rejects.toThrow(/abort/i);
      expect(seenSignal).toBe(controller.signal);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("journals vendor attention before escalation", async () => {
    const { queue, primary, router, store } = setup();
    vi.spyOn(primary, "submit").mockResolvedValue({ ...order, attention: "on_hold" });
    await queue.enqueue(task);
    await expect(queue.runDue(printHandler(router, store, queue))).rejects.toThrow("vendor_attention");
    expect((await store.order(task, new AbortController().signal))?.order.attention).toBe("on_hold");
  });

  it("backs off polls at 1, 4 and 12 hours then escalates at 21 days", async () => {
    const { queue, primary, router, store } = setup();
    const poll = { ...task, type: "print.reconcile" as const };
    const handle = printHandler(router, store, queue);
    const run = () => handle(poll, printKey(poll), new AbortController().signal, { replay: false, beforeRequest: async () => {} });
    const start = new Date();
    const lookup = vi.spyOn(primary, "lookupByVendorId").mockResolvedValue(order);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(start);
      await store.recordOrder(task, order);
      for (const [age, delay] of [[0, 1], [1, 4], [5, 12], [503, 1]] as const) {
        vi.setSystemTime(start.getTime() + age * 3600000);
        expect(await run()).toEqual(new Date(Date.now() + delay * 3600000));
      }
      vi.setSystemTime(start.getTime() + 504 * 3600000);
      await expect(run()).rejects.toThrow("reconcile_horizon_exceeded");
      expect(lookup).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });

  it("accepts Cardly WARN with an order, preserves unknown states and respects abort after artwork lookup", async () => {
    const { fallback, fetchImpl } = setup();
    const reply = (status: string) => json({ state: { status: "WARN" }, data: { order: { status, id: "sample" } } });
    fetchImpl.mockResolvedValueOnce(reply("paid")).mockResolvedValueOnce(reply("held"));
    expect(await fallback.submit(gift, printKey(task))).toMatchObject({ vendorOrderId: "sample", attention: "vendor_issues" });
    expect(await fallback.submit(gift, printKey(task))).toMatchObject({ vendorOrderId: "sample", attention: "unknown_status" });
    const controller = new AbortController();
    const waiting = fallback.submit(gift, printKey(task), { signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("flags unexpected Cardly test orders and preserves held timings", async () => {
    for (const testMode of [true, false]) {
      const { fallback, fetchImpl } = setup(testMode);
      fetchImpl.mockResolvedValueOnce(json({ state: { status: "OK" }, testMode: true,
        data: { order: { id: "sample", status: "paid", items: [{ timings: { held: "fixture" } }] } } }));
      const placed = fallback.submit(gift, printKey(task));
      if (testMode) await expect.soft(placed).resolves.toMatchObject({ attention: "on_hold" });
      else await expect(placed).resolves.toMatchObject({ vendorOrderId: "sample", attention: "vendor_issues" });
    }
  });

  it("retries an on-hold 404 only until the original acceptance horizon", async () => {
    const { store, queue, router, fetchImpl } = setup();
    const saved = await store.recordOrder(task, { ...order, attention: "on_hold" });
    const run = () => printHandler(router, store, queue)({ ...task, type: "print.cancel" }, printKey(task),
      new AbortController().signal, { replay: false, beforeRequest: vi.fn() });
    fetchImpl.mockImplementation(async () => json({ outcome: "EntityNotFound" }, 404));
    await expect(run()).rejects.toMatchObject({ deadline: saved.acceptedAt.getTime() + 21 * 86400000 });
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "No" } }));
    await expect(run()).rejects.toMatchObject({ deadline: saved.acceptedAt.getTime() + 21 * 86400000 });
    const ambiguous = () => fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response("<html>", { status: 404 }));
    ambiguous();
    await expect(run()).rejects.toMatchObject({ deadline: saved.acceptedAt.getTime() + 21 * 86400000 });
    saved.acceptedAt = new Date(Date.now() - 22 * 86400000);
    ambiguous();
    await expect(run()).rejects.toThrow("reconcile_horizon_exceeded");
    await expect(run()).rejects.toThrow("reconcile_horizon_exceeded");
    expect(store.recordCancellation).not.toHaveBeenCalled();
  });

  it("refuses expired artwork before reserving a request", async () => {
    const { store, router, queue } = setup();
    store.loadForSubmission = async () => ({ job, artworkExpiresAt: new Date(0) });
    const beforeRequest = vi.fn();
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid/print/");
    try {
      await expect(printHandler(router, store, queue)(task, printKey(task), new AbortController().signal,
        { replay: false, beforeRequest })).rejects.toThrow("artwork_expiring");
      expect(beforeRequest).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("checks 24 hours of artwork access again after the rate wait", async () => {
    const { store, router, queue, fetchImpl } = setup();
    const input = submission();
    vi.spyOn(store, "loadForSubmission").mockResolvedValue(input);
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid/print/");
    try {
      const run = printHandler(router, store, queue);
      await expect(run(task, printKey(task), new AbortController().signal, {
        replay: false, beforeRequest: async () => { input.artworkExpiresAt.setTime(Date.now() + 86399999); },
      })).rejects.toThrow("artwork_expiring");
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["print.reconcile", "print.submit"] as const)("fans out cleanup during %s refresh and skips scheduling", async type => {
    const { store, router, queue, primary } = setup();
    await store.recordOrder(task, { ...order, attention: "vendor_issues" });
    vi.spyOn(primary, "lookupByVendorId").mockResolvedValue(order);
    vi.spyOn(store, "recordOrder").mockResolvedValue({ order, acceptedAt: new Date(), disposition: "cleanup" });
    const current = { ...task, type };
    const next = await printHandler(router, store, queue)(current, printKey(current), new AbortController().signal,
      { replay: true, redriven: true, beforeRequest: vi.fn() });
    expect(next).toBeUndefined();
    const seen: string[] = [];
    await queue.runDue(async t => { seen.push(t.type); }, Infinity);
    expect(seen).toEqual(["print.cancel", "print.vendor-deletion"]);
  });

  it("checks vendor, recovered identity, submission reference and route before writing", async () => {
    const { store, router, queue, primary, fetchImpl } = setup();
    const handle = printHandler(router, store, queue);
    const run = (t: PrintTask) => handle(t, printKey(t), new AbortController().signal, { replay: false, beforeRequest: vi.fn() });
    vi.spyOn(store, "loadForSubmission").mockResolvedValueOnce(submission({ ...job, client_order_id: "other" }))
      .mockResolvedValueOnce(submission(gift));
    const submit = vi.spyOn(primary, "submit").mockResolvedValue(order);
    await expect(run(task)).rejects.toThrow("order_mismatch");
    await expect(run(task)).rejects.toThrow("order_mismatch");
    expect(submit).not.toHaveBeenCalled();
    await store.recordOrder(task, order);
    const save = vi.spyOn(store, "recordOrder");
    await expect(run({ ...task, vendor: "cardly" })).rejects.toThrow("order_mismatch");
    vi.spyOn(primary, "lookupByVendorId").mockResolvedValue({ ...order, vendorOrderId: "other" });
    await expect(run({ ...task, type: "print.reconcile" })).rejects.toThrow("order_mismatch");
    expect(save).not.toHaveBeenCalled();
    vi.spyOn(primary, "requestDeletion").mockResolvedValue({ vendor: "prodigi", vendorOrderId: "other", status: "outstanding" });
    await expect(run({ ...task, type: "print.vendor-deletion" })).rejects.toThrow("invalid_response");
    expect(store.recordDeletion).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("skips terminal and cleanup polls and propagates ordinary cancel 404", async () => {
    const { store, router, queue, primary, fetchImpl } = setup();
    const handle = printHandler(router, store, queue);
    const run = (type: PrintTask["type"]) => handle({ ...task, type }, printKey({ ...task, type }),
      new AbortController().signal, { replay: false, beforeRequest: vi.fn() });
    const lookup = vi.spyOn(primary, "lookupByVendorId").mockResolvedValue(order);
    await store.recordOrder(task, { ...order, status: "shipped" });
    await run("print.reconcile");
    const saved = await store.recordOrder(task, order);
    saved.disposition = "cleanup";
    await run("print.reconcile");
    expect(lookup).not.toHaveBeenCalled();
    saved.disposition = "active";
    fetchImpl.mockResolvedValueOnce(json({ outcome: "EntityNotFound" }, 404));
    await expect(run("print.cancel")).rejects.toMatchObject({ status: 404 });
  });

  it("records a refused cancellation for a shipped order still reported in progress", async () => {
    const { store, router, queue, fetchImpl } = setup();
    const cancel = { ...task, type: "print.cancel" as const };
    await store.recordOrder(task, { ...order, status: "shipped" });
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "No" } }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { id: order.vendorOrderId,
        merchantReference: order.clientOrderId, status: { stage: "InProgress" } } }));
    await printHandler(router, store, queue)(cancel, printKey(cancel), new AbortController().signal,
      { replay: false, beforeRequest: vi.fn() });
    expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: false, reason: "Cancellation not confirmed" });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET"]);
  });

  it("preserves on_hold and propagates a 403 on submit redrive", async () => {
    const { store, router, queue, fetchImpl } = setup();
    await store.recordOrder(task, { ...order, attention: "on_hold" });
    fetchImpl.mockResolvedValueOnce(json({}, 403));
    const signal = new AbortController().signal;
    await expect(printHandler(router, store, queue)(task, printKey(task), signal,
      { replay: true, redriven: true, beforeRequest: vi.fn() })).rejects.toMatchObject({ status: 403 });
    expect((await store.order(task, signal))?.order.attention).toBe("on_hold");
  });

  it("alerts once across alternating vendor issues and unreadable polls", async () => {
    const { store, router, queue, fetchImpl } = setup();
    const poll = { ...task, type: "print.reconcile" as const };
    const reportWarning = vi.fn(), signal = new AbortController().signal;
    await store.recordOrder(task, order);
    const run = printHandler(router, store, queue);
    for (const status of [400, 403, 404, 200]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { id: order.vendorOrderId,
        merchantReference: order.clientOrderId, status: { stage: "InProgress" }, issues: [{ errorCode: "ItemUnavailable" }] } }))
        .mockResolvedValueOnce(new Response("<html>", { status }));
      for (let i = 0; i < 2; i++)
        expect(await run(poll, printKey(poll), signal, { replay: false, beforeRequest: vi.fn(), reportWarning })).toBeInstanceOf(Date);
      expect((await store.order(task, signal))?.order.attention).toBe("vendor_issues");
    }
    expect(reportWarning).toHaveBeenCalledOnce();
  });

  it("retains the hold and schedules a poll on a still-invisible submit redrive", async () => {
    const { store, router, queue, fetchImpl } = setup();
    await store.recordOrder(task, { ...order, attention: "on_hold" });
    fetchImpl.mockResolvedValueOnce(json({ outcome: "EntityNotFound" }, 404));
    await expect(printHandler(router, store, queue)(task, printKey(task), new AbortController().signal,
      { replay: true, redriven: true, beforeRequest: vi.fn() })).rejects.toThrow("vendor_attention");
    expect((await queue.stats()).pending).toBe(1);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
  });

  it("reports NotDownloaded only once across repeated polls", async () => {
    const { store, router, queue, fetchImpl } = setup();
    const poll = { ...task, type: "print.reconcile" as const };
    const reportWarning = vi.fn();
    await store.recordOrder(task, order);
    fetchImpl.mockImplementation(async () => json({ outcome: "Ok", order: {
      id: order.vendorOrderId, merchantReference: order.clientOrderId, status: { stage: "InProgress" },
      issues: [{ errorCode: "order.items.assets.NotDownloaded" }],
    } }));
    for (let i = 0; i < 2; i++) {
      const next = await printHandler(router, store, queue)(poll, printKey(poll), new AbortController().signal,
        { replay: false, beforeRequest: vi.fn(), reportWarning });
      expect(next).toBeInstanceOf(Date);
    }
    expect(reportWarning).toHaveBeenCalledOnce();
  });

  it.each(["unknown detail", "temporary issue", "null reference", "HTTP 404", "HTTP 400", "HTTP 403", "oversized"])("persists and alerts once for %s polls then recovers", async scenario => {
    const { store, router, queue, fetchImpl } = setup();
    const current = { ...task, type: "print.reconcile" as const };
    const reportWarning = vi.fn();
    const run = () => printHandler(router, store, queue)(current, printKey(current), new AbortController().signal,
      { replay: false, beforeRequest: vi.fn(), reportWarning });
    await store.recordOrder(task, order);
    const wire = { id: order.vendorOrderId, merchantReference: job.client_order_id, status: { stage: "InProgress" } };
    const patch = scenario === "temporary issue" ? { issues: [{ errorCode: "ItemUnavailable" }] }
      : scenario === "null reference" ? { merchantReference: null } : { status: { ...wire.status, details: { shipping: "New" } } };
    for (let i = 0; i < 2; i++) {
      fetchImpl.mockResolvedValueOnce(scenario.startsWith("HTTP ") ? new Response("<html>", { status: Number(scenario.slice(5)) })
        : scenario === "oversized" ? new Response("x".repeat(1048577))
        : json({ outcome: "Ok", order: { ...wire, ...patch } }));
      expect(await run()).toBeInstanceOf(Date);
      expect((await store.order(task, new AbortController().signal))?.order.attention)
        .toBe(scenario === "temporary issue" ? "vendor_issues" : "unknown_status");
    }
    expect(reportWarning).toHaveBeenCalledOnce();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...wire, status: { stage: "Cancelled" } } }));
    expect(await run()).toBeUndefined();
  });

  it("retains Cardly identity across malformed placement metadata", async () => {
    const { fallback, fetchImpl } = setup();
    const state = { status: "OK" };
    const placed = { id: "sample", status: "paid" };
    const data = { order: placed };
    for (const patch of [{ status: null }, { status: undefined }, { items: null }, { items: [{ timings: { shipped: 42 } }] }]) {
      fetchImpl.mockResolvedValueOnce(json({ state, data: { order: { ...placed, ...patch } } }));
      expect(await fallback.submit(gift, "fixture")).toMatchObject({ vendorOrderId: "sample", attention: "unknown_status" });
    }
    for (const reply of [{ data, state: { status: "New" } }, { state, data, testMode: null }]) {
      fetchImpl.mockResolvedValueOnce(json(reply));
      expect(await fallback.submit(gift, "fixture")).toMatchObject({ vendorOrderId: "sample", attention: "unknown_status" });
    }
  });

  it("retries uncertain Cardly placements without an id", async () => {
    const { fallback, fetchImpl } = setup(true);
    for (const reply of [null, [], "unexpected", { testMode: false, data: { order: {} } }, { testMode: true, data: { order: {} } }]) {
      fetchImpl.mockResolvedValueOnce(json(reply));
      await expect(fallback.submit(gift, "fixture")).rejects.toThrow("uncertain_create");
    }
  });

  it("journals a live Cardly id before alerting in test mode and forbids testing in production", async () => {
    for (const testMode of [false, undefined]) {
      const { store, queue, router, fetchImpl, fallback } = setup(true);
      const current = { ...task, vendor: "cardly" as const };
      store.loadForSubmission = async () => submission(gift);
      const reply = { testMode, state: { status: "OK" }, data: { order: { id: "sample", status: "paid" } } };
      fetchImpl.mockResolvedValueOnce(json(reply)).mockResolvedValueOnce(json(reply));
      const run = () => printHandler(router, store, queue)(current, printKey(current), new AbortController().signal,
        { replay: false, beforeRequest: vi.fn() });
      await expect(run()).rejects.toThrow("vendor_attention");
      expect((await store.order(current, new AbortController().signal))?.order)
        .toMatchObject({ vendorOrderId: "sample", attention: "vendor_issues" });
      await expect(run()).rejects.toThrow("vendor_attention");
      expect(fetchImpl).toHaveBeenCalledOnce();
      await expect(fallback.lookup("fixture")).rejects.toThrow("configuration");
    }
    vi.stubEnv("NODE_ENV", "production");
    try { expect(() => setup(true)).toThrow("configuration"); } finally { vi.unstubAllEnvs(); }
  });

  it("enforces Cardly key, US destination, artwork, quote pricing and lookup identity", async () => {
    const { fallback, fetchImpl } = setup();
    await expect(fallback.submit(gift, "a".repeat(65))).rejects.toThrow("validation");
    await expect(fallback.submit({ ...gift, recipient: { ...gift.recipient, country_code: "GB" } }, "fixture")).rejects.toThrow("validation");
    await expect(fallback.lookupByVendorId("a/b", "fixture")).rejects.toThrow("validation");
    let artwork = "";
    const adapter = new CardlyFulfillmentAdapter({ apiKey: randomUUID(), fetchImpl, artworkId: async () => artwork,
      vendorOrderId: async () => null, price: () => ({ unitCostCents: -1, shippingCostCents: 0, estimatedDispatchDays: 2 }) });
    await expect(adapter.quote(gift)).rejects.toThrow("configuration");
    expect(fetchImpl).not.toHaveBeenCalled();
    artwork = "fixture";
    const data = { order: { creditCost: 2 } };
    fetchImpl.mockResolvedValueOnce(json({ state: { status: "WARN" }, data }))
      .mockResolvedValueOnce(json({ state: { status: "OK" }, data }))
      .mockResolvedValueOnce(json({ state: { status: "OK" }, data: { id: "other", status: "paid" } }));
    await expect(fallback.quote(gift)).rejects.toThrow("vendor_attention");
    await expect(adapter.quote(gift)).rejects.toThrow("configuration");
    await expect(fallback.lookupByVendorId("sample", "fixture")).rejects.toThrow("order_mismatch");
  });
});

it("validates vendor order IDs before cancellation, lookup or deletion dispatch", async () => {
  const fetchImpl = vi.fn<typeof fetch>();
  const dispatchDeletionTicket = vi.fn(async () => ({ ticketId: "ticket", expectedCompletionDays: 30 }));
  const vendor = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), fetchImpl, deletionDispatcher: { dispatchDeletionTicket } });
  for (const id of ["", "a.b", "x".repeat(121)]) {
    await expect(vendor.cancel(id)).rejects.toThrow("validation");
    await expect(vendor.lookupByVendorId(id, "fixture")).rejects.toThrow("validation");
    await expect(vendor.requestDeletion(id)).rejects.toThrow("validation");
  }
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(dispatchDeletionTicket).not.toHaveBeenCalled();
  await vendor.requestDeletion("A_1-" + "a".repeat(116));
  expect(dispatchDeletionTicket).toHaveBeenCalledTimes(1);
});
