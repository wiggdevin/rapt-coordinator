import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProdigiFulfillmentAdapter, prodigiStatus, usdCents } from "../src/print/prodigi.js";
import { job, json } from "./print/fixtures.js";

const details = { downloadAssets: "NotStarted", printReadyAssetsPrepared: "NotStarted",
  allocateProductionLocation: "NotStarted", inProduction: "NotStarted", shipping: "NotStarted" };
const order = { id: "sample-vendor", merchantReference: job.client_order_id, lastUpdated: "2026-12-30T00:00:00Z",
  status: { stage: "InProgress", details } };
const money = (amount: string) => ({ amount, currency: "USD" });

function setup() {
  const fetchImpl = vi.fn<typeof fetch>();
  const adapter = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), webhookSecret: randomUUID(),
    callbackBaseUrl: "https://example.invalid/callback", fetchImpl });
  return { adapter, fetchImpl };
}

describe("Prodigi REST v4", () => {
  beforeEach(() => { vi.stubEnv("PRODIGI_BASE_URL", undefined); });
  afterEach(() => vi.unstubAllEnvs());

  it("quotes Standard US with tax warning, explicit unit price and required asset", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "CreatedWithIssues",
      issues: [{ errorCode: "destinationCountryCode.UsSalesTaxWarning" }],
      quotes: [{ shipmentMethod: "Standard", items: [{ unitCost: money("2.25") }],
        costSummary: { items: money("2.25"), shipping: money("5.00") } }] }));
    expect(await adapter.quote(job)).toMatchObject({ unitCostCents: 225, shippingCostCents: 500, currency: "USD" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.sandbox.prodigi.com/v4.0/quotes");
    expect(JSON.parse(String(init?.body)).items[0]).toMatchObject({ sku: job.sku, assets: [{ printArea: "default" }] });
  });

  it("uses integer totals for multiple copies, honors SKU and URL configuration", async () => {
    vi.stubEnv("PRODIGI_DEFAULT_SKU", "fixture-sku");
    vi.stubEnv("PRODIGI_BASE_URL", "https://example.invalid/v4.0/");
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", quotes: [{
      costSummary: { items: money("6.00"), shipping: money("0") },
    }] }));
    expect(await adapter.quote({ ...job, sku: "", copies: 3 })).toMatchObject({ sku: "fixture-sku", unitCostCents: 200 });
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://example.invalid/v4.0/quotes");
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", orders: [] }));
    await new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), baseUrl: "https://override.invalid/", fetchImpl }).lookup("a");
    expect(fetchImpl.mock.calls[1]![0]).toBe("https://override.invalid/orders?merchantReferences=a");
  });

  it("parses cents exactly and rejects malformed or unsafe amounts", () => {
    expect(["0", "0.1", "1.15", "90071992547409.91"].map(usdCents)).toEqual([0, 10, 115, Number.MAX_SAFE_INTEGER]);
    for (const amount of ["", "1.001", "-1", "1e5", "NaN", "90071992547409.92"]) expect(() => usdCents(amount)).toThrow();
  });

  it("submits with stable keys and accepts AlreadyExists as success", async () => {
    const { adapter, fetchImpl } = setup();
    const key = randomUUID();
    for (const outcome of ["Created", "AlreadyExists"]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome, order }));
      expect(await adapter.submit(job, key)).toMatchObject({ status: "accepted", vendorOrderId: order.id });
      const [url, init] = fetchImpl.mock.calls.at(-1)!;
      expect(url).toMatch(/v4.0\/orders$/);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("Idempotency-Key") === key).toBe(true);
      expect(JSON.parse(String(init?.body)).idempotencyKey === key).toBe(true);
    }
    await expect(adapter.submit({ ...job, fulfillment_mode: "direct_gift_mail" }, key)).rejects.toThrow(/unavailable/);
  });

  it("looks up by either identifier, maps missing orders and rejects swapped references", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", orders: [order] }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order }))
      .mockResolvedValueOnce(json({ outcome: "EntityNotFound" }, 404))
      .mockResolvedValueOnce(json({ outcome: "Ok", order }));
    const byRef = await adapter.lookup(job.client_order_id);
    expect(await adapter.lookupByVendorId(order.id, job.client_order_id)).toEqual(byRef);
    expect(await adapter.lookupByVendorId("absent", "absent")).toBeNull();
    await expect(adapter.lookupByVendorId(order.id, "different")).rejects.toThrow(/Mismatched/);
  });

  it("distinguishes preparation, production, shipping and terminal stages", () => {
    expect(prodigiStatus(order.status)).toBe("accepted");
    for (const [step, value, expected] of [
      ["downloadAssets", "InProgress", "accepted"], ["inProduction", "InProgress", "in_production"],
      ["shipping", "Complete", "shipped"], ["downloadAssets", "Error", "failed"],
    ] as const) expect(prodigiStatus({ stage: "InProgress", details: { [step]: value } })).toBe(expected);
    expect(prodigiStatus({ stage: "Cancelled" })).toBe("cancelled");
    expect(prodigiStatus({ stage: "Complete" })).toBe("shipped");
  });

  it("checks actions and requires an actual cancellation outcome", async () => {
    const { adapter, fetchImpl } = setup();
    const actions = (isAvailable: string) => json({ outcome: "Ok", cancel: { isAvailable },
      changeRecipientDetails: { isAvailable: "Yes" }, changeShippingMethod: { isAvailable: "Yes" },
      changeMetaData: { isAvailable: "Yes" } });
    fetchImpl.mockResolvedValueOnce(actions("No")).mockResolvedValueOnce(actions("Yes"))
      .mockResolvedValueOnce(json({ outcome: "NotCancellable" })).mockResolvedValueOnce(actions("Yes"))
      .mockResolvedValueOnce(json({ outcome: "Cancelled", order: { ...order, status: { stage: "Cancelled" } } }));
    expect((await adapter.cancel(order.id)).cancelled).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await adapter.cancel(order.id)).cancelled).toBe(false);
    expect((await adapter.cancel(order.id)).cancelled).toBe(true);
    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url).split("/").at(-1), init?.method]))
      .toEqual([["actions","GET"],["actions","GET"],["cancel","POST"],["actions","GET"],["cancel","POST"]]);
  });

  it("rejects forged callbacks before I/O and re-reads authoritative state on every replay", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
    await adapter.submit(job, randomUUID());
    const url = new URL(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).callbackUrl);
    const token = url.searchParams.get("token");
    const body = (stage: string) => JSON.stringify({ data: { order: { ...order, status: { stage } } } });
    await expect(adapter.verifyWebhook(body("Complete"), "0".repeat(64))).rejects.toThrow(/token/);
    await expect(adapter.verifyWebhook(body("Complete"), null)).rejects.toThrow(/token/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fetchImpl.mockImplementation(async () => json({ outcome: "Ok", order: { ...order, status: { stage: "Complete" },
      shipments: [{ carrier: { name: "fixture" }, tracking: { number: "fixture", url: "https://example.invalid/" } }] } }));
    const current = await adapter.verifyWebhook(body("Complete"), token);
    expect(current).toMatchObject({ status: "shipped", carrier: "fixture", tracking_number: "fixture" });
    expect(await adapter.verifyWebhook(body("InProgress"), token)).toEqual(current);
    expect(await adapter.verifyWebhook(body("Complete"), token)).toEqual(current);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, merchantReference: "different" } }));
    await expect(adapter.verifyWebhook(body("Complete"), token)).rejects.toThrow(/Mismatched/);
  });

  it("sanitizes non-JSON HTTP errors and exposes Retry-After and timeout", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(new Response("non-json", { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "9" } }));
    await expect(adapter.submit(job, randomUUID())).rejects.toMatchObject({ status: 500, message: "Print provider HTTP 500" });
    await expect(adapter.quote(job)).rejects.toMatchObject({ status: 429, retryAfterMs: 9000 });
    const slow = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), timeoutMs: 10,
      fetchImpl: async (_, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", reject)) });
    await expect(slow.lookup("sample")).rejects.toThrow(/timeout/);
  });

  it("retains ticket evidence and never treats scheduled expiry as deletion", async () => {
    const { adapter } = setup();
    expect(await adapter.requestDeletion(order.id)).toMatchObject({ status: "outstanding", expectedCompletionDays: 45 });
    const dispatched = new ProdigiFulfillmentAdapter({ deletionDispatcher: {
      dispatchDeletionTicket: async () => ({ ticketId: "sample", expectedCompletionDays: 7 }),
    } });
    expect(await dispatched.requestDeletion(order.id)).toMatchObject({ status: "outstanding", ticketId: "sample", expectedCompletionDays: 7 });
  });
});
