import { z } from "zod";

/** unverified-live. Version of the snapshot webhook endpoint, not the SDK. */
export const STRIPE_API_VERSION = "2025-03-31.basil";

const Id = z.string().min(1);
const Amount = z.number().int().safe().nonnegative();
const Currency = z.string().regex(/^[a-z]{3}$/);
const Metadata = z.record(z.string());
const PaymentIntent = z.union([Id, z.object({ object: z.literal("payment_intent"), id: Id })]).nullable();
const Charge = z.union([Id, z.object({ object: z.literal("charge"), id: Id })]);

export const StripeCheckoutSessionSchema = z.object({
  object: z.literal("checkout.session"),
  id: Id,
  mode: z.enum(["payment", "setup", "subscription"]),
  status: z.literal("complete"),
  payment_status: z.enum(["paid", "unpaid", "no_payment_required"]),
  payment_intent: PaymentIntent,
  client_reference_id: Id.nullable(),
  amount_total: Amount.nullable(),
  currency: Currency.nullable(),
  metadata: Metadata.nullable(),
});

export const StripeChargeSchema = z.object({
  object: z.literal("charge"),
  id: Id,
  payment_intent: PaymentIntent,
  amount: Amount,
  amount_refunded: Amount,
  refunded: z.boolean(), // false for partial refunds
  currency: Currency,
  metadata: Metadata,
});

export const StripeDisputeSchema = z.object({
  object: z.literal("dispute"),
  id: Id,
  charge: Charge,
  payment_intent: PaymentIntent,
  amount: Amount,
  currency: Currency,
  reason: z.string().min(1),
  status: z.enum([
    "warning_needs_response", "warning_under_review", "warning_closed",
    "needs_response", "under_review", "won", "lost",
  ]),
  metadata: Metadata,
});

export const StripeRefundSchema = z.object({
  object: z.literal("refund"),
  id: Id,
  charge: Charge.nullable(),
  payment_intent: PaymentIntent,
  amount: Amount,
  currency: Currency,
  status: z.enum(["pending", "requires_action", "succeeded", "failed", "canceled"]).nullable(),
  metadata: Metadata.nullable(),
});

const Envelope = z.object({
  id: Id,
  object: z.literal("event"),
  api_version: z.literal(STRIPE_API_VERSION),
  created: z.number().int().safe().nonnegative(),
  livemode: z.boolean(),
  pending_webhooks: z.number().int().nonnegative(),
  request: z.object({ id: Id.nullable(), idempotency_key: Id.nullable() }).nullable(),
});

function event<T extends string, S extends z.ZodTypeAny>(type: T, object: S) {
  return Envelope.extend({ type: z.literal(type), data: z.object({ object }) });
}

/** Parse only after authenticating the raw webhook. Bind every event to its own object type. */
export const StripeEventSchema = z.discriminatedUnion("type", [
  event("checkout.session.completed", StripeCheckoutSessionSchema),
  event("charge.refunded", StripeChargeSchema),
  event("charge.dispute.created", StripeDisputeSchema),
  event("charge.dispute.closed", StripeDisputeSchema),
  event("refund.created", StripeRefundSchema),
]);
export type StripeEvent = z.infer<typeof StripeEventSchema>;
