import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CardlyFulfillmentAdapter, PrintRouter, ProdigiFulfillmentAdapter, printHandler,
  type PrintOrderResult, type PrintStore,
} from "../../src/print/index.js";
import { MemoryPrintQueue, printKey, type PrintTask } from "../../src/queue/index.js";
import { job, json } from "./fixtures.js";

const gift = { ...job, fulfillment_mode: "direct_gift_mail" as const };
const task: PrintTask = { type: "print.submit", generation: 1, orderId: "ref", vendor: "prodigi" };
const order: PrintOrderResult = {
  vendor: "prodigi", vendorOrderId: "sample", clientOrderId: job.client_order_id, status: "accepted",
};
function setup() {
  const fetchImpl = vi.fn<typeof fetch>();
  const primary = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), fetchImpl });
  const fallback = new CardlyFulfillmentAdapter({
    apiKey: randomUUID(), fetchImpl, artworkId: async () => "sample-art", vendorOrderId: async () => "sample",
    price: credits => ({ unitCostCents: credits * 100, shippingCostCents: 0, estimatedDispatchDays: 2 }),
  });
  const router = new PrintRouter(primary, fallback, "cardly");
  let saved: PrintOrderResult | null = null;
  const store: PrintStore = {
    loadForSubmission: async () => job, order: async () => saved,
    recordOrder: async (_, value) => { saved = value; },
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
    expect(router.route({ ...gift, recipient: { ...gift.recipient, country_code: "GB" } })).toBe("prodigi");
    const disabled = new PrintRouter(primary, fallback, "");
    expect(() => disabled.route(gift)).toThrow(/disabled/);
    expect(disabled.adapter("cardly")).toBe(fallback);
    expect(() => new PrintRouter(primary, undefined, "cardly").route(gift)).toThrow(/disabled/);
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
    await expect(fallback.submit(job, key)).rejects.toThrow(/direct gift/);
  });
});

describe("generation-fenced print worker", () => {
  it("replays a lost acknowledgement, schedules one poll and stops on shipment", async () => {
    const { store, primary, router, queue } = setup();
    const submit = vi.spyOn(primary, "submit").mockResolvedValue(order);
    vi.spyOn(primary, "lookupByVendorId").mockResolvedValueOnce(order)
      .mockResolvedValueOnce({ ...order, status: "shipped" });
    vi.spyOn(queue, "schedule").mockImplementationOnce(async () => { throw new Error("interrupted"); });
    const handle = printHandler(router, store, queue, 0);
    await expect(handle(task, printKey(task), new AbortController().signal)).rejects.toThrow(/interrupted/);
    expect(await queue.enqueue(task)).toBe(true);
    expect(await queue.enqueue(task)).toBe(false);
    await queue.runDue(handle);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(job, printKey(task));
    expect(await queue.enqueue(task)).toBe(false);
    await queue.runDue(handle);
    expect((await queue.stats()).pending).toBe(1);
    await queue.runDue(handle);
    expect((await queue.stats()).pending).toBe(0);
    expect((await store.order(task))?.status).toBe("shipped");
  });

  it("records unresolved deletion and cancellation against the original vendor without reloading media", async () => {
    const { store, primary, router, queue } = setup();
    await store.recordOrder(task, order);
    const load = vi.spyOn(store, "loadForSubmission");
    vi.spyOn(primary, "cancel").mockResolvedValue({ cancelled: false, reason: "unavailable" });
    const deletion = { ...task, type: "print.vendor-deletion" as const };
    const cancel = { ...task, type: "print.cancel" as const };
    await queue.enqueue(deletion);
    await queue.enqueue(cancel);
    await queue.runDue(printHandler(router, store, queue));
    expect(load).not.toHaveBeenCalled();
    expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: false, reason: "unavailable" });
    expect(store.recordDeletion).toHaveBeenCalledWith(deletion, expect.objectContaining({
      vendorOrderId: order.vendorOrderId, expectedCompletionDays: 45, nextAction: "request_ticket", status: "outstanding",
    }));
    vi.spyOn(primary, "requestDeletion").mockResolvedValue({
      vendor: "prodigi", vendorOrderId: order.vendorOrderId, status: "confirmed",
    });
    await expect(printHandler(router, store, queue)(deletion, printKey(deletion), new AbortController().signal))
      .rejects.toThrow(/evidence/);
  });

  it("keeps failed tasks pending and rejects extra payload fields", async () => {
    const { queue } = setup();
    await queue.enqueue(task);
    await expect(queue.runDue(async () => { throw new Error("failure"); })).rejects.toThrow(/failure/);
    expect(await queue.cancel(task)).toBe(true);
    expect(await queue.enqueue({ ...task, generation: 2 })).toBe(true);
    expect(printKey({ ...task, vendor: "cardly" })).toBe(printKey(task));
    expect(() => printKey({ ...task, unexpected: true } as PrintTask)).toThrow();
  });
});
