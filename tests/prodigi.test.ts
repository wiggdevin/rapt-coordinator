import { createHmac, randomUUID } from "node:crypto";
import { failure, requestJson } from "../src/print/http.js";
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
  beforeEach(() => { vi.stubEnv("PRODIGI_BASE_URL", undefined); vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid/print/"); });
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

  it("rejects invalid identifiers before requests, callback binding or claims", async () => {
    const fetchImpl = vi.fn<typeof fetch>(), callbackBinding = vi.fn(), claimCallback = vi.fn();
    const adapter = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), webhookSecret: randomUUID(),
      callbackBinding, claimCallback, fetchImpl });
    for (const id of ["", "a/b", "a\\b", "a b", "a?b", "a#b", "a%2Fb", "a&b", "a\n", "a\0b", "x".repeat(121)]) {
      await expect(adapter.submit({ ...job, client_order_id: id }, randomUUID(), ctx)).rejects.toThrow("validation");
      await expect(adapter.submit(job, id, ctx)).rejects.toThrow("validation");
      await expect(adapter.lookup(id)).rejects.toThrow("validation");
      await expect(adapter.lookupByVendorId(id, job.client_order_id)).rejects.toThrow("validation");
      await expect(adapter.lookupByVendorId(order.id, id)).rejects.toThrow("validation");
      await expect(adapter.cancel(id)).rejects.toThrow("validation");
      for (const patch of [{ id }, { merchantReference: id }]) {
        const raw = JSON.stringify({ data: { order: { ...order, ...patch } } });
        await expect(adapter.verifyWebhook(raw, "0".repeat(64))).rejects.toThrow("invalid_callback");
      }
    }
    expect(callbackBinding).not.toHaveBeenCalled();
    expect(claimCallback).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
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

  it.each(["a%5C..%5Cprivate", "a%252Fb", "", "/", "%20", "%E2%80%8B", "..%00/private", "%0d%0a/a",
    ".;/private/a", "..;/private/a", "..%3B/private/a", "%c0%ae%c0%ae/private"])("rejects encoded artwork path %s", async path => {
    const { adapter, fetchImpl } = setup();
    const artwork_url = "https://example.invalid/print/" + path;
    await expect(adapter.submit({ ...job, artwork_url }, randomUUID(), ctx)).rejects.toThrow("validation");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a root-only artwork prefix", async () => {
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid/");
    await expect(setup().adapter.submit(job, randomUUID(), ctx)).rejects.toThrow("validation");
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
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid/print/");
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

  it("preserves lowercase onhold with only a vendor id", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "onhold", order: { id: order.id } }));
    await expect(adapter.submit(job, randomUUID(), ctx)).resolves.toMatchObject({ vendorOrderId: order.id, attention: "on_hold" });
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

  it("leaves the callback claim available after failed or mismatched reads", async () => {
    const webhookSecret = randomUUID(), fetchImpl = vi.fn<typeof fetch>(), claimCallback = vi.fn(async () => true);
    const adapter = new ProdigiFulfillmentAdapter({ apiKey: randomUUID(), webhookSecret, fetchImpl, claimCallback,
      callbackBinding: async () => ({ generation: 1, vendorOrderId: order.id }) });
    const token = createHmac("sha256", webhookSecret).update(JSON.stringify(["prodigi", order.merchantReference, 1])).digest("hex");
    const verify = () => adapter.verifyWebhook(JSON.stringify({ data: { order } }), token);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "EntityNotFound" }, 404))
      .mockResolvedValueOnce(json({}, 503));
    await expect(verify()).rejects.toThrow("order_mismatch");
    await expect(verify()).rejects.toMatchObject({ status: 503 });
    for (const patch of [{ id: "other" }, { merchantReference: "other" }]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, ...patch } }));
      await expect(verify()).rejects.toThrow("order_mismatch");
    }
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, lastUpdated: null } }));
    await expect(verify()).rejects.toThrow("invalid_response");
    expect(claimCallback).not.toHaveBeenCalled();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order }));
    await expect(verify()).resolves.toMatchObject({ vendor_order_id: order.id });
    expect(claimCallback).toHaveBeenCalledExactlyOnceWith(order.id);
  });

  it("binds callbacks to generation and stored ID, rotates secrets, throttles replays and preserves split shipments", async () => {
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
    expect(claimCallback).toHaveBeenCalledExactlyOnceWith(order.id);
    await expect(adapter.verifyWebhook(body, token)).rejects.toThrow(/callback_throttled/);
    expect(claimCallback).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect((await adapter.lookupByVendorId(order.id, job.client_order_id))?.shipments).toEqual(event.shipments);
  });

  it("caps Retry-After and bodies, refuses redirects, wrong 404s and invalid JSON without echoes", async () => {
    const { adapter, fetchImpl } = setup();
    for (const value of ["99999999", "Tue, 01 Jan 2999 00:00:00 GMT"]) {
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

  it("retries only InProgress conflicts with the original key and treats oversized 503 as transient", async () => {
    const { adapter, fetchImpl } = setup(), key = randomUUID();
    for (const [response, retry] of [[json({ outcome: "InProgress" }, 409), true], [json({ outcome: "Conflict" }, 409), false],
      [new Response("x".repeat(1048577), { status: 503 }), true]] as const) {
      fetchImpl.mockResolvedValueOnce(response);
      const result = await adapter.submit(job, key, ctx).catch(error => failure(error, 0));
      expect.soft(result).toMatchObject({ retry, code: "http_" + response.status });
      expect(JSON.parse(String(fetchImpl.mock.lastCall?.[1]?.body)).idempotencyKey).toBe(key);
    }
  });

  it("retains identity on unreadable recovery and create states", async () => {
    const { adapter, fetchImpl } = setup();
    for (const patch of [{ status: { stage: "Unknown" } }, { issues: "bad" }, { shipments: null },
      { status: { ...order.status, details: null } }, { status: { ...order.status, details: { shipping: "New" } } }]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", orders: [{ ...order, ...patch }] }));
      await expect.soft(adapter.lookup(job.client_order_id)).resolves.toMatchObject({ vendorOrderId: order.id, attention: "unknown_status" });
    }
    for (const reply of [{ order: { id: "fixture.id" } }, { order: { id: "fixture+id" } }, { order }, { outcome: "Created", issues: "bad", order },
      { outcome: "Created", order: { ...order, merchantReference: null } }, { outcome: "Created", issues: [{}], order },
      { outcome: "Created", order: { ...order, status: null } }]) {
      fetchImpl.mockResolvedValueOnce(json(reply));
      await expect.soft(adapter.submit(job, randomUUID(), ctx)).resolves.toMatchObject({ vendorOrderId: reply.order.id, attention: "unknown_status" });
    }
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order: { ...order, merchantReference: "other" } }));
    await expect(adapter.submit(job, randomUUID(), ctx)).rejects.toThrow("order_mismatch");
  });

  it("sends the checked artwork URL and enforces each gift pairing", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
    await adapter.submit({ ...job, artwork_url: "https://example.invalid/print\\@evil.example/a" }, randomUUID(), ctx);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).items[0].assets[0].url).toBe("https://example.invalid/print/@evil.example/a");
    const direct = { ...job, sku: "GLOBAL-GRE-MOH-7X5-DIR" };
    for (const invalid of [direct, { ...direct, fulfillment_mode: "direct_gift_mail" as const,
      recipient: { ...direct.recipient, country_code: "CA" } }])
      await expect(adapter.submit(invalid, randomUUID(), ctx)).rejects.toThrow("validation");
  });

  it("detects independent issue sources on creates and polls", async () => {
    const { adapter, fetchImpl } = setup();
    const issues = [{ errorCode: "PaymentRequired" }];
    for (const current of [{ ...order, issues }, { ...order, status: { ...order.status, issues } },
      { ...order, status: { ...order.status, details: { shipping: "Error" } } }]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: current }));
      expect((await adapter.lookupByVendorId(order.id, job.client_order_id))?.attention).toBe("vendor_issues");
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order: current }));
      expect((await adapter.submit(job, randomUUID(), ctx)).attention).toBe("vendor_issues");
    }
    for (const reply of [{ outcome: "CreatedWithIssues", order }, { outcome: "Created", issues, order }]) {
      fetchImpl.mockResolvedValueOnce(json(reply));
      expect((await adapter.submit(job, randomUUID(), ctx)).attention).toBe("vendor_issues");
    }
  });

  it("rejects inconsistent item totals, branding and unexplained quote issues", async () => {
    const { adapter, fetchImpl } = setup();
    const summary = { items: money("6.75"), shipping: money("5") };
    for (const [outcome, costSummary] of [["Created", { ...summary, items: money("9") }],
      ["Created", { ...summary, branding: money("1") }], ["CreatedWithIssues", summary]]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome, quotes: [{ costSummary, items: [{ unitCost: money("2.25") }] }] }));
      await expect.soft(adapter.quote({ ...job, copies: 3 })).rejects.toThrow("vendor_attention");
    }
  });

  it("confirms cancellation with new details and propagates a lost unconfirmed reply", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockRejectedValueOnce(new Error()).mockResolvedValueOnce(json({ outcome: "Ok", order }));
    await expect(adapter.cancel(order.id)).rejects.toMatchObject({ status: 0 });
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "No" } }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, status: { stage: "Cancelled", details: { shipping: "New" } } } }));
    expect(await adapter.cancel(order.id)).toEqual({ cancelled: true });
  });

  it("rejects invalid JSON directly and handles mixed-case missing entities", async () => {
    await expect(requestJson({ fetchImpl: async () => new Response("<html>") }, "https://example.invalid", {})).rejects.toThrow("invalid_response");
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "entityNotFound" }, 404));
    expect(await adapter.lookupByVendorId(order.id, job.client_order_id)).toBeNull();
  });

  it("filters cancelled shipments and tracking userinfo and checks nonterminal shipment enums", async () => {
    const { adapter, fetchImpl } = setup();
    const read = () => adapter.lookupByVendorId(order.id, job.client_order_id);
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, shipments: [
      { status: "Processing", cancelled: true }, { status: "Shipped", tracking: { url: "https://example@tracking.invalid" } },
    ] } })).mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, shipments: [{ status: "New" }] } }));
    const result = await read();
    expect(result?.shipments).toHaveLength(1);
    expect(result?.shipments?.[0]?.trackingUrl).toBeUndefined();
    await expect(read()).rejects.toThrow("invalid_response");
  });

  it("binds vendor in token, requires HTTPS and callback gate, sanitizes missing dates", async () => {
    const webhookSecret = randomUUID(), fetchImpl = vi.fn<typeof fetch>();
    const config = { apiKey: randomUUID(), webhookSecret, fetchImpl, callbackBinding: async () => ({ generation: 1, vendorOrderId: order.id }) };
    const callbackToken = createHmac("sha256", webhookSecret).update(JSON.stringify(["prodigi", order.merchantReference, 1])).digest("hex");
    const raw = JSON.stringify({ data: { order } });
    await expect(new ProdigiFulfillmentAdapter({ ...config, callbackBaseUrl: "http://example.invalid" })
      .submit(job, randomUUID(), ctx)).rejects.toThrow("configuration");
    await expect(new ProdigiFulfillmentAdapter(config).verifyWebhook(raw, callbackToken)).rejects.toThrow("callback_throttled");
    expect(fetchImpl).not.toHaveBeenCalled();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, lastUpdated: null } }));
    await expect(new ProdigiFulfillmentAdapter({ ...config, claimCallback: async () => true })
      .verifyWebhook(raw, callbackToken)).rejects.toThrow("invalid_response");
  });

  it("validates ticket metadata and prevents a dispatcher overriding outstanding", async () => {
    for (const [ticketId, expectedCompletionDays] of [["", 2], ["fixture", 0], ["fixture", 1.5], ["fixture", 2]] as const) {
      const adapter = new ProdigiFulfillmentAdapter({ deletionDispatcher: { dispatchDeletionTicket: async () => ({
        ticketId, expectedCompletionDays, status: "confirmed", vendorOrderId: "other",
      }) } });
      const request = adapter.requestDeletion(order.id);
      if (ticketId && expectedCompletionDays === 2) await expect(request).resolves.toMatchObject({ status: "outstanding", vendorOrderId: order.id });
      else await expect(request).rejects.toThrow("invalid_response");
    }
  });

  it("rejects zero-width recipient text before trimming or omitting fields", async () => {
    const { adapter, fetchImpl } = setup();
    for (const patch of [{ name: "\u200b" }, { line1: "fi\u200cxture" }, { line2: "\u200d" },
      { city: "fi\u2060xture" }, { email: "\ufeff" }, { phone: "\u200b" },
      { name: "\u034f" }, { name: "\u3164" }, { name: "\u2800" }, { name: "\ufe0f" },
      { city: "a\u2028b" }, { line1: "a\u2029b" }, { name: "\ud800" }, { name: "\udfff" },
      { name: "\ufe00" }, { name: "\u{e0100}" }, { name: "\u180b" }, { name: "\u17b4" }, { name: "\u17b5" },
      { name: "\u115f" }, { name: "\u1160" }, { name: "\uffa0" }])
      await expect(adapter.quote({ ...job, recipient: { ...job.recipient, ...patch } })).rejects.toThrow("validation");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("allows visible international recipient text", async () => {
    const { adapter, fetchImpl } = setup();
    for (const name of ["Café", "한글", "日本語", "Карта", "Κάρτα", "بطاقة", "כרטיס"]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
      await expect(adapter.submit({ ...job, recipient: { ...job.recipient, name } }, randomUUID(), ctx))
        .resolves.toMatchObject({ vendorOrderId: order.id });
    }
  });

  it("validates ISO assignments, ZIP and control characters before trimming and omits blank email", async () => {
    const { adapter, fetchImpl } = setup();
    for (const patch of [{ postal_code: "ABC" }, { postal_code: "9021" }, { country_code: "UK" }, { country_code: "SU" },
      { name: "\nfixture" }, { city: "fi\u202exture" }, { state: "\u0085CA" }]) {
      await expect.soft(adapter.quote({ ...job, recipient: { ...job.recipient, ...patch } })).rejects.toThrow("validation");
    }
    expect.soft(fetchImpl).not.toHaveBeenCalled();
    for (const patch of [{ postal_code: "00000-0000" }, { country_code: "GB", email: "" }]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
      await adapter.submit({ ...job, recipient: { ...job.recipient, ...patch } }, randomUUID(), ctx);
      expect(JSON.parse(String(fetchImpl.mock.lastCall?.[1]?.body)).recipient.email).toBeUndefined();
    }
  });

  it("requires a print-only host and case-sensitive path boundary, including port and password", async () => {
    const { adapter, fetchImpl } = setup();
    for (const url of ["https://example.invalid/scans/a", "https://example.invalid/print-extra/a",
      "https://example.invalid/PRINT/a", "https://example.invalid/print/%2e%2e/private",
      "https://example.invalid/print/a%2F..%2Fprivate", "https://example.invalid:8443/print/a",
      "https://:p@example.invalid/print/a", "https://other.invalid/print/a"]) {
      await expect(adapter.submit({ ...job, artwork_url: url }, randomUUID(), ctx)).rejects.toThrow("validation");
    }
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid");
    await expect(adapter.submit(job, randomUUID(), ctx)).rejects.toThrow("validation");
    expect(fetchImpl).not.toHaveBeenCalled();
    vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "other.invalid/art, EXAMPLE.invalid/print");
    fetchImpl.mockResolvedValueOnce(json({ outcome: "created", order }));
    expect((await adapter.submit(job, randomUUID(), ctx)).vendorOrderId).toBe(order.id);
  });

  it("classifies unreadable 2xx creates as uncertain", async () => {
    const { adapter, fetchImpl } = setup();
    for (const reply of [new Response("<html>"), new Response('{"order":'), new Response("x".repeat(1048577)), json({})]) {
      fetchImpl.mockResolvedValueOnce(reply);
      expect(await adapter.submit(job, "fixture", ctx).catch(error => failure(error, 0)))
        .toEqual({ code: "uncertain_create", retry: true });
    }
  });

  it.each(["actions", "cancel", "confirmation"])("retries unreadable %s without reporting a cancellation result", async step => {
    for (const bad of [new Response(""), new Response("<html>"), new Response("x".repeat(1048577)), json(null), json({}),
      json({ outcome: "", cancel: {} })]) {
      const { adapter, fetchImpl } = setup();
      if (step !== "actions") fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }));
      if (step === "confirmation") fetchImpl.mockResolvedValueOnce(json({ outcome: "Cancelled" }));
      fetchImpl.mockResolvedValueOnce(bad);
      if (step === "cancel") fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", order }));
      expect(await adapter.cancel(order.id).catch(error => failure(error, 0))).toEqual({ code: "uncertain_cancel", retry: true });
      expect(fetchImpl).toHaveBeenCalledTimes(step === "actions" ? 1 : 3);
    }
  });

  it("confirms an unreadable cancellation with a single order GET", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(new Response(""))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: { ...order, status: { stage: "Cancelled" } } }));
    await expect(adapter.cancel(order.id)).resolves.toEqual({ cancelled: true });
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      `/v4.0/orders/${order.id}/actions`, `/v4.0/orders/${order.id}/actions/cancel`, `/v4.0/orders/${order.id}`,
    ]);
  });

  function confirmCancel(confirmation: Response | "timeout", post: Response | "timeout" = new Response("")) {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }));
    for (const response of [post, confirmation]) {
      if (response === "timeout") fetchImpl.mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
      else fetchImpl.mockResolvedValueOnce(response);
    }
    return adapter.cancel(order.id);
  }

  it.each(["timeout", 400, 401, 403, 404, 500, 502, 503] as const)("keeps the cancellation retry budget after confirmation HTTP %s", async status => {
    const result = await confirmCancel(status === "timeout" ? status : new Response("<html>", { status }))
      .catch(error => failure(error, 3));
    expect(result).toEqual({ code: "uncertain_cancel", retry: true });
  });

  it.each([["timeout", 403], [502, 403], [502, 404]] as const)(
    "retries ambiguous cancellation POST %s after confirmation HTTP %i", async (post, status) => {
      const result = await confirmCancel(new Response(null, { status }),
        post === "timeout" ? post : new Response(null, { status: post })).catch(error => failure(error, 3));
      expect(result).toEqual({ code: "uncertain_cancel", retry: true });
    });

  it("keeps a definite POST rejection distinct from an ambiguous cancel", async () => {
    await expect(confirmCancel(new Response(null, { status: 403 }), new Response(null, { status: 400 })))
      .rejects.toMatchObject({ status: 403 });
  });

  it("preserves throttling and identity errors after an unreadable cancel", async () => {
    await expect(confirmCancel(new Response(null, { status: 429 }))).rejects.toMatchObject({ status: 429 });
    await expect(confirmCancel(new Response(null, { status: 503, headers: { "Retry-After": "8" } })))
      .rejects.toMatchObject({ status: 503, retryAfterMs: 8000 });
    await expect(confirmCancel(json({ outcome: "Ok", order: { ...order, id: "different" } })))
      .rejects.toThrow("order_mismatch");
  });

  it("rejects invalid action availability before posting", async () => {
    for (const cancel of [{ isAvailable: " " }, { isAvailable: null }, {}]) {
      const { adapter, fetchImpl } = setup();
      fetchImpl.mockResolvedValueOnce(json({ outcome: "Ok", cancel }));
      await expect(adapter.cancel(order.id)).rejects.toThrow("uncertain_cancel");
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  });

  it("skips POST only on exact No and preserves cancellation throttling", async () => {
    const { adapter, fetchImpl } = setup();
    for (const isAvailable of ["yes", "NO", "new"]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "ok", cancel: { isAvailable } }))
        .mockResolvedValueOnce(json({ outcome: "Cancelled" }))
        .mockResolvedValueOnce(json({ outcome: "oK", order: { ...order, status: { stage: "Cancelled" } } }));
      expect(await adapter.cancel(order.id)).toEqual({ cancelled: true });
      expect(fetchImpl.mock.calls.slice(-3).map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET"]);
    }
    fetchImpl.mockClear().mockResolvedValueOnce(json({ outcome: "ok", cancel: { isAvailable: "Yes" } }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(adapter.cancel(order.id)).rejects.toMatchObject({ status: 429 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("accepts null issues on the envelope, order, status and quote", async () => {
    const { adapter, fetchImpl } = setup();
    const wire = { ...order, issues: null, status: { ...order.status, issues: null } };
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", issues: null, order: wire }))
      .mockResolvedValueOnce(json({ outcome: "Ok", order: wire }))
      .mockResolvedValueOnce(json({ outcome: "Created", issues: null,
        quotes: [{ issues: null, costSummary: { items: money("2"), shipping: money("5") } }] }));
    expect((await adapter.submit(job, randomUUID(), ctx)).attention).toBeUndefined();
    expect((await adapter.lookupByVendorId(order.id, order.merchantReference))?.status).toBe("accepted");
    expect((await adapter.quote(job)).unitCostCents).toBe(200);
  });

  it("rejects an unsuccessful empty reference search", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "InternalServerError", orders: [] }));
    await expect(adapter.lookup("fixture")).rejects.toThrow("invalid_response");
  });

  it("retries a rejected lookup fetch as timeout", async () => {
    const { adapter, fetchImpl } = setup();
    fetchImpl.mockRejectedValueOnce(new Error("offline"));
    expect(await adapter.lookup("fixture").catch(error => failure(error, 0))).toEqual({ code: "timeout", retry: true });
  });

  it("normalizes outcome case, scopes tax warnings and requests USD", async () => {
    const { adapter, fetchImpl } = setup();
    const quotes = [{ costSummary: { items: money("2"), shipping: money("5") } }];
    const issues = [{ errorCode: "destinationCountryCode.UsSalesTaxWarning" }];
    fetchImpl.mockResolvedValueOnce(json({ outcome: "created", quotes }))
      .mockResolvedValueOnce(json({ outcome: "createdwithissues", quotes, issues }));
    expect((await adapter.quote(job)).currency).toBe("USD");
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).currencyCode).toBe("USD");
    await expect(adapter.quote({ ...job, recipient: { ...job.recipient, country_code: "GB" } })).rejects.toThrow("vendor_attention");
    for (const outcome of ["cReAtEd", "alreadyexists"]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome, order }));
      expect((await adapter.submit(job, randomUUID(), ctx)).attention).toBeUndefined();
    }
    fetchImpl.mockResolvedValueOnce(json({ outcome: "ok", orders: [] }));
    const ref = "A_1-" + "a".repeat(116);
    expect(await adapter.lookup(ref)).toBeNull();
    expect(new URL(String(fetchImpl.mock.lastCall?.[0])).search).toBe("?merchantReferences=" + ref);
    for (const patch of [{ orders: [order], hasMore: true }, { orders: [order, order] }]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "ok", ...patch }));
      await expect(adapter.lookup(job.client_order_id)).rejects.toThrow("order_mismatch");
    }
  });

  it("matches the complete download warning code including the order prefix", async () => {
    const { adapter, fetchImpl } = setup();
    for (const errorCode of ["order.items.assets.NotDownloaded", "items.assets.NotDownloadedX"]) {
      fetchImpl.mockResolvedValueOnce(json({ outcome: "CreatedWithIssues", order, issues: [{ errorCode }] }));
      const result = await adapter.submit(job, randomUUID(), ctx);
      if (errorCode.endsWith("X")) expect(result.attention).toBe("vendor_issues");
      else {
        expect(result.warning).toBe("asset_download");
        expect(result.attention).toBeUndefined();
      }
    }
  });

  it("separates abort during the deletion fence from abort after POST", async () => {
    const { adapter, fetchImpl } = setup();
    const controller = new AbortController();
    await expect(adapter.submit(job, randomUUID(), { ...ctx, signal: controller.signal,
      beforeSubmit: async () => { controller.abort(); return true; } })).rejects.toThrow(/abort/i);
    expect(fetchImpl).not.toHaveBeenCalled();
    const sent = new AbortController();
    fetchImpl.mockImplementationOnce(async (_, init) => {
      sent.abort();
      init?.signal?.throwIfAborted();
      return json({ outcome: "Created", order });
    });
    expect((await adapter.submit(job, randomUUID(), { ...ctx, signal: sent.signal })).vendorOrderId).toBe(order.id);
  });

  it("rejects forged tokens identically for unknown, pending and bound callbacks", async () => {
    const webhookSecret = randomUUID(), claimCallback = vi.fn(), fetchImpl = vi.fn<typeof fetch>();
    const raw = JSON.stringify({ data: { order } });
    const stale = createHmac("sha256", webhookSecret).update(JSON.stringify(["prodigi", order.merchantReference, 1])).digest("hex");
    for (const binding of [null, { generation: 2, vendorOrderId: null }, { generation: 2, vendorOrderId: order.id }]) {
      const adapter = new ProdigiFulfillmentAdapter({ webhookSecret, callbackBinding: async () => binding, claimCallback, fetchImpl });
      for (const token of ["0".repeat(64), stale])
        expect(await adapter.verifyWebhook(raw, token).catch(error => failure(error, 0)))
          .toEqual({ code: "invalid_callback", retry: false });
    }
    expect(claimCallback).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects malformed callback shapes before resolving a binding", async () => {
    const callbackBinding = vi.fn();
    const adapter = new ProdigiFulfillmentAdapter({ callbackBinding });
    for (const body of [{}, null, [], { data: {} }, { data: { order: null } }])
      await expect(adapter.verifyWebhook(JSON.stringify(body), "0".repeat(64))).rejects.toThrow("invalid_callback");
    expect(callbackBinding).not.toHaveBeenCalled();
  });

  it("limits callback bytes before parsing, distinguishes early binding and includes all shipments in event identity", async () => {
    const webhookSecret = randomUUID(), fetchImpl = vi.fn<typeof fetch>();
    const callbackBinding = vi.fn(async () => ({ generation: 1, vendorOrderId: order.id }));
    const config = { apiKey: randomUUID(), webhookSecret, fetchImpl, callbackBinding, claimCallback: async () => true };
    const callbackToken = createHmac("sha256", webhookSecret).update(JSON.stringify(["prodigi", order.merchantReference, 1])).digest("hex");
    const raw = JSON.stringify({ data: { order } });
    await expect(new ProdigiFulfillmentAdapter({ ...config, callbackBaseUrl: "https://user@example.invalid" })
      .submit(job, randomUUID(), ctx)).rejects.toThrow("configuration");
    const adapter = new ProdigiFulfillmentAdapter(config);
    const base = JSON.stringify({ data: { order }, extra: "é" });
    const exact = base.padEnd(base.length + 65536 - Buffer.byteLength(base));
    expect(Buffer.byteLength(exact)).toBe(65536);
    await expect(adapter.verifyWebhook(exact + " ", callbackToken)).rejects.toThrow("invalid_callback");
    expect(callbackBinding).not.toHaveBeenCalled();
    const early = new ProdigiFulfillmentAdapter({ ...config, callbackBinding: async () => ({ generation: 1, vendorOrderId: null }) });
    expect(await early.verifyWebhook(raw, callbackToken).catch(error => failure(error, 0)))
      .toEqual({ code: "callback_pending", retry: true });
    expect(fetchImpl).not.toHaveBeenCalled();
    const ids = new Set<string>();
    for (const number of ["one", "two"]) {
      const shipments = [{ status: "Shipped", tracking: { url: "http://example.invalid" } }, { status: "Shipped", tracking: { number } }];
      fetchImpl.mockResolvedValueOnce(json({ outcome: "ok", order: { ...order, created: "2026-12-29T00:00:00Z", shipments } }));
      const event = await adapter.verifyWebhook(exact, callbackToken);
      expect(event.occurred_at).toBe("2026-12-30T00:00:00.000Z");
      expect(event.tracking_url).toBeUndefined();
      ids.add(event.event_id);
    }
    expect(ids.size).toBe(2);
  });

  it("checks country before uppercasing, full ZIP, postal length, optional fields and lower-case gift SKU", async () => {
    const { adapter, fetchImpl } = setup();
    for (const patch of [{ country_code: "ß" }, { postal_code: "00000x" }, { country_code: "GB", postal_code: "x".repeat(21) }])
      await expect(adapter.quote({ ...job, recipient: { ...job.recipient, ...patch } })).rejects.toThrow("validation");
    await expect(adapter.quote({ ...job, sku: "fixture-dir" })).rejects.toThrow("validation");
    expect(fetchImpl).not.toHaveBeenCalled();
    fetchImpl.mockResolvedValueOnce(json({ outcome: "Created", order }));
    await adapter.submit({ ...job, recipient: { ...job.recipient, country_code: "gb", postal_code: "abc", phone: " ", state: " " } }, randomUUID(), ctx);
    const { recipient } = JSON.parse(String(fetchImpl.mock.lastCall?.[1]?.body));
    expect(recipient.phoneNumber).toBeUndefined();
    expect(recipient.address.stateOrCounty).toBeUndefined();
    expect(recipient.address.postalOrZipCode).toBe("ABC");
  });

  it("requires canonical HTTP dates including weekday and calendar validity", async () => {
    const { adapter, fetchImpl } = setup();
    for (const value of ["Tue, 31 Feb 2099 00:00:00 GMT", "Thu, 01 Jan 2099 24:00:00 GMT",
      "Mon, 01 Jan 2099 00:00:00 GMT", "thu, 01 Jan 2099 00:00:00 GMT",
      // JavaScript round-trips this date but HTTP requires a four-digit year.
      "Sat, 01 Jan 10000 00:00:00 GMT"]) {
      fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": value } }));
      await expect(adapter.lookup("fixture")).rejects.toMatchObject({ status: 429, retryAfterMs: undefined });
    }
  });

  it.each([[0, undefined], [1, 1000]] as const)("handles an HTTP date %i ms from now", async (delta, retryAfterMs) => {
    const { adapter, fetchImpl } = setup();
    const value = "Thu, 01 Jan 2099 00:00:00 GMT";
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(value) - delta);
    try {
      fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": value } }));
      await expect(adapter.lookup("fixture")).rejects.toMatchObject({ status: 429, retryAfterMs });
    } finally { clock.mockRestore(); }
  });

  it("rounds fractional Retry-After up, caps large delays and defaults invalid values", async () => {
    const { adapter, fetchImpl } = setup();
    for (const [value, retryAfterMs] of [
      ["1.2", 2000], ["1.5", 2000], ["-1", undefined], ["-0.5", undefined], ["1.5.2", undefined],
      ["invalid", undefined], ["0", undefined], ["0.0", undefined], ["000.000", undefined],
      ["0." + "0".repeat(400) + "1", 1000], ["Wed, 01 Jan 2020 00:00:00 GMT", undefined], ["9".repeat(400), 3600000],
    ] as const) {
      fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": value } }));
      await expect(adapter.lookup("fixture")).rejects.toMatchObject({ status: 429, retryAfterMs });
    }
  });
});
