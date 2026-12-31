import { expect, expectTypeOf, it } from "vitest";
import {
  ProdigiCancelResponseSchema, ProdigiErrorSchema, ProdigiOrderResponseSchema,
  ProdigiOrdersListSchema, ProdigiQuoteResponseSchema, type ProdigiMoney,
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
  for (const unitCost of [{ ...money, amount: 2.25 }, { ...money, currency: "GBP" }]) {
    expect(ProdigiQuoteResponseSchema.safeParse({
      outcome: "Created", quotes: [{ costSummary, items: [{ unitCost }] }],
    }).success).toBe(false);
  }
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
  expect(ProdigiOrdersListSchema.safeParse({ ...fixtures.list, hasMore: "false" }).success).toBe(false);
  for (const patch of [{ shipments: [{ status: "New" }] }, { created: 1 }, { lastUpdated: false }, { issues: [{}] }]) {
    expect(ProdigiOrderResponseSchema.safeParse({ outcome: "Ok", order: { ...order, ...patch } }).success).toBe(false);
  }
});
