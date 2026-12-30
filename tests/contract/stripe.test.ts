import { expect, it } from "vitest";
import { STRIPE_API_VERSION, StripeEventSchema } from "../../src/contract/jan-v1-contract.js";
import fixtures from "./fixtures/stripe.json";

const { envelope, ...objects } = fixtures;
const events = Object.entries(objects).map(([type, object]) => ({
  ...envelope, id: "<event>", type,
  data: { object: { ...object, id: "<object>", payment_intent: "<payment>", charge: "<charge>" } },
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
