import { z } from "zod";
import { CONTRACT_VERSION } from "../../src/contract/jan-v1-contract.js";
import { expect, expectTypeOf, it } from "vitest";
import {
  ProdigiCancelResponseSchema, ProdigiErrorSchema, ProdigiOrderResponseSchema,
  ProdigiOrdersListSchema, ProdigiQuoteResponseSchema, type ProdigiCancelResponse, type ProdigiMoney,
  type ProdigiOrderResponse, type ProdigiOrdersList, type ProdigiQuoteResponse,
} from "../../src/contract/provisional.js";
import fixtures from "./fixtures/prodigi.json" with { type: "json" };

const money = { amount: "2.25", currency: "USD" };
const costSummary = { items: money, shipping: money };
const issues = [{ errorCode: "destinationCountryCode.UsSalesTaxWarning" }];
const order = { id: "<order>", ...fixtures.get.order };

it("retains the 1.0.0 wire projections with every new field absent", () => {
  for (const fixture of [fixtures.create, fixtures.replay, fixtures.get, fixtures.cancel]) {
    const response = { ...fixture, order: { ...fixture.order, id: "<order>" } };
    const schema = fixture === fixtures.cancel ? ProdigiCancelResponseSchema : ProdigiOrderResponseSchema;
    expect(schema.parse(response)).toEqual(response);
  }
  expect(ProdigiOrdersListSchema.parse(fixtures.list)).toEqual(fixtures.list);
  for (const error of [fixtures.notFound, fixtures.malformed]) expect(ProdigiErrorSchema.parse(error)).toEqual(error);
  const quote = { outcome: "CreatedWithIssues", issues, quotes: [{ costSummary }] };
  expect(ProdigiQuoteResponseSchema.parse(quote)).toEqual(quote);
});

it("keeps optional item prices as decimal money in the summary currency", () => {
  const quote = { costSummary, items: [{}, { unitCost: money }] };
  const parsed = ProdigiQuoteResponseSchema.parse({ outcome: "Created", quotes: [quote] });
  expect(parsed.quotes[0]).toEqual(quote);
  expectTypeOf(parsed.quotes[0]?.items?.[1]?.unitCost).toEqualTypeOf<ProdigiMoney | undefined>();
});

it.each(["CreatedWithIssues", "createdWithIssues"])("accepts %s with warnings on a later quote only", outcome => {
  for (const top of [undefined, null, []]) {
    const input = { outcome, issues: top, quotes: [{ costSummary }, { costSummary, issues }] };
    const parsed = ProdigiQuoteResponseSchema.parse(input);
    expect(parsed.quotes).toEqual(input.quotes);
    expect(parsed.issues).toEqual([]);
    expect(ProdigiQuoteResponseSchema.safeParse({ ...input, quotes: [{ costSummary, issues: [] }] }).success).toBe(false);
  }
});

it("retains order timestamps, warnings, shipment details and pagination", () => {
  const extended = {
    ...order, created: "2026-12-29T00:00:00Z", lastUpdated: null, issues: [{ errorCode: "NotDownloaded" }],
    shipments: [
      { status: "Cancelled", cancelled: true },
      { status: "Processing", carrier: null, tracking: null },
      { status: "Shipped", id: "<shipment>", carrier: { name: null }, tracking: { number: null, url: "https://example.invalid/" } },
    ],
  };
  const parsed = ProdigiOrderResponseSchema.parse({ outcome: "Ok", order: extended }).order;
  expect(parsed).toEqual(extended);
  expectTypeOf(parsed.created).toEqualTypeOf<string | undefined>();
  expectTypeOf(parsed.lastUpdated).toEqualTypeOf<string | null | undefined>();
  expectTypeOf(parsed.issues?.[0]?.errorCode).toEqualTypeOf<string | undefined>();
  expectTypeOf(parsed.shipments?.[0]?.status).toEqualTypeOf<"Shipped" | "Processing" | "Cancelled" | undefined>();
  expectTypeOf(parsed.shipments?.[0]?.tracking?.number).toEqualTypeOf<string | null | undefined>();
  for (const hasMore of [false, true]) {
    const list = { outcome: "Ok", orders: [{ ...extended, lastUpdated: extended.created }], hasMore };
    const result = ProdigiOrdersListSchema.parse(list);
    expect(result).toEqual(list);
    expectTypeOf(result.hasMore).toEqualTypeOf<boolean | undefined>();
  }
});

