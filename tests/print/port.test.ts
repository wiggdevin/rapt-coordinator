import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PrintFailure, PrintHttpError } from "../../src/print/http.js";
import { type PrinterCall, type PrinterOrder, ProdigiPrinter, type ProdigiPrinterConfig } from "../../src/print/port.js";
import { json } from "./fixtures.js";

class Rejected extends Error {}
const BLANK = "GLOBAL-GRE-MOH-7X5-BLA";
const DIRECT = "GLOBAL-GRE-MOH-7X5-DIR";
/** Made from the key "test". */
const ACCOUNT = "77ff6cb5b755a41a";
const SANDBOX = "https://api.sandbox.prodigi.com/v4.0";
const AT = { reference: "print_1", vendorOrderId: "ord_1" };

const order: PrinterOrder = {
  reference: "print_1", idempotencyKey: "print_order_1", generation: 1, fulfillmentMode: "ship_to_buyer_blank_envelope",
  recipient: { name: "Jamie Example", line1: "1 Test St", line2: null, city: "Testville", state: "CA", postalCode: "90001",
    countryCode: "US", email: "jamie@example.test", phone: null },
  items: ["copy_1", "copy_2"].map(copyId => ({ copyId, sku: "snow-globe", artworkUrl: `https://example.invalid/print/${copyId}.png?sig=a`, artworkSha256: "0".repeat(64) })),
};
const british = { ...order.recipient, state: null, postalCode: "SW1A 1AA", countryCode: "GB" };
const details = { downloadAssets: "Complete", printReadyAssetsPrepared: "Complete", allocateProductionLocation: "Complete",
  inProduction: "NotStarted", shipping: "NotStarted" };
const theirs = (status: object = {}, rest: object = {}) =>
  ({ id: "ord_1", merchantReference: "print_1", status: { stage: "InProgress", issues: [], details, ...status }, shipments: [], ...rest });
const DONE = { stage: "Complete", details: { ...details, inProduction: "Complete", shipping: "Complete" } };
const parcel = (id: unknown = "shp_1", status = "Shipped", rest: object = {}) =>
  ({ id, status, carrier: { name: "USPS", service: "First" }, tracking: { number: "TEST0001", url: "https://example.invalid/t" }, ...rest });
const PARCEL = { id: "shp_1", carrier: "USPS", trackingNumber: "TEST0001", trackingUrl: "https://example.invalid/t" };

function setup(config: Partial<ProdigiPrinterConfig> = {}) {
  const fetchImpl = vi.fn<typeof fetch>();
  const failures: { call: PrinterCall; code: string }[] = [];
  const printer = new ProdigiPrinter({ products: { "snow-globe": BLANK, gift: DIRECT }, Rejected, apiKey: "test", fetchImpl,
    onFailure: failure => failures.push(failure), ...config });
  const sent = () => fetchImpl.mock.calls.map(([url, init]) => [init?.method, String(url).replace(SANDBOX, "")]);
  return { printer, fetchImpl, failures, sent, body: (at = 0) => JSON.parse(String(fetchImpl.mock.calls[at]![1]?.body)) };
}
const answers = (fetchImpl: ReturnType<typeof setup>["fetchImpl"], ...replies: (object | Response)[]) => {
  for (const reply of replies) fetchImpl.mockResolvedValueOnce(reply instanceof Response ? reply : json({ outcome: "Ok", ...reply }));
};

beforeEach(() => {
  for (const name of ["PRODIGI_BASE_URL", "PRODIGI_API_KEY", "PRODIGI_DEFAULT_SKU"]) vi.stubEnv(name, undefined);
  vi.stubEnv("PRINT_ASSET_ALLOWED_HOSTS", "example.invalid/print/");
  vi.stubEnv("PRINT_CALLBACK_BASE_URL", "https://example.invalid/callback");
});
afterEach(() => vi.unstubAllEnvs());

