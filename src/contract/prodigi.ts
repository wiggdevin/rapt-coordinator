import { z } from "zod";

/** Prodigi Print API v4.0 wire projections. Discard addresses, assets and trace data. */
const Order = z.object({
  id: z.string().min(1),
  merchantReference: z.string().nullable().optional(),
  status: z.object({
    stage: z.string().min(1),
    issues: z.array(z.object({ errorCode: z.string().min(1) })).optional(),
    details: z.record(z.string()).optional(),
  }),
});

export const ProdigiOrderResponseSchema = z.object({
  outcome: z.enum(["Created", "AlreadyExists", "Ok"]),
  order: Order,
});
export const ProdigiCancelResponseSchema = z.object({
  outcome: z.literal("Cancelled"),
  order: Order.extend({ status: Order.shape.status.extend({ stage: z.literal("Cancelled") }) }),
});
export const ProdigiOrdersListSchema = z.object({
  outcome: z.literal("Ok"),
  orders: z.array(Order),
});

const Action = z.object({ isAvailable: z.enum(["Yes", "No"]) });
export const ProdigiActionsSchema = z.object({
  outcome: z.literal("Ok"),
  cancel: Action,
  changeRecipientDetails: Action,
  changeShippingMethod: Action,
  changeMetaData: Action,
});

export const ProdigiMoneySchema = z.object({
  amount: z.string().regex(/^\d+\.\d+$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
});

const Quotes = z.array(z.object({
  shipmentMethod: z.string().min(1),
  costSummary: z.object({
    items: ProdigiMoneySchema,
    shipping: ProdigiMoneySchema,
    branding: ProdigiMoneySchema,
    totalCost: ProdigiMoneySchema,
    totalTax: ProdigiMoneySchema,
  }),
})).min(1);
const Issue = z.object({ errorCode: z.string().min(1) });
export const ProdigiQuoteResponseSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("Created"), quotes: Quotes }),
  z.object({ outcome: z.literal("CreatedWithIssues"), issues: z.array(Issue).min(1), quotes: Quotes }),
]);

/** Inspect HTTP status and content before JSON decoding. Never retain a raw error body. */
export const ProdigiErrorSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal(404), body: z.object({ outcome: z.literal("EntityNotFound") }) }),
  z.object({ status: z.literal(500), nonJson: z.literal(true) }),
]);
