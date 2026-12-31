import { z } from "zod";
import { boundedRecord } from "./validation.js";

const Text = z.string().min(1).max(512);
const Issue = z.object({ errorCode: Text });
const Issues = z.array(Issue).max(256);
// Outcome tables use lower camel case, while examples and sandbox replies use PascalCase.
const Ok = z.enum(["Ok", "ok"]);
const Shipment = z.object({
  id: z.string().optional(),
  status: z.enum(["Cancelled", "Processing", "Shipped"]),
  cancelled: z.boolean().optional(),
  carrier: z.object({ name: z.string().nullish() }).nullish(),
  tracking: z.object({ number: z.string().nullish(), url: z.string().nullish() }).nullish(),
});
const Order = z.object({
  id: Text,
  merchantReference: Text.nullish(),
  created: z.string().optional(),
  lastUpdated: z.string().nullish(),
  issues: Issues.nullish(),
  shipments: z.array(Shipment).optional(),
  status: z.object({
    stage: Text,
    issues: Issues.nullish(),
    details: boundedRecord(Text, 128).optional(),
  }),
});

/** @provisional unverified-live — preserve the order even when creation has warnings. */
export const ProdigiOrderResponseSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.enum(["Created", "created", "CreatedWithIssues", "createdWithIssues",
      "AlreadyExists", "alreadyExists", ...Ok.options]),
    issues: Issues.nullish(),
    order: Order,
  }),
  z.object({
    outcome: z.enum(["OnHold", "onHold"]),
    order: Order.partial({ status: true }),
  }),
]);
export type ProdigiOrderResponse = z.infer<typeof ProdigiOrderResponseSchema>;

/** @provisional unverified-live — only Cancelled confirms cancellation. */
export const ProdigiCancelResponseSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.enum(["Cancelled", "cancelled"]),
    order: Order.extend({ status: Order.shape.status.extend({ stage: z.enum(["Cancelled", "cancelled"]) }) }),
  }),
  z.object({
    outcome: z.enum(["FailedToCancel", "failedToCancel", "ActionNotAvailable", "actionNotAvailable", "NotCancellable"]),
    order: Order.nullish(),
  }),
]);
export type ProdigiCancelResponse = z.infer<typeof ProdigiCancelResponseSchema>;

/** @provisional unverified-live */
export const ProdigiOrdersListSchema = z.object({
  outcome: Ok,
  orders: z.array(Order).max(1000),
  hasMore: z.boolean().optional(),
});
export type ProdigiOrdersList = z.infer<typeof ProdigiOrdersListSchema>;

const Action = z.object({ isAvailable: z.enum(["Yes", "No"]) });
/** @provisional unverified-live */
export const ProdigiActionsSchema = z.object({
  outcome: Ok,
  cancel: Action,
  changeRecipientDetails: Action,
  changeShippingMethod: Action,
  changeMetaData: Action,
});
export type ProdigiActions = z.infer<typeof ProdigiActionsSchema>;

const Decimal = z.string().max(32).regex(/^\d+(?:\.\d{1,4})?$/);
/** @provisional unverified-live */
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
  branding: ProdigiMoneySchema.nullish(),
  totalCost: ProdigiMoneySchema.optional(),
  totalTax: ProdigiMoneySchema.optional(),
});
const Quotes = z.array(z.object({
  shipmentMethod: Text.optional(),
  costSummary: Summary,
  items: z.array(z.object({ unitCost: ProdigiMoneySchema.optional() })).optional(),
  issues: Issues.nullish(),
})).max(256);

/** @provisional unverified-live — a warning can leave no usable quote. */
export const ProdigiQuoteResponseSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.enum(["Created", "created", ...Ok.options]), issues: Issues.nullish(), quotes: Quotes.min(1) }),
  z.object({
    outcome: z.enum(["CreatedWithIssues", "createdWithIssues"]),
    // Keep the 1.0 output type for consumers that iterate the top-level array.
    issues: Issues.nullish().transform(value => value ?? []),
    quotes: Quotes,
  }),
]).refine(({ outcome, issues, quotes }) =>
  (outcome !== "CreatedWithIssues" && outcome !== "createdWithIssues") ||
  !!issues?.length || quotes.some(quote => quote.issues?.length),
  "CreatedWithIssues requires at least one warning",
).refine(({ quotes }) => {
  const currency = quotes[0]?.costSummary.items.currency;
  return quotes.every(({ costSummary, items }) =>
    Object.values(costSummary).every(money => !money || money.currency === currency) &&
    !items?.some(item => item.unitCost && item.unitCost.currency !== currency));
}, "Mixed quote currencies");
export type ProdigiQuoteResponse = z.infer<typeof ProdigiQuoteResponseSchema>;

function jsonError<S extends number, O extends [string, ...string[]]>(status: S, outcomes: O) {
  return z.object({
    status: z.literal(status),
    body: z.object({ outcome: z.enum(outcomes) }),
    nonJson: z.never().optional(),
  });
}

/** @provisional unverified-live — never retain raw diagnostic bodies. */
export const ProdigiErrorSchema = z.union([
  jsonError(400, ["ValidationFailed", "validationFailed"]),
  jsonError(404, ["EntityNotFound", "entityNotFound", "EndpointDoesNotExist", "endpointDoesNotExist"]),
  jsonError(405, ["MethodNotAllowed", "methodNotAllowed"]),
  jsonError(409, ["InProgress"]),
  jsonError(415, ["InvalidContentType", "invalidContentType"]),
  z.object({
    status: z.union([z.literal(401), z.literal(403), z.literal(429), z.number().int().min(500).max(599)]),
    body: z.object({ outcome: Text.optional() }).optional(),
    nonJson: z.literal(true).optional(),
  }).refine(e => !(e.body && e.nonJson)),
]);
export type ProdigiError = z.infer<typeof ProdigiErrorSchema>;