describe("sending an order", () => {
  it("sends one item for each card, and always the same request", async () => {
    const { printer, fetchImpl, body, sent } = setup();
    answers(fetchImpl, { outcome: "Created", order: theirs() }, { outcome: "AlreadyExists", order: theirs({ stage: "Cancelled" }) });
    expect(await printer.submit(order)).toEqual({ vendorOrderId: "ord_1", canceled: false });
    expect(await printer.submit(order)).toEqual({ vendorOrderId: "ord_1", canceled: true });
    expect(sent()).toEqual([["POST", "/orders"], ["POST", "/orders"]]);
    expect(fetchImpl.mock.calls[0]![1]?.headers).toMatchObject({ "X-API-Key": "test", "Idempotency-Key": "print_order_1" });
    expect(fetchImpl.mock.calls[1]![1]?.body).toBe(fetchImpl.mock.calls[0]![1]?.body);
    // Whoever changes this request raises REQUEST_VERSION, or stored orders are sent a second time as something else.
    expect([printer.version, body()]).toEqual([
      `["prodigi",1,"${SANDBOX}","${ACCOUNT}",[["gift","${DIRECT}"],["snow-globe","${BLANK}"]]]`,
      { merchantReference: "print_1", idempotencyKey: "print_order_1", shippingMethod: "Standard",
        recipient: { name: "Jamie Example", address: { line1: "1 Test St", postalOrZipCode: "90001", countryCode: "US", townOrCity: "Testville", stateOrCounty: "CA" } },
        items: ["copy_1", "copy_2"].map(merchantReference => ({ merchantReference, sku: BLANK, copies: 1, sizing: "fillPrintArea",
          assets: [{ printArea: "default", url: `https://example.invalid/print/${merchantReference}.png?sig=a` }] })) },
    ]);
  });

  it("has another version for other products, another account and the live service", () => {
    const configs: Partial<ProdigiPrinterConfig>[] = [{}, { products: { "snow-globe": BLANK } }, { products: { "snow-globe": DIRECT, gift: DIRECT } }, { sandbox: false }, { apiKey: "other" }];
    const versions = configs.map(config => setup(config).printer.version);
    expect(new Set(versions).size).toBe(5);
    expect(versions.join()).not.toContain("other");
    expect(setup({ products: { gift: DIRECT, "snow-globe": BLANK } }).printer.version).toBe(versions[0]);
  });

  it("rejects an address that no card can be sent to, and asks nobody", async () => {
    const { printer, fetchImpl, failures } = setup();
    for (const wrong of [{ state: "XX" }, { countryCode: "ZZ" }, { postalCode: "1" }, { name: " " }, { line1: "a\u0000b" }])
      await expect(printer.submit({ ...order, recipient: { ...order.recipient, ...wrong } }), JSON.stringify(wrong)).rejects.toBeInstanceOf(Rejected);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(failures).toEqual(Array(5).fill({ call: "submit", code: "rejected" }));
  });

  it("never lets a telephone number stop a card", async () => {
    const { printer, fetchImpl, body } = setup();
    const phones = ["+44 20 7946 0000", "020\n7946", "1".repeat(101)];
    answers(fetchImpl, ...Array(4).fill({ order: theirs() }));
    for (const phone of phones) await printer.submit({ ...order, recipient: { ...british, phone } });
    await printer.submit({ ...order, recipient: { ...order.recipient, phone: "555\n0100" } });
    expect([0, 1, 2, 3].map(at => body(at).recipient.phoneNumber)).toEqual(["+44 20 7946 0000", undefined, undefined, undefined]);
  });

  it("never lets a mistyped mail address stop a card", async () => {
    const { printer, fetchImpl, body } = setup();
    answers(fetchImpl, { order: theirs() }, { order: theirs() });
    await printer.submit({ ...order, recipient: { ...british, email: "jamie@" } });
    await printer.submit({ ...order, recipient: british });
    expect(body(0).recipient).not.toHaveProperty("email");
    expect(body(1).recipient.email).toBe("jamie@example.test");
  });

  it("does not call our own mistakes a rejection", async () => {
    const { printer, fetchImpl } = setup({ products: { "snow-globe": BLANK, gift: DIRECT, "other-gift": "global-other-dir" } });
    const item = order.items[0]!;
    const wrong: Partial<PrinterOrder>[] = [
      { items: [{ ...item, sku: "unknown" }] }, { items: [{ ...item, sku: "constructor" }] }, { items: [{ ...item, sku: "gift" }] }, { items: [{ ...item, sku: "other-gift" }] },
      { items: [{ ...item, artworkUrl: "https://elsewhere.invalid/print/a" }] }, { items: [{ ...item, artworkUrl: "none" }] },
      { items: [] }, { items: [item, item] }, { items: Array.from({ length: 101 }, (_, at) => ({ ...item, copyId: `copy_${at}` })) },
      { reference: "a/b" }, { idempotencyKey: "" }, { fulfillmentMode: "other" }, { fulfillmentMode: "direct_gift_mail", items: [{ ...item, sku: "gift" }] },
    ];
    for (const part of wrong) await expect(printer.submit({ ...order, ...part }), JSON.stringify(part).slice(0, 80)).rejects.toBeInstanceOf(PrintFailure);
    expect(() => setup({ apiKey: " " })).toThrow("configuration");
    expect(fetchImpl).not.toHaveBeenCalled();
    const unusable: Record<string, string>[] = [{ "": BLANK }, { a: "" }, { a: "x y" }];
    for (const products of unusable) expect(() => setup({ products })).toThrow("configuration");
  });

  it("mails a gift directly within Great Britain only", async () => {
    const { printer, fetchImpl, body } = setup();
    answers(fetchImpl, { order: theirs() });
    await printer.submit({ ...order, fulfillmentMode: "direct_gift_mail", recipient: british, items: [{ ...order.items[0]!, sku: "gift" }] });
    expect(body().items[0].sku).toBe(DIRECT);
  });

  it("keeps the id of an order on hold, and refuses one that is not ours", async () => {
    const { printer, fetchImpl, failures } = setup();
    answers(fetchImpl, { outcome: "OnHold", order: { id: "ord_1" } }, { order: { ...theirs(), merchantReference: "print_2" } }, { outcome: "Created" }, new Response("<html>"));
    expect(await printer.submit(order)).toEqual({ vendorOrderId: "ord_1", canceled: false });
    await expect(printer.submit(order)).rejects.toMatchObject({ code: "order_mismatch" });
    for (let at = 0; at < 2; at++) await expect(printer.submit(order)).rejects.toMatchObject({ code: "uncertain_create" });
    expect(failures.map(({ code }) => code)).toEqual(["order_mismatch", "uncertain_create", "uncertain_create"]);
  });

  it("takes an order only with a good outcome, our reference and a usable id", async () => {
    const { printer, fetchImpl } = setup();
    const nameless = { ...theirs(), merchantReference: null };
    const wrong = [{ outcome: "Error", order: theirs() }, { outcome: undefined, order: theirs() }, { order: nameless }, { outcome: "Created", order: nameless },
      ...["", "a/b", "_a", "a".repeat(121)].map(id => ({ order: { ...theirs(), id } }))];
    answers(fetchImpl, ...wrong);
    for (const reply of wrong) await expect(printer.submit(order), JSON.stringify(reply).slice(0, 90)).rejects.toMatchObject({ code: "uncertain_create" });
    answers(fetchImpl, { outcome: "OnHold", order: { id: "ord_1", merchantReference: "print_2" } });
    await expect(printer.submit(order)).rejects.toMatchObject({ code: "order_mismatch" });
    for (const outcome of ["created", "CreatedWithIssues", "alreadyExists", "onHold"]) {
      answers(fetchImpl, { outcome, order: theirs() });
      expect((await printer.submit(order)).vendorOrderId).toBe("ord_1");
    }
  });

  it("does not call an order cancelled while a parcel of it left", async () => {
    const { printer, fetchImpl } = setup();
    const both = (shipments: unknown) => theirs({ stage: "Cancelled" }, { shipments });
    for (const shipments of [[parcel()], "none", null, [7], [parcel("b", "Shipped", { cancelled: true })]]) {
      answers(fetchImpl, { order: both(shipments) }, { orders: [both(shipments)], hasMore: false });
      expect((await printer.submit(order)).canceled).toBe(false);
      expect((await printer.lookup("print_1"))?.canceled).toBe(false);
    }
    answers(fetchImpl, { order: both([parcel("a", "Processing"), parcel("b", "Processing", { cancelled: true }), parcel("c", "Cancelled")]) });
    expect((await printer.submit(order)).canceled).toBe(true);
  });

  it("knows nothing after an error of the printer, a 400 as well", async () => {
    const { printer, fetchImpl, failures } = setup();
    answers(fetchImpl, json({ outcome: "ValidationFailed", failures: { address: "Jamie" } }, 400), json({}, 503));
    fetchImpl.mockRejectedValueOnce(new Error("socket for Jamie"));
    for (const status of [400, 503, 0]) await expect(printer.submit(order)).rejects.toMatchObject({ status });
    expect(failures).toEqual(["http_400", "http_503", "timeout"].map(code => ({ call: "submit", code })));
  });
});

