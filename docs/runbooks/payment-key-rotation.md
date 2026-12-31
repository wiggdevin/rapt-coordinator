# Payment provider key and webhook secret rotation

For Stripe. **Applies once `rapt-private` #6 lands** (checked at its `f0f8681`).
No Stripe API adapter or webhook host exists yet, so neither secret has a setting
name: the host will pass them in. On `main` there is only a signature check that
takes one secret, and nothing calls it.

| Secret | Notes |
| --- | --- |
| API key | A restricted key with write access to Checkout Sessions and read access to PaymentIntents. Nothing more. |
| Webhook signing secret | `signingSecret`, plus `previousSigningSecret` only during a rotation. Read at start-up. |

Live values and live operations stay inside a protected GitHub Actions
environment: see [who runs live operations](README.md#who-runs-live-operations).
**No workflow rotates these yet.** Do not start a planned rotation: escalate to
the owner. Revoking a leaked secret is done by hand in the Stripe Dashboard, by
the Lead or the owner ([how](README.md#revoking-a-secret-by-hand)). Who makes a
replacement and puts it in GitHub is not settled: escalate, and copy no value to
your machine. The other steps below are what that workflow must do.

## Know this first

- The only webhook inbox so far is in memory. **A restart loses stored events and
  the card blocks they made**, and Stripe does not send an accepted event again
  on its own. Do not restart for a planned change until a durable inbox exists.
  After a restart for a leak, resend the events from the Dashboard (up to 15
  days).
- **Do not overwrite a secret during a change.** Save the new value under a new
  secret name and keep the old one until the change is finished. GitHub never
  shows a saved secret again, and roll back needs the old value.

## When to rotate

- At once after a leak.
- When someone who had access leaves.
- On the owner's schedule. None is set.

## API key: planned change

Old and new keys can work side by side.

1. In the same Stripe account and mode, create a new restricted key with the same
   two permissions, or use **Rotate key** with a
   [delayed expiry](https://docs.stripe.com/keys) (up to 7 days).
2. Put it in the protected environment. Rehearse with a test-mode key first. That
   does not test the live key: the two modes use different keys.
3. Restart every web and worker process.
4. Wait until the **new** key's request log in Stripe shows a successful call and
   the old one is quiet.
5. Expire the old key.

**Roll back:** until the old key expires, switch back to it. With **Rotate key**
that is the time you chose. After that, create another key.

## API key: leaked

1. The Lead or the owner opens the key's menu on Stripe's
   [API keys](https://dashboard.stripe.com/apikeys) page and picks **Expire key**,
   not Rotate. Check the mode: live and test keys are separate.
2. **Prove it:** the page no longer offers the key, and a call with it answers
   401 `api_key_expired`. Keep the old secret saved until that check has run. No
   workflow runs it yet, so record the revocation as not proven. Our service will
   not tell you: it reports a refused key as `stripe_unavailable`, like an outage.
3. Read its
   [request log](https://docs.stripe.com/keys-best-practices) for calls you did
   not make. If it was a full secret key, also check refunds, payouts and account
   changes.
4. Escalate to have a new restricted key deployed (see Know this first).
5. Start the failed checkouts again (below).

## What fails while the key is wrong

- A checkout cannot start. Call `start()` again for the **same order**. A payment
  page can only be opened in the first 23 hours of an order, and needs about half
  an hour left. Make a new order only after `start()` answers
  `checkout_window_closed`, and not while a delayed payment for the old one is
  still settling.
- Paid events wait in the inbox and are retried, up to 30 minutes apart, and are
  listed as stuck from the eighth try. They are kept only if the inbox is
  durable.
- Refunds and disputes still turn playback off. They need no API call.

Stripe's documents do not say outright that a checkout retried with a new key in
the same account gets the same page. Check it in test mode once.

## Webhook secret: planned change

1. In Stripe, roll the endpoint's secret and
   [delay expiry](https://docs.stripe.com/webhooks) of the old one (up to 7 days).
   Stripe signs with both.
2. Deploy the new one as `signingSecret` and the old one as
   `previousSigningSecret`. Restart.
3. Check that deliveries succeed.
4. After Stripe has expired the old one, remove `previousSigningSecret`, restart,
   and check again that new deliveries answer 200. **The code never drops it on
   its own.** Until this check, nothing has proven the new secret: deliveries
   also pass on the old one.

**Roll back:** a roll cannot be undone in Stripe. If the new release fails while
both secrets are active, run the last release with the old secret, then fix and
deploy again before Stripe expires it.

## Webhook secret: leaked

A holder can forge payment events, including "paid".

1. The Lead or the owner opens the endpoint under Workbench, Webhooks, picks
   **Roll secret** and expires the old one **now**.
2. Escalate to have only the new one deployed. Never set a leaked value as
   `previousSigningSecret`. **Step 1 does not protect our side:** the running
   service accepts the old secret until this is live. If that cannot happen at
   once, ask the owner to take the webhook route offline. Do not disable the
   endpoint in Stripe.
3. Until it is deployed, Stripe's own deliveries fail: orders are not marked
   paid, and refunds and disputes do not turn cards off. Watch the Stripe
   Dashboard. No workflow can block a card yet, so give the owner the order
   numbers. Stripe [retries for up to 3 days](https://docs.stripe.com/webhooks);
   after that, resend from the Dashboard (up to 15 days).
4. **Prove the old secret is refused,** once every instance, older deployments
   that still answer too, holds only the new one: an event signed with the old one
   gets `Invalid Stripe webhook signature`
   ([check](README.md#revoking-a-secret-by-hand)). Until that has been shown on
   all of them, record it as not proven and treat the old secret as live.
5. Check against Stripe every order marked paid, and every card turned off by a
   refund or dispute, since the leak. A forged event can do either. Nothing turns
   a card back on by itself: escalate.

See [webhook backlog](webhook-backlog.md).

## Check it worked

- Deliveries answer 200 and none answer `signature_mismatch`, checked after
  `previousSigningSecret` is removed.
- The new key's request log in Stripe shows a successful call. For a live key, a
  test-mode checkout proves nothing.
- The old key or secret no longer appears as active in Stripe.
- `livemode` matches the keys: `true` only with live keys and the live endpoint's
  secret. It is set by hand, in two places. Nothing checks it at start-up: a
  mismatch shows later as `session_mismatch` at checkout or `wrong_mode` on
  deliveries.

## If a secret is lost

Nothing is lost with it. Create a new one in Stripe and follow the planned
change.

## Never

- Switch to a different Stripe account while orders are open.
- Use a full secret key where a restricted one works.
- Leave `previousSigningSecret` set after a rotation.
- Delete or disable the webhook endpoint to rotate or to quiet it.
- Put a key or secret in a file, chat, ticket, pull request, command line or log.
