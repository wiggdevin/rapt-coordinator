import { expect, it } from "vitest";
import { STRIPE_API_VERSION, StripeEventSchema } from "../../src/contract/provisional.js";
import fixtures from "./fixtures/stripe.json" with { type: "json" };

const { envelope, ...objects } = fixtures;
const events = Object.entries(objects).map(([type, object]) => ({
  ...envelope, id: "<event>", type,
  data: { object: { ...object, id: "<object>", payment_intent: "<payment>", ...(["dispute", "refund"].includes(object.object) ? { charge: "<charge>" } : {}) } },
}));

it.each(events)("parses the unverified-live $type snapshot and rejects wrong objects", event => {
  const parsed = StripeEventSchema.parse(event);
  expect(parsed.api_version).toBe(STRIPE_API_VERSION);
  expect(parsed.data.object.object).toBe(event.data.object.object);
  const object = { ...event.data.object, object: "payment_intent" };
  expect(StripeEventSchema.safeParse({ ...event, data: { object } }).success).toBe(false);
});

it("rejects version drift, unrelated events and malformed minor units", () => {
  const event = events.find(e => e.type === "charge.refunded")!;
  expect(StripeEventSchema.safeParse({ ...event, api_version: null }).success).toBe(false);
  expect(StripeEventSchema.safeParse({ ...event, api_version: "2024-06-20" }).success).toBe(false);
  expect(StripeEventSchema.safeParse({ ...event, type: "charge.succeeded" }).success).toBe(false);
  const object = { ...event.data.object, amount_refunded: "2.25" };
  expect(StripeEventSchema.safeParse({ ...event, data: { object } }).success).toBe(false);
});

it("checks fields on each Stripe object, expanded relations and metadata", () => {
  for (const event of events) {
    const { object } = event.data;
    const parse = (fields: object) => StripeEventSchema.safeParse({ ...event, data: { object: { ...object, ...fields } } });
    expect(parse({ payment_intent: null, extra: true }).success).toBe(true);
    expect(parse({ payment_intent: { object: "payment_intent", id: "<payment>" } }).success).toBe(true);
    expect(parse({ metadata: { prototype: "bad" } }).success).toBe(false);
    if (object.object === "checkout.session") {
      expect(parse({ status: "open" }).success).toBe(false);
      expect(parse({ payment_status: "invalid" }).success).toBe(false);
      for (const type of ["checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed"]) {
        expect(StripeEventSchema.safeParse({ ...event, type }).success).toBe(true);
      }
    } else if (object.object === "charge") {
      expect(parse({ refunded: 1 }).success).toBe(false);
    } else {
      expect(parse({ status: "invalid" }).success).toBe(false);
      expect(parse({ charge: { object: "charge", id: "<charge>" } }).success).toBe(true);
      expect(parse({ charge: null }).success).toBe(object.object === "refund");
      if (object.object === "dispute") expect(parse({ status: "prevented" }).success).toBe(true);
    }
  }
});
