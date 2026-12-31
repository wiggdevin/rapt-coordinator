# Webhook backlog

## What exists

`rapt-private` `main` has Stripe webhook code in `src/stripe`, and nothing in
either repository serves it. Neither has a database inbox, a webhook queue or a
backlog metric. Today a backlog waits at the provider.

- **Stripe:** `createStripeWebhookHandler` checks the signature, stores the
  event and any pending hold, then answers 200. `StripeInboxProcessor.drain()`
  acts on the event later. Its inbox and order store have in-memory versions
  only. The same event delivered twice is stored once. A refund or dispute
  creates a pending hold only when it identifies a payment. With both references
  null, processing reports `no_payment_reference` with no hold. Escalate and
  block affected orders independently.
- **Prodigi:** `verifyWebhook` checks the callback `token`. No endpoint calls it
  yet. Cardly callbacks are disabled.

Revise this page when a database inbox or an endpoint is on `main`.

## How you notice

- Stripe shows deliveries pending or failing.
- An order is paid in Stripe but not marked paid. A refunded or disputed card
  still plays.
- Verification errors:

| Error | Look at |
| --- | --- |
| `Missing Stripe-Signature header`, `Malformed Stripe-Signature header` | What is calling the endpoint, or a proxy dropping headers. |
| `Stripe webhook timestamp outside tolerance` | Server clock, or an old request replayed. The limit is 300 seconds. |
| `Invalid Stripe webhook signature` | Wrong secret, or the body changed before the check. |

The handler on `main` replies with a short code, not these messages:
`missing_header`, `malformed_header`, `timestamp_outside_tolerance`,
`signature_mismatch` or `invalid_payload`. `wrong_mode` means live and test are
mixed. `not_stored` and `unexpected_event_shape` are 500 replies: do not take
the event as kept.

## Safe to do

No protected workflow for this exists yet, so keep resends, reinstatements and
fulfilment for the affected orders frozen and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

1. **Block first, for every refund and dispute.** Include partial and unresolved
   ones. Hold playback and fulfilment for the affected orders at once, then
   verify the payment's identity and real state while the hold stands. If you
   cannot tell which orders are affected, hold every one that might be. Keep the
   hold and a retry record durably, through duplicate, delayed and out-of-order
   events. Do not assume that a hold is in force: check it, and escalate at
   once. For print jobs, see
   [print vendor outage](print-vendor-outage.md#safe-to-do).
2. **Restrict the affected copies.** This is a requirement on a protected
   operation that does not exist yet. It must call `recordRestriction` with
   `WITHDRAW_COPY` for each card, on a ledger built with a durable
   `primaryHook`. A restriction is done only when the result says
   `witnessed: true` and the primary shows it finalized. A retry keeps the same
   `op_id` and payload. If ledger integrity is uncertain, do not write: keep the
   hold and the retry record, and follow
   [witness fork or gap](witness-fork-or-gap.md).
3. While events cannot be saved, the endpoint must answer with a non-2xx status.
   Stripe
   [retries for up to three days](https://docs.stripe.com/webhooks/process-undelivered-events).
4. Find the cause: secret, clock, raw body or database. Check in the Dashboard
   that the Stripe endpoint is still enabled. Changing the endpoint, a secret or
   the deployment needs a protected workflow. Revoking a leaked secret is the
   exception ([by hand](README.md#revoking-a-secret-by-hand)).
5. Catch up:
   - Let automatic retries run.
   - Do not resend from the Dashboard or the CLI. Stripe
     [limits how late](https://docs.stripe.com/webhooks) an event can be resent
     (15 days from the Dashboard, 30 days by CLI) or listed (30 days), so
     escalate early.
   - A protected resend, which does not exist yet, must first check that the
     handler can take the same event twice.
6. Events can arrive in any order. Act on the current state of the payment or
   refund, not on the order of arrival. A later payment or dispute event never
   lifts a hold by itself.

**Prodigi:** while a print worker runs, polling covers missed callbacks for an
accepted or in-production order: about 1 and 5 hours after acceptance, then every
12 hours, for 21 days. De-duplicate on `event_id`. A dead `print.reconcile` job
stops polling that order: see
[redrive](print-vendor-outage.md#queue-redrive). Reading an order by hand needs
the live key, so escalate.

Count a Stripe backlog in Stripe.

## Never safe

- Running the Stripe CLI, a ledger write or a print call with live credentials
  from an operator machine.
- Waiting for the amount or the final outcome before holding a refunded or
  disputed order.
- Reinstating automatically because a later payment or dispute event arrived.
- Using `WITHDRAW_EDITION` for a refund or dispute. It blocks every buyer.
- Raising `toleranceSeconds`, or replaying a saved request by hand.
- Resending an event by hand. No protected resend exists yet.
- Answering 2xx before the event and any hold are saved. Stripe then stops
  retrying.
- Disabling or deleting the Stripe endpoint to quiet it. Retries due in that time
  are dropped. Stripe may disable a long-failing endpoint itself.
- Starting the handler before its whole configuration is checked in the
  protected environment.
- In a planned rotation, expiring the old signing secret before the service has
  the new one. A leaked secret is the other way round: the Lead or the owner
  expires it at once, [by hand](README.md#revoking-a-secret-by-hand). Then hold
  fulfilment and escalate until the new one is deployed. Until then, confirm each
  event in Stripe before you act on it.
- Subscribing the endpoint to types outside `HANDLED_EVENT_TYPES`, or counting
  on a redelivery to process an event that was stored as ignored.

## Confirm recovery

- The Stripe endpoint is enabled, with no failing deliveries for the period.
  Do not take that as proof that an event was processed. Check that none is
  still waiting and that every `needs_review` event is handled.
  Everything that `delivery_success=false` still returns is accounted for. Only
  a protected operation may run that list.
- Each paid checkout session has exactly one paid order.
- Every affected payment, copy and order is checked. Every refund and dispute,
  including partial and unresolved ones, still has its fulfilment hold, and its
  playback is held or its copies are restricted.
- Before anything reopens, every pending restriction is witnessed and finalized
  by the primary, the required ledger checks pass, and every cancellation it
  needs is done or still tracked.
- No new verification errors.