it("retains null order issues and tracking URLs when a shipping flag is unreadable", () => {
  const shipment = { status: "Shipped", tracking: { url: null } };
  const parsed = ProdigiOrderResponseSchema.parse({
    outcome: "Ok", order: { ...order, issues: null, shipments: [{ ...shipment, cancelled: "unknown" }] },
  });
  expect(parsed.order.issues).toBeNull();
  expect(parsed.order.shipments).toStrictEqual([shipment]);
});

it("preserves 1.0.0 Zod object methods and quote options", () => {
  const status = ProdigiOrdersListSchema.shape.orders.element.shape.status;
  const extended = ProdigiOrdersListSchema.shape.orders.element.extend({ extra: z.boolean() });
  const identity = ProdigiOrderResponseSchema.options[0].shape.order.pick({ id: true });
  const cancelled = ProdigiCancelResponseSchema.options[0].shape.order.shape.status;
  const options = ProdigiQuoteResponseSchema.innerType().options;
  expect(status.parse(order.status)).toEqual(order.status);
  expect(extended.parse({ ...order, extra: true }).extra).toBe(true);
  expect(identity.parse(order)).toEqual({ id: order.id });
  expect(cancelled.parse(fixtures.cancel.order.status)).toEqual(fixtures.cancel.order.status);
  const held = ProdigiOrderResponseSchema.options[1].shape.order;
  const failed = ProdigiCancelResponseSchema.options[1].shape.order.unwrap().unwrap();
  expect(held.shape.status.isOptional()).toBe(true);
  expect(failed.shape.status.parse(order.status)).toEqual(order.status);
  const quote = options[0].shape.quotes.element;
  expect(quote.shape.costSummary.parse(costSummary)).toEqual(costSummary);
  expect(quote.pick({ costSummary: true }).parse({ costSummary })).toEqual({ costSummary });
  expect(quote.extend({ extra: z.boolean() }).parse({ costSummary, extra: true }).extra).toBe(true);
  expect(quote.partial().parse({})).toEqual({});
  expect(quote.strict().safeParse({ costSummary, extra: true }).success).toBe(false);
  expect(quote.passthrough().parse({ costSummary, extra: true }).extra).toBe(true);
  expect(options[1].shape.quotes.element.shape.costSummary.parse(costSummary)).toEqual(costSummary);
});

it("accepts all four generic Zod response schemas and a literal contract version", () => {
  const orders: z.ZodType<ProdigiOrderResponse> = ProdigiOrderResponseSchema;
  const cancellations: z.ZodType<ProdigiCancelResponse> = ProdigiCancelResponseSchema;
  const pages: z.ZodType<ProdigiOrdersList> = ProdigiOrdersListSchema;
  const quotes: z.ZodType<ProdigiQuoteResponse> = ProdigiQuoteResponseSchema;
  expect(orders.parse({ outcome: "Ok", order }).order).toEqual(order);
  expect(cancellations.parse({ ...fixtures.cancel, order: { ...order, ...fixtures.cancel.order } }).order?.id).toBe(order.id);
  expect(pages.parse(fixtures.list)).toEqual(fixtures.list);
  expectTypeOf<typeof CONTRACT_VERSION>().toEqualTypeOf<"1.1.0">();
  expect(quotes.parse({ outcome: "CreatedWithIssues", quotes: [{ costSummary, issues }] }).issues).toEqual([]);
});

const compatible = "accepted by 1.0.0, accepted by 1.1.0";
const tooLong = "x".repeat(513);
it.each([
  ["null shipments", { shipments: null }],
  ["null creation time", { created: null }],
  ["numeric creation time", { created: 1 }],
  ["boolean update time", { lastUpdated: false }],
  ["issue without a code", { issues: [{}] }],
  ["long creation time", { created: tooLong }],
  ["long update time", { lastUpdated: tooLong }],
  ["too many shipments", { shipments: Array(257).fill({ status: "Shipped" }) }],
] as const)(compatible + " — order with %s", (_, patch) => {
  const parsed = ProdigiOrderResponseSchema.parse({ outcome: "Ok", order: { ...order, ...patch } });
  expect(parsed.order).toEqual(order);
});

