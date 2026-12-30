import { z } from "zod";
import { boundedRecord } from "./validation.js";

const Text = z.string().min(1).max(512);
const Issue = z.object({ errorCode: Text });
const Issues = z.array(Issue).max(256);
const Order = z.object({
  id: Text,
  merchantReference: Text.nullish(),
  status: z.object({
    stage: Text,
    issues: Issues.nullish(),
    details: boundedRecord(Text, 128).optional(),
  }),
});

/** unverified-live (provisional) — preserve the order even when creation has warnings. */
export const ProdigiOrderResponseSchema = z.object({
  outcome: z.enum(["Created", "CreatedWithIssues", "AlreadyExists", "Ok"]),
  issues: Issues.nullish(),
  order: Order,
});
export type ProdigiOrderResponse = z.infer<typeof ProdigiOrderResponseSchema>;

/** unverified-live (provisional) — only Cancelled confirms cancellation. */
export const ProdigiCancelResponseSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("Cancelled"),
    order: Order.extend({ status: Order.shape.status.extend({ stage: z.literal("Cancelled") }) }),
  }),
  z.object({
    outcome: z.enum(["FailedToCancel", "ActionNotAvailable", "NotCancellable"]),
    order: Order.nullish(),
  }),
]);
export type ProdigiCancelResponse = z.infer<typeof ProdigiCancelResponseSchema>;

/** unverified-live (provisional) */
export const ProdigiOrdersListSchema = z.object({
  outcome: z.literal("Ok"),
  orders: z.array(Order).max(1000),
});
export type ProdigiOrdersList = z.infer<typeof ProdigiOrdersListSchema>;

const Action = z.object({ isAvailable: z.enum(["Yes", "No"]) });
/** unverified-live (provisional) */
export const ProdigiActionsSchema = z.object({
  outcome: z.literal("Ok"),
  cancel: Action,
  changeRecipientDetails: Action,
  changeShippingMethod: Action,
  changeMetaData: Action,
});
export type ProdigiActions = z.infer<typeof ProdigiActionsSchema>;

const Decimal = z.string().max(32).regex(/^\d+(?:\.\d{1,4})?$/);
/** unverified-live (provisional) */
export const ProdigiMoneySchema = z.object({
  amount: Decimal,
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type ProdigiMoney = z.infer<typeof ProdigiMoneySchema>;

/** unverified-live (provisional) — provide the currency exponent explicitly. Never round. */
export function prodigiMinorUnits(amount: string, exponent: number): bigint {
  z.number().int().min(0).max(4).parse(exponent);
  const [whole, fraction = ""] = Decimal.parse(amount).split(".");
  if (/[1-9]/.test(fraction.slice(exponent))) throw new RangeError("Fractional minor units");
  return BigInt(whole + fraction.slice(0, exponent).padEnd(exponent, "0"));
}

const Summary = z.object({
  items: ProdigiMoneySchema,
  shipping: ProdigiMoneySchema,
  branding: ProdigiMoneySchema.nullable(),
  totalCost: ProdigiMoneySchema,
  totalTax: ProdigiMoneySchema,
});
const Quotes = z.array(z.object({ shipmentMethod: Text, costSummary: Summary })).max(256);

/** unverified-live (provisional) — a warning can leave no usable quote. */
export const ProdigiQuoteResponseSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("Created"), quotes: Quotes.min(1) }),
  z.object({ outcome: z.literal("CreatedWithIssues"), issues: Issues.min(1), quotes: Quotes }),
]).refine(({ quotes }) => {
  const currency = quotes[0]?.costSummary.items.currency;
  return quotes.every(({ costSummary }) =>
    Object.values(costSummary).every(money => !money || money.currency === currency));
}, "Mixed quote currencies");
export type ProdigiQuoteResponse = z.infer<typeof ProdigiQuoteResponseSchema>;

/** unverified-live (provisional) — never retain raw diagnostic bodies. */
export const ProdigiErrorSchema = z.union([
  z.object({ status: z.literal(400), body: z.object({ outcome: z.literal("ValidationFailed") }) }),
  z.object({ status: z.literal(404), body: z.object({ outcome: z.literal("EntityNotFound") }) }),
  z.object({
    status: z.union([z.literal(401), z.literal(403), z.literal(429), z.number().int().min(500).max(599)]),
    body: z.object({ outcome: Text.optional() }).optional(),
    nonJson: z.literal(true).optional(),
  }).refine(e => !(e.body && e.nonJson)),
]);
export type ProdigiError = z.infer<typeof ProdigiErrorSchema>;
