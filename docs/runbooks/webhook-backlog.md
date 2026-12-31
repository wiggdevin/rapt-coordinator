# Webhook backlog

## What exists

Neither repository has a webhook endpoint, inbox, queue or backlog metric on
`main`. Today a backlog waits at the provider.

- **Stripe:** `rapt-private` has `verifyStripeWebhookSignature` only. No handler
  and no event de-duplication yet.
- **Prodigi:** on `main`, `verifyWebhook` expects a signature header. Prodigi
  callbacks carry none, so it would reject real ones. (After PR 6 it checks a
  `token` query parameter instead: confirm after merge.) Read order state with
  `lookup(clientOrderId)`.

A Stripe inbox is planned. Revise this page when it lands.

## How you notice

- Stripe shows deliveries pending or failing.
- An order is paid in Stripe but not marked paid. A refunded card still plays.
- Verification errors:

| Error | Look at |
| --- | --- |
| `Missing Stripe-Signature header`, `Malformed Stripe-Signature header` | What is calling the endpoint, or a proxy dropping headers. |
| `Stripe webhook timestamp outside tolerance` | Server clock, or an old request replayed. The limit is 300 seconds. |
| `Invalid Stripe webhook signature` | Wrong secret, or the body changed before the check. |

## Safe to do

1. **Refunds and disputes first.** Block only the refunded copies, where playback
   is served (primary database or edge; nothing on `main` does this). In the
   ledger call `recordRestriction` with `WITHDRAW_COPY` for each card and check
   `witnessed: true` (confirm after merge: PR 4). Never use `WITHDRAW_EDITION`
   for a refund: it blocks every buyer. `charge.refunded` also fires for partial
   refunds, so check the amount first.
2. While you cannot save events, answer with a non-2xx status. Stripe
   [retries for up to three days](https://docs.stripe.com/webhooks/process-undelivered-events).
3. Fix the cause: secret, clock, raw body or database. Check that the Stripe
   endpoint is still enabled.
4. Before you resend anything, check the handler can take the same event twice.
5. [Catch up](https://docs.stripe.com/webhooks):
   - Wait for automatic retries.
   - Resend from the Dashboard, up to 15 days after the event.
   - `stripe events resend <event_id> --webhook-endpoint=<endpoint_id> --live`,
     up to 30 days. Without `--live` the command uses a sandbox.
   - List events with `delivery_success=false` to find what is left (30 days).
6. Events can arrive in any order. Act on the current state of the payment or
   refund, not on the order of arrival.

**Prodigi:** call `lookup` for each open order.
**Confirm after merge: PR 6.** Polling covers missed callbacks: about 1 and 5
hours after acceptance, then every 12 hours, for 21 days. Callbacks are checked
with a `token` query parameter and allow one read per order per 30 seconds. A
dead `print.reconcile` job stops polling that order: see
[redrive](print-vendor-outage.md#queue-redrive-confirm-after-merge-pr-6).

**Confirm after merge: `rapt-private` PR 4.** `runStripeEventOnce` saves the
event ID and its effects in one transaction and answers `processed`, `ignored` or
`duplicate`. `stripe_events` holds successes only, so count a backlog in Stripe,
not in that table. Delay is `processed_at` minus `stripe_created_at`.

## Never safe

- Raising `toleranceSeconds`, or replaying a saved request by hand. Resend from
  Stripe.
- Answering 2xx before the effects are saved. Stripe then stops retrying, and
  nothing here keeps a copy.
- Disabling or deleting the Stripe endpoint to quiet it. Retries due in that time
  are dropped. Stripe may disable a long-failing endpoint itself.
- Starting the handler without its webhook secret set. Check the setting is
  present first.
- In a planned rotation, expiring the old signing secret before the service has
  the new one. A leaked secret is the other way round: expire it at once.
- **Confirm after merge: `rapt-private` PR 4.** Recording an event type you do not
  handle yet as ignored. Later deliveries answer `duplicate` for good.
- On `main`, de-duplicating Prodigi events on `event_id` when the body has no
  `id`, because it is built from the clock. Use a hash of the raw body. (After
  PR 6 `event_id` is a hash of the order state read from Prodigi, so
  de-duplicate on it: confirm after merge.)

## Confirm recovery

- The Stripe endpoint is enabled, with no failing deliveries for the period.
  Everything that `delivery_success=false` still returns is accounted for.
- Each paid checkout session has exactly one paid order.
- Every refund or dispute that should stop playback has it restricted.
- No new verification errors.
