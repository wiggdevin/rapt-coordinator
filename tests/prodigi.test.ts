import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProdigiFulfillmentAdapter, prodigiStatus, usdCents } from "../src/print/prodigi.js";
import { job, json } from "./print/fixtures.js";

const details = { downloadAssets: "NotStarted", printReadyAssetsPrepared: "NotStarted",
  allocateProductionLocation: "NotStarted", inProduction: "NotStarted", shipping: "NotStarted" };
const order = { id: "sample-vendor", merchantReference: job.client_order_id, lastUpdated: "2026-12-30T00:00:00Z",
  status: { stage: "InProgress", details } };
const money = (amount: string) => ({ amount, currency: "USD" });

const ctx = { generation: 1 };
function setup() {
  const fetchImpl = vi.fn<typeof fetch>();
  const adapter = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), webhookSecret: randomUUID(),
    callbackBinding: async () => ({ generation: 1, vendorOrderId: order.id }), claimCallback: async () => true,
    callbackBaseUrl: "https://example.invalid/callback", fetchImpl });
  return { adapter, fetchImpl };
}

describe("Prodigi REST v4", () => {
  beforeEach(() => { vi.stubEnv("PRODIGI_BASE_URL", undefined); vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid"); });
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
    vi.stubEnv("PRODIGI_BASE_URL", "https://api.prodigi.com/v4.0/");
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", quotes: [{
      costSummary: { items: money("6.00"), shipping: money("0") },
    }] }));
    expect(await adapter.quote({ ...job, sku: "", copies: 3 })).toMatchObject({ sku: "fixture-sku", unitCostCents: 200 });
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://api.prodigi.com/v4.0/quotes");
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", orders: [] }));
    await new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), baseUrl: "https://api.sandbox.prodigi.com/v4.0/", fetchImpl }).lookup("a");
    expect(fetchImpl.mock.calls[1]![0]).toBe("https://api.sandbox.prodigi.com/v4.0/orders?merchantReferences=a");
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
      expect(await adapter.submit(job, key, ctx)).toMatchObject({ status: "accepted", vendorOrderId: order.id });
      const [url, init] = fetchImpl.mock.calls.at(-1)!;
      expect(url).toMatch(/v4.0\/orders$/);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("Idempotency-Key") === key).toBe(true);
      expect(JSON.parse(String(init?.body)).idempotencyKey === key).toBe(true);
    }
    await expect(adapter.submit({ ...job, fulfillment_mode: "direct_gift_mail" }, key)).rejects.toThrow(/validation/);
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
    await expect(adapter.lookupByVendorId(order.id, "different")).rejects.toThrow(/order_mismatch/);
  });

  it("distinguishes preparation, production, shipping and terminal stages", () => {
    expect(prodigiStatus(order.status)).toBe("accepted");
    for (const [step, value, expected] of [
      ["downloadAssets", "InProgress", "accepted"], ["inProduction", "InProgress", "in_production"],
      ["shipping", "Complete", "in_production"], ["downloadAssets", "Error", "accepted"],
    ] as const) expect(prodigiStatus({ stage: "InProgress", details: { [step]: value } })).toBe(expected);
    expect(prodigiStatus({ stage: "Cancelled" })).toBe("cancelled");
    expect(prodigiStatus({ stage: "Complete" })).toBe("shipped");
  });

  it("checks actions and requires an actual cancellation outcome", async () => {
    const { adapter, fetchImpl } = setup();
    const actions = (isAvailable: string) => json({ outcome: "Ok", cancel: { isAvailable },
      changeRecipientDetails: { isAvailable: "Yes" }, changeShippingMethod: { isAvailable: "Yes" },
      changeMetaData: { isAvailable: "Yes" } });
    const cancelled = { ...order, status: { stage: "Cancelled" } };
    for (const outcome of ["failedToCancel", "actionNotAvailable", "Cancelled"]) {
      fetchImpl.mockResolvedValueOnce(actions("Yes")).mockResolvedValueOnce(json({ outcome, order: cancelled }))
        .mockResolvedValueOnce(json({ outcome: "Ok", order }));
      expect((await adapter.cancel(order.id)).cancelled).toBe(false);
    }
    fetchImpl.mockResolvedValueOnce(actions("No")).mockResolvedValueOnce(json({ outcome: "Ok", order: cancelled }))
      .mockResolvedValueOnce(actions("Yes")).mockRejectedValueOnce(new Error("lost reply"))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: cancelled }))
      .mockResolvedValueOnce(actions("No")).mockResolvedValueOnce(json({ outcome: "Ok", order: { ...cancelled, id: "other" } }));
    expect((await adapter.cancel(order.id)).cancelled).toBe(true);
    expect((await adapter.cancel(order.id)).cancelled).toBe(true);
    await expect(adapter.cancel(order.id)).rejects.toThrow(/order_mismatch/);
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(4);
  });

  it("rejects forged callbacks before I/O and re-reads authoritative state on every replay", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
    await adapter.submit(job, randomUUID(), ctx);
    const url = new URL(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).callbackUrl);
    const token = url.searchParams.get("token");
    const body = (stage: string) => JSON.stringify({ data: { order: { ...order, status: { stage } } } });
    await expect(adapter.verifyWebhook(body("Complete"), "0".repeat(64))).rejects.toThrow(/invalid_callback/);
    await expect(adapter.verifyWebhook(body("Complete"), null)).rejects.toThrow(/invalid_callback/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fetchImpl.mockImplementation(async () => json({ outcome: "Ok", order: { ...order, status: { stage: "Complete" },
      shipments: [{ status: "Shipped", carrier: { name: "fixture" }, tracking: { number: "fixture", url: "https://example.invalid/" } }] } }));
    const current = await adapter.verifyWebhook(body("Complete"), token);
    expect(current).toMatchObject({ status: "shipped", carrier: "fixture", tracking_number: "fixture" });
    expect(await adapter.verifyWebhook(body("InProgress"), token)).toEqual(current);
    expect(await adapter.verifyWebhook(body("Complete"), token)).toEqual(current);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, merchantReference: "different" } }));
    await expect(adapter.verifyWebhook(body("Complete"), token)).rejects.toThrow(/order_mismatch/);
  });

  it("sanitizes non-JSON HTTP errors and exposes Retry-After and timeout", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(new Response("non-json", { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "9" } }));
    await expect(adapter.submit(job, randomUUID(), ctx)).rejects.toMatchObject({ status: 500, message: "Print provider HTTP 500" });
    await expect(adapter.quote(job)).rejects.toMatchObject({ status: 429, retryAfterMs: 9000 });
    const slow = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), timeoutMs: 10,
      fetchImpl: async (_, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", reject)) });
    await expect(slow.lookup("sample")).rejects.toThrow(/timeout/);
  });

  it("retains ticket evidence and never treats scheduled expiry as deletion", async () => {
    const { adapter } = setup();
    await expect(adapter.requestDeletion(order.id)).rejects.toThrow(/missing_dispatcher/);
    const dispatched = new ProdigiFulfillmentAdapter({ deletionDispatcher: {
      dispatchDeletionTicket: async id => { expect(id).toBe(order.id); return { ticketId: "sample", expectedCompletionDays: 7 }; },
    } });
    expect(await dispatched.requestDeletion(order.id)).toMatchObject({ status: "outstanding", ticketId: "sample", expectedCompletionDays: 7 });
  });

  it("pins HTTPS origins, rejects contradictory sandbox settings and supports explicit production", async () => {
    for (const baseUrl of ["http://api.prodigi.com/v4.0", "https://example.invalid/v4.0", "https://api.prodigi.com/v4.0?x"])
      expect(() => new ProdigiFulfillmentAdapter({ baseUrl })).toThrow(/configuration/);
    expect(() => new ProdigiFulfillmentAdapter({ sandbox: true, baseUrl: "https://api.prodigi.com/v4.0" })).toThrow();
    expect(() => new ProdigiFulfillmentAdapter({ sandbox: false, baseUrl: "https://api.sandbox.prodigi.com/v4.0" })).toThrow();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ outcome: "Ok", orders: [] }));
    await new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), sandbox: false, fetchImpl }).lookup("fixture");
    expect(fetchImpl.mock.calls[0]![0]).toMatch(/^https:\/\/api\.prodigi\.com\/v4.0\//);
  });

  it("requires allowlisted HTTPS artwork and the exact qualified gift pair", async () => {
    const { adapter, fetchImpl } = setup();
    for (const artwork_url of ["http://example.invalid/a", "file:///a", "https://other.invalid/a", "https://user@example.invalid/a"])
      await expect(adapter.submit({ ...job, artwork_url }, randomUUID(), ctx)).rejects.toThrow(/validation/);
    const direct = { ...job, fulfillment_mode: "direct_gift_mail" as const, recipient: { ...job.recipient, country_code: "GB" } };
    await expect(adapter.quote(direct)).rejects.toThrow(/validation/);
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", undefined);
    await expect(adapter.submit(job, randomUUID(), ctx)).rejects.toThrow(/validation/);
    expect(fetchImpl).not.toHaveBeenCalled();
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid");
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
    await adapter.submit({ ...direct, sku: "GLOBAL-GRE-MOH-7X5-DIR" }, randomUUID(), ctx);
  });

  it("normalizes addresses, omits US contact details and rejects invalid destinations before payment", async () => {
    const { adapter, fetchImpl } = setup();
    for (const change of [{ name: " " }, { line1: "\n" }, { city: "x".repeat(101) }, { state: undefined }, { country_code: "ZZ" }])
      await expect(adapter.quote({ ...job, recipient: { ...job.recipient, ...change } })).rejects.toThrow(/validation/);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
    await adapter.submit({ ...job, recipient: { ...job.recipient, name: " fixture ", country_code: "us", phone: "fixture" } }, randomUUID(), ctx);
    const r = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).recipient;
    expect(r).toMatchObject({ name: "fixture", address: { countryCode: "US" } });
    expect(r.phoneNumber).toBeUndefined();
  });

  it("flags OnHold and CreatedWithIssues and refuses tax, currency and availability surprises", async () => {
    const { adapter, fetchImpl } = setup();
    const issues = [{ errorCode: "RequiresPaymentAuthorisation" }];
    fetchImpl.mockResolvedValueOnce(json({ outcome: "OnHold", order: { id: order.id } }))
      .mockResolvedValueOnce(json({ outcome: "CreatedWithIssues", order: { ...order, status: { ...order.status, issues } } }));
    for (const attention of ["on_hold", "vendor_issues"])
      expect(await adapter.submit(job, randomUUID(), ctx)).toMatchObject({ vendorOrderId: order.id, attention });
    const summary = { items: money("2"), shipping: money("5") };
    for (const [costSummary, warnings] of [[summary, issues], [{ ...summary, totalTax: money("0.70") }, []],
      [{ ...summary, shipping: { currency: "GBP", amount: "5" } }, []], [{ ...summary, totalCost: money("8") }, []]]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", issues: warnings, quotes: [{ costSummary }] }));
      await expect(adapter.quote(job)).rejects.toThrow();
    }
  });

  it("fails closed on unknown stages, details, shipments and contradictory completion", async () => {
    const { adapter, fetchImpl } = setup();
    expect(() => prodigiStatus({ stage: "Bogus", details: { shipping: "Complete" } })).toThrow();
    expect(() => prodigiStatus({ stage: "InProgress", details: { shipping: "Bogus" } })).toThrow();
    for (const status of ["Cancelled", "Processing", "Unknown"]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, status: { stage: "Complete" }, shipments: [{ status }] } }));
      await expect(adapter.lookupByVendorId(order.id, job.client_order_id)).rejects.toThrow();
    }
  });

  it("binds callbacks to generation and stored ID, rotates secrets, gates reads and preserves split shipments", async () => {
    const old = randomUUID();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ outcome: "Created", order }));
    const config = { apiKey: randomUUID(), callbackBaseUrl: "https://example.invalid/callback", fetchImpl };
    vi.stubEnv("PRINT_CALLBACK_TOKEN_SECRET", undefined);
    await expect(new ProdigiFulfillmentAdapter(config).submit(job, randomUUID(), ctx)).rejects.toThrow(/configuration/);
    await new ProdigiFulfillmentAdapter({ ...config, webhookSecret: old }).submit(job, randomUUID(), ctx);
    const url = new URL(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).callbackUrl);
    const token = url.searchParams.get("token");
    const body = JSON.stringify({ data: { order } });
    let generation = 2;
    const claimCallback = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    vi.stubEnv("PRINT_CALLBACK_TOKEN_SECRET_PREVIOUS", old);
    const adapter = new ProdigiFulfillmentAdapter({ ...config, webhookSecret: randomUUID(), claimCallback,
      callbackBinding: async () => ({ generation, vendorOrderId: order.id }) });
    await expect(adapter.verifyWebhook(body, token)).rejects.toThrow(/invalid_callback/);
    generation = 1;
    await expect(adapter.verifyWebhook(body.replace(order.id, "other"), token)).rejects.toThrow(/invalid_callback/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const shipments = [{ status: "Cancelled" }, ...["javascript:void(0)", "www.example.invalid", "https://example.invalid/"]
      .map((url, i) => ({ status: "Shipped", tracking: { number: String(i), url } }))];
    fetchImpl.mockImplementation(async () => json({ outcome: "Ok", order: { ...order, shipments } }));
    const event = await adapter.verifyWebhook(body, token);
    expect(event.shipments?.map(s => s.trackingUrl)).toEqual([undefined, undefined, "https://example.invalid/"]);
    expect(event.tracking_number).toBe("0");
    await expect(adapter.verifyWebhook(body, token)).rejects.toThrow(/callback_throttled/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((await adapter.lookupByVendorId(order.id, job.client_order_id))?.shipments).toEqual(event.shipments);
  });

  it("caps Retry-After and bodies, refuses redirects, wrong 404s and invalid JSON without echoes", async () => {
    const { adapter, fetchImpl } = setup();
    for (const value of ["99999999", "Wed, 01 Jan 2999 00:00:00 GMT"]) {
      fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": value } }));
      await expect(adapter.lookup("fixture")).rejects.toMatchObject({ retryAfterMs: 3600000 });
    }
    fetchImpl.mockResolvedValueOnce(new Response("x".repeat(1048577)))
      .mockResolvedValueOnce(new Response("<html>"))
      .mockResolvedValueOnce(json({ outcome: "EndpointDoesNotExist" }, 404))
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockResolvedValueOnce(json({ outcome: "untrusted-text" }));
    for (const code of ["response_too_large", "invalid_response", "HTTP 404", "HTTP 302", "invalid_response"])
      await expect(adapter.lookupByVendorId(order.id, job.client_order_id)).rejects.toThrow(code);
    expect(fetchImpl.mock.calls.every(([,init]) => init?.redirect === "manual")).toBe(true);
  });

  it("allows 95 seconds for create and propagates abort to reads", async () => {
    const { adapter, fetchImpl } = setup();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
      await adapter.submit(job, randomUUID(), ctx);
      expect(timeout).toHaveBeenCalledWith(95000);
      const controller = new AbortController();
      fetchImpl.mockImplementationOnce(async (_, init) => {
        controller.abort();
        expect(init?.signal?.aborted).toBe(true);
        return json({ outcome: "Ok", orders: [] });
      });
      await adapter.lookup("fixture", { signal: controller.signal });
    } finally { timeout.mockRestore(); }
  });
});