it.each([
  ["lowercase status", { status: "shipped" }],
  ["unknown status", { status: "New" }],
  ["missing status", {}],
  ["null id", { id: null }],
  ["null cancelled", { cancelled: null }],
  ["string carrier", { carrier: "unknown" }],
  ["long id", { id: tooLong }],
] as const)(compatible + " — shipment with %s", (_, patch) => {
  const tracking = { number: "sample" };
  const shipments = [{ ...patch, tracking }, { status: "Processing" }];
  const parsed = ProdigiOrderResponseSchema.parse({ outcome: "Ok", order: { ...order, shipments } });
  expect(parsed.order.shipments).toStrictEqual([{ tracking }, { status: "Processing" }]);
});

it.each([{ shipments: null }, { shipments: [{ status: "cancelled" }] }])(compatible + " — cancelled order with $shipments", ({ shipments }) => {
  const cancelled = { ...order, status: { stage: "Cancelled" }, shipments };
  const parsed = ProdigiCancelResponseSchema.parse({ outcome: "Cancelled", order: cancelled });
  expect(parsed.order?.shipments).toEqual(shipments === null ? undefined : [{}]);
});

it.each([null, "false"])(compatible + " — page with hasMore %j", hasMore => {
  expect(ProdigiOrdersListSchema.parse({ ...fixtures.list, hasMore }).hasMore).toBeUndefined();
});

it(compatible + " — page with one unreadable shipment", () => {
  const valid = { status: "Shipped" };
  const orders = [{ ...order, shipments: [null, valid] }, order];
  const page = ProdigiOrdersListSchema.parse({ outcome: "Ok", hasMore: true, orders });
  expect(page.orders).toEqual([{ ...order, shipments: [{}, valid] }, order]);
  expect(page.hasMore).toBe(true);
});

it.each([
  ["null items", null, undefined],
  ["unreadable item", [null, { unitCost: money }], [{}, { unitCost: money }]],
  ["too many items", Array(257).fill({}), undefined],
  ["null unit cost", [{ unitCost: null }], [{}]],
  ["numeric amount", [{ unitCost: { ...money, amount: 2.25 } }], [{}]],
  ["five decimals", [{ unitCost: { ...money, amount: "1.12345" } }], [{}]],
  ["different currency", [{ unitCost: { ...money, currency: "GBP" } }, { unitCost: money }], [{}, { unitCost: money }]],
] as const)(compatible + " — quote with %s", (_, items, expected) => {
  const parsed = ProdigiQuoteResponseSchema.parse({ outcome: "Created", quotes: [{ costSummary, items }] });
  expect(parsed.quotes[0]?.items).toStrictEqual(expected);
  expect(parsed.quotes[0]?.costSummary).toEqual(costSummary);
});

it("retains values at each bound and omits only oversized shipment fields", () => {
  const short = "x".repeat(512);
  const url = "x".repeat(8192);
  const shipment = { id: short, carrier: { name: short }, tracking: { number: short, url } };
  const shipments = Array(256).fill(shipment);
  shipments[0] = { id: short, carrier: { name: tooLong }, tracking: { number: tooLong, url } };
  shipments[1] = { tracking: { number: short, url: url + "x" } };
  const result = ProdigiOrderResponseSchema.parse({ outcome: "Ok", order: { ...order, created: short, lastUpdated: short, shipments } });
  expect(result.order).toMatchObject({ created: short, lastUpdated: short });
  expect(result.order.shipments).toHaveLength(256);
  expect(result.order.shipments?.[0]).toEqual({ id: short, carrier: {}, tracking: { url } });
  expect(result.order.shipments?.[1]).toEqual({ tracking: { number: short } });
  expect(result.order.shipments?.[2]).toEqual(shipment);
  const items = Array(256).fill({ unitCost: money });
  const quote = ProdigiQuoteResponseSchema.parse({ outcome: "Ok", quotes: [{ costSummary, items }] });
  expect(quote.quotes[0]?.items).toEqual(items);
});