it("finds an order by its reference, and answers null only for an empty list", async () => {
  const { printer, fetchImpl, sent } = setup();
  answers(fetchImpl, { orders: [], hasMore: false }, { orders: [theirs()], hasMore: false }, { orders: [theirs({ stage: "Cancelled" })], hasMore: false });
  expect(await printer.lookup("print_1")).toBeNull();
  expect(await printer.lookup("print_1")).toEqual({ vendorOrderId: "ord_1", canceled: false });
  expect(await printer.lookup("print_1")).toEqual({ vendorOrderId: "ord_1", canceled: true });
  expect(sent()[0]).toEqual(["GET", "/orders?merchantReferences=print_1"]);
  const whole = { hasMore: false };
  const unsure = [{ orders: [], hasMore: true }, { orders: [] }, { orders: [theirs()] }, { ...whole, orders: [theirs(), theirs()] },
    { ...whole, orders: [{ ...theirs(), merchantReference: "print_2" }] }, { ...whole, orders: [{ id: "ord_1" }] }, whole,
    { ...whole, outcome: "Error", orders: [] }, json({}, 404)];
  answers(fetchImpl, ...unsure);
  for (const _ of unsure) await expect(printer.lookup("print_1")).rejects.toThrow();
});

describe("stopping an order", () => {
  const can = (isAvailable: string) => ({ cancel: { isAvailable } });
  const gone = { order: theirs({ stage: "Cancelled" }) };
  const here = { order: theirs() };
  it("says what the printer confirms", async () => {
    const { printer, fetchImpl, sent, body } = setup();
    answers(fetchImpl, here, can("Yes"), { outcome: "Cancelled" }, gone);
    expect(await printer.cancel(AT)).toBe("cancelled");
    expect(sent()).toEqual([["GET", "/orders/ord_1"], ["GET", "/orders/ord_1/actions"], ["POST", "/orders/ord_1/actions/cancel"], ["GET", "/orders/ord_1"]]);
    expect(body(2)).toEqual({});
    answers(fetchImpl, gone);
    expect(await printer.cancel(AT)).toBe("cancelled");
    answers(fetchImpl, here, can("No"), gone);
    expect(await printer.cancel(AT)).toBe("cancelled");
    answers(fetchImpl, here, can("No"), here);
    expect(await printer.cancel(AT)).toBe("refused");
    answers(fetchImpl, here, can("Yes"), json({}, 500), gone); // its answer was lost
    expect(await printer.cancel(AT)).toBe("cancelled");
  });

  it("leaves everything else open", async () => {
    const { printer, fetchImpl, failures } = setup();
    for (const replies of [
      [can("Yes"), { outcome: "Cancelled" }, { order: theirs() }], [can("Yes"), { outcome: "FailedToCancel" }, { order: theirs() }],
      [can("Yes"), json({}, 500), { order: theirs() }], [can("Maybe")], [can("No"), { order: theirs({ stage: "Paused" }) }],
      [can("No"), { order: { ...theirs({ stage: "Cancelled" }), merchantReference: "print_2" } }], [can("No"), json({}, 404)],
    ]) {
      answers(fetchImpl, here, ...replies);
      await expect(printer.cancel(AT)).rejects.toThrow();
    }
    expect(failures.map(({ code }) => code)).toEqual(
      ["uncertain_cancel", "uncertain_cancel", "http_500", "invalid_response", "invalid_response", "order_mismatch", "http_404"]);
  });

  it("stops nothing before it knows that the order is ours", async () => {
    const { printer, fetchImpl, sent } = setup();
    answers(fetchImpl, { order: { ...theirs(), merchantReference: "print_2" } });
    await expect(printer.cancel(AT)).rejects.toMatchObject({ code: "order_mismatch" });
    expect(sent()).toEqual([["GET", "/orders/ord_1"]]);
  });
});

