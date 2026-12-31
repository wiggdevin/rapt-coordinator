# Webhook backlog

## What exists

Neither repository has a webhook endpoint, inbox, webhook queue or backlog metric
on `main`. Today a backlog waits at the provider.

- **Stripe:** `rapt-private` has `verifyStripeWebhookSignature` only. No handler
  and no event de-duplication yet.
- **Prodigi:** `verifyWebhook` checks a `token` query parameter, because Prodigi
  callbacks carry no signature header. No endpoint calls it yet. Cardly callbacks
  are disabled.

A Stripe inbox is planned. Revise this page when it lands.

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

## Safe to do

No protected workflow for this exists yet, so keep resends, reinstatements and
fulfilment for the affected orders frozen and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

1. **Block first, for every refund and dispute.** Include partial and unresolved
   ones. Hold playback and fulfilment for the affected orders at once, then
   verify the payment's identity and real state while the hold stands. If you
   cannot tell which orders are affected, hold every one that might be. Keep the
   hold and a retry record durably, through duplicate, delayed and out-of-order
   events. Neither repository can hold playback or fulfilment yet, so escalate at
   once. For print jobs, see
   [print vendor outage](print-vendor-outage.md#safe-to-do).
2. **Restrict the affected copies.** This is a requirement on a protected
   operation that does not exist yet. It must call `recordRestriction` with
   `WITHDRAW_COPY` for each card, on a ledger built with a durable `primaryHook`,
   which is also not written. A restriction is done only when the result says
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
12 hours, for 21 days. Callbacks are checked with the `token` and allow one read
per order per 30 seconds. `event_id` is a hash of the order state read from
Prodigi, so de-duplicate on it. A dead `print.reconcile` job stops polling that
order: see [redrive](print-vendor-outage.md#queue-redrive). Reading an order by
hand needs the live key, so escalate.

**Confirm after merge: `rapt-private` PR 4.** `runStripeEventOnce` saves the
event ID and its effects in one transaction and answers `processed`, `ignored` or
`duplicate`. `stripe_events` holds successes only, so count a backlog in Stripe,
not in that table. Delay is `processed_at` minus `stripe_created_at`.

## Never safe

- Running the Stripe CLI, a ledger write or a print call with live credentials
  from an operator machine.
- Waiting for the amount or the final outcome before holding a refunded or
  disputed order.
- Reinstating automatically because a later payment or dispute event arrived.
- Using `WITHDRAW_EDITION` for a refund or dispute. It blocks every buyer.
- Raising `toleranceSeconds`, or replaying a saved request by hand.
- Resending an event by hand. No protected resend exists yet.
- Answering 2xx before the hold and the effects are saved. Stripe then stops
  retrying, and nothing here keeps a copy.
- Disabling or deleting the Stripe endpoint to quiet it. Retries due in that time
  are dropped. Stripe may disable a long-failing endpoint itself.
- Starting the handler without its webhook secret set. Check the setting is
  present first.
- In a planned rotation, expiring the old signing secret before the service has
  the new one. A leaked secret is the other way round: the Lead or the owner
  expires it at once, [by hand](README.md#revoking-a-secret-by-hand). Until the
  new one is deployed, the service still accepts the old one and refuses every
  genuine event, so hold fulfilment and escalate.
- **Confirm after merge: `rapt-private` PR 4.** Recording an event type you do not
  handle yet as ignored. Later deliveries answer `duplicate` for good.

## Confirm recovery

- The Stripe endpoint is enabled, with no failing deliveries for the period.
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