describe("following an order", () => {
  const look = async (reply: object) => {
    const { printer, fetchImpl } = setup();
    answers(fetchImpl, { order: reply });
    return printer.follow(AT);
  };
  const issue = (errorCode: string) => [{ objectId: "ord_1", errorCode, description: "Jamie Example" }];

  it.each([
    ["taken", theirs(), "accepted", null, 0],
    ["without details", theirs({ details: null, issues: null }, { shipments: null }), "accepted", null, 0],
    ["being printed", theirs({ details: { ...details, inProduction: "InProgress" } }), "in_production", null, 0],
    ["partly gone", theirs({ details: { ...details, shipping: "InProgress" } }, { shipments: [parcel(), parcel("shp_2", "Processing")] }), "in_production", null, 1],
    ["gone", theirs(DONE, { shipments: [parcel()] }), "shipped", null, 1],
    ["gone but for a cancelled parcel", theirs(DONE, { shipments: [parcel(), parcel("shp_2", "Cancelled"), parcel("shp_3", "Processing", { cancelled: true })] }), "shipped", null, 1],
    ["complete without a parcel", theirs(DONE), "in_production", "unknown_status", 0],
    ["complete with one still here", theirs(DONE, { shipments: [parcel(), parcel("shp_2", "Processing")] }), "in_production", "unknown_status", 1],
    ["complete with a nameless parcel", theirs(DONE, { shipments: [parcel(), parcel(null)] }), "in_production", "unknown_status", 1],
    ["complete with an unreadable parcel", theirs(DONE, { shipments: [parcel(), 7] }), "in_production", "unknown_status", 1],
    ["with a nameless parcel", theirs({}, { shipments: [parcel(" ")] }), "accepted", "unknown_status", 0],
    ["with unreadable parcels", theirs({}, { shipments: "none" }), "accepted", "unknown_status", 0],
    ["stopped", theirs({ stage: "Cancelled", issues: issue("order.Any") }, { shipments: [parcel("shp_1", "Cancelled")] }), "cancelled", null, 0],
    ["stopped with a parcel gone", theirs({ stage: "Cancelled" }, { shipments: [parcel()] }), "in_production", "unknown_status", 1],
    ["complete with one parcel twice", theirs(DONE, { shipments: [parcel(), parcel("shp_1", "Shipped", { tracking: null })] }), "in_production", "unknown_status", 1],
    ["complete with a failed step", theirs({ ...DONE, details: { ...DONE.details, inProduction: "Error" } }, { shipments: [parcel()] }), "in_production", "vendor_issues", 1],
    ["complete but still shipping", theirs({ ...DONE, details: { ...DONE.details, shipping: "InProgress" } }, { shipments: [parcel()] }), "in_production", "unknown_status", 1],
    ["complete with a failed step beside one that cannot be read", theirs({ ...DONE, details: { inProduction: "Error", shipping: null } }, { shipments: [parcel()] }), "in_production", "vendor_issues", 1],
    ["complete with a step that cannot be read", theirs({ ...DONE, details: { inProduction: null, shipping: "Complete" } }, { shipments: [parcel()] }), "in_production", "unknown_status", 1],
    ["complete with a stopped parcel that left", theirs(DONE, { shipments: [parcel(), parcel("shp_2", "Shipped", { cancelled: true })] }), "in_production", "unknown_status", 1],
    ["complete with a stopped parcel in an unknown state", theirs(DONE, { shipments: [parcel(), parcel("shp_2", "Delivered", { cancelled: true })] }), "in_production", "unknown_status", 1],
    ["with an unfetched file beside a problem that cannot be read", theirs({ issues: [...issue("items.assets.NotDownloaded"), 7] }), "accepted", "asset_download", 0],
    ["complete without details", theirs({ stage: "Complete", details: null }, { shipments: [parcel()] }), "shipped", null, 1],
    ["with an endless parcel id", theirs(DONE, { shipments: [parcel(), parcel("a".repeat(256))] }), "in_production", "unknown_status", 1],
    ["with a parcel id that cannot be stored", theirs(DONE, { shipments: [parcel(), parcel("a\u0000b")] }), "in_production", "unknown_status", 1],
    ["with a parcel id that ends with a line break", theirs(DONE, { shipments: [parcel("a\n")] }), "in_production", "unknown_status", 0],
    ["complete with a step in a list", theirs({ ...DONE, details: { ...DONE.details, inProduction: ["Error"] } }, { shipments: [parcel()] }), "in_production", "unknown_status", 1],
    ["complete with a step that is no text at all", theirs({ ...DONE, details: { ...DONE.details, inProduction: { toString: null } } }, { shipments: [parcel()] }), "in_production", "unknown_status", 1],
    ["stopped with details that cannot be read", theirs({ stage: "Cancelled", details: 7 }), "accepted", "unknown_status", 0],
    ["stopped though all was sent", theirs({ stage: "Cancelled", details: DONE.details }), "in_production", "unknown_status", 0],
    ["at an unknown stage", theirs({ stage: "Paused" }), "accepted", "unknown_status", 0],
    ["at an unknown step", theirs({ details: { ...details, shipping: "Paused" } }), "accepted", "unknown_status", 0],
    ["with an unfetched file", theirs({ issues: issue("items.assets.NotDownloaded") }), "accepted", "asset_download", 0],
    ["with another problem", theirs({ issues: [...issue("items.assets.NotDownloaded"), ...issue("Jamie Example")] }), "accepted", "vendor_issues", 0],
    ["with a problem above the status", theirs({}, { issues: issue("order.Any") }), "accepted", "vendor_issues", 0],
    ["with a failed step", theirs({ details: { ...details, inProduction: "Error" } }), "accepted", "vendor_issues", 0],
    ["with unreadable problems", theirs({ issues: "many" }), "accepted", "unknown_status", 0],
  ])("reads an order %s", async (_, reply, stage, attention, count) => {
    const progress = await look(reply);
    expect(progress).toEqual({ stage, attention, parcels: Array(count).fill(PARCEL) });
    expect(JSON.stringify(progress)).not.toContain("Jamie");
  });

  it("hears of a problem beside the order as well", async () => {
    const { printer, fetchImpl } = setup();
    answers(fetchImpl, { issues: issue("items.assets.NotDownloaded"), order: theirs() }, { issues: "many", order: theirs() });
    expect((await printer.follow(AT)).attention).toBe("asset_download");
    expect((await printer.follow(AT)).attention).toBe("unknown_status");
  });

  it("says null for what a parcel lacks", async () => {
    const { parcels } = await look(theirs({}, { shipments: [{ id: "a", status: "Shipped" }, parcel("b", "Shipped", { carrier: 7, tracking: { number: " ", url: 7 } })] }));
    expect(parcels).toEqual(["a", "b"].map(id => ({ id, carrier: null, trackingNumber: null, trackingUrl: null })));
  });

  it("knows nothing if it is another order, or none", async () => {
    for (const reply of [{ ...theirs(), id: "ord_2" }, { ...theirs(), merchantReference: null }, { ...theirs(), status: null }])
      await expect(look(reply)).rejects.toBeInstanceOf(PrintFailure);
    const { printer, fetchImpl } = setup();
    answers(fetchImpl, json({ outcome: "EntityNotFound" }, 404));
    await expect(printer.follow(AT)).rejects.toMatchObject({ status: 404 });
    await expect(printer.follow({ ...AT, vendorOrderId: "../orders" })).rejects.toMatchObject({ code: "validation" });
  });
});

it("asks nothing for as long as the printer wants a pause", async () => {
  let time = 1_000_000;
  const { printer, fetchImpl, failures } = setup({ now: () => time });
  const many = (headers?: HeadersInit) => new Response("{}", { status: 429, headers });
  answers(fetchImpl, many({ "Retry-After": "120" }));
  await expect(printer.follow(AT)).rejects.toMatchObject({ status: 429 });
  time += 119_999;
  const refused = await printer.submit(order).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(PrintHttpError);
  expect(refused).toMatchObject({ status: 429, retryAfterMs: 1 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  time += 1;
  answers(fetchImpl, many());
  await expect(printer.lookup("print_1")).rejects.toMatchObject({ status: 429 });
  time += 59_999;
  await expect(printer.lookup("print_1")).rejects.toMatchObject({ status: 429 });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  time += 1;
  answers(fetchImpl, { orders: [], hasMore: false });
  expect(await printer.lookup("print_1")).toBeNull();
  expect(failures.every(({ code }) => code === "http_429")).toBe(true);
});

it("pauses although the rest of that answer never comes", async () => {
  const { printer, fetchImpl } = setup();
  const lost = new ReadableStream({ start: controller => controller.error(new Error("lost")) });
  answers(fetchImpl, new Response(lost, { status: 429, headers: { "Retry-After": "120" } }));
  await expect(printer.follow(AT)).rejects.toMatchObject({ status: 0 });
  await expect(printer.follow(AT)).rejects.toMatchObject({ status: 429 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("is not disturbed by a log that fails, at once or later", async () => {
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    for (const onFailure of [() => { throw new Error("log"); }, () => Promise.reject(new Error("log"))])
      await expect(setup({ onFailure }).printer.submit({ ...order, items: [] })).rejects.toMatchObject({ code: "validation" });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(unhandled).not.toHaveBeenCalled();
  } finally { process.off("unhandledRejection", unhandled); }
});
