# Mail provider key and webhook secret rotation

For Resend. The code is in `rapt-private`, under `src/mailer/`. Main contains a
working Resend sender and webhook handler. No production mail host exists yet.
Neither has been tried against the real Resend service.

| Setting | Notes |
| --- | --- |
| `RESEND_API_KEY` | Secret. Read once at start-up. |
| `RESEND_WEBHOOK_SECRET` | Secret, `whsec_...`. One value only. |
| `RESEND_FROM_DOMAIN` | Not a secret. |

Live values and live operations stay inside a protected GitHub Actions
environment: see [who runs live operations](README.md#who-runs-live-operations).
**No workflow rotates these yet.** Do not start a planned rotation: escalate to
the owner. Deleting a leaked key, or rotating a leaked signing secret, is done
by hand in Resend, by the Lead or the owner
([how](README.md#revoking-a-secret-by-hand)). The Lead or the owner also makes a
replacement key by hand: escalate, and copy no value to your machine. The other
steps below are what that workflow must do.

## Know this first

- **Restart rule, for every sender and the webhook host.** Revoke a leaked
  credential immediately by hand. Before any restart, preserve pending mail,
  idempotency records, webhook events and suppressions durably outside the
  process. If that is unavailable, freeze sending, isolate the affected route
  and escalate. Reconcile before resending. Resend logs cannot recover mail
  never submitted.
- After any restart, tell the owner when. Keep any sending that relies on the
  bounce and complaint list frozen until the earlier events are back. Bringing
  them back needs a protected replay that does not exist yet: do not replay by
  hand, and escalate.
- **Do not overwrite a secret during a change.** Save the new value under a new
  secret name and keep the old one until the change is finished. GitHub never
  shows a saved secret again, and roll back needs the old value.

## When to rotate

- At once after a leak.
- When someone who had access leaves.
- On the owner's schedule. None is set.

## API key: planned change

Old and new keys both work until you delete the old one.

1. Create a key with
   [sending access only](https://resend.com/docs/dashboard/api-keys/permissions),
   limited to the sending domain.
2. Put it in the protected environment and check it there.
3. Follow the [restart rule](#know-this-first), then restart every process that
   sends mail.
4. Send one test mail and find it in the Resend logs.
5. Delete the old key.

Do not change the sender name, domain or reply-to address in the same release.

**Roll back:** before step 5, switch back to the old key.

## API key: leaked

1. **Delete the old key first.** The Lead or the owner opens Resend's
   [API keys](https://resend.com/api-keys) page, then the key's More options,
   **Remove API key**. It takes effect at once.
2. **Prove it:** the key is no longer listed, a send with it is refused (HTTP
   401, or 400 "API key is invalid", which the sender reports as
   `api_key_rejected`), and a send with the new key and the same settings
   succeeds. Keep the old secret saved until both have run. No workflow runs
   these checks yet, so record the revocation as not proven. Also check
   Logs for later successful requests, if the filter still offers the key.
3. Check the Resend logs for mail you did not send. If it was a full-access key,
   also check API keys, domains and webhooks, and rotate the webhook secret.
4. Escalate to have a new key deployed, ideally within 23 hours.

Tell the owner from when to when the key was refused. The sender defers mail
that Resend refuses for its key (HTTP 401 or 403, or `api_key_rejected`), and
`dispatchDue` retries it. The sender gives up on a mail 7 days after storing it,
or 23 hours after the first try with an unknown result, whichever comes first.
The only outbox on `main` is in memory, so follow the
[restart rule](#know-this-first) before any restart. Reconcile the outbox and
provider logs before resending. Resume deferred messages under their original
idempotency keys. A new idempotency key can duplicate a message that is still
waiting for its automatic retry. No production mail host or protected operation
does this yet, so escalate.

## Webhook secret: planned or leaked

1. The Lead or the owner rotates the signing secret on the webhook's page in the
   Resend dashboard. For 24 hours Resend signs with the old and the new one.
   Resend's documents describe rotation only through its
   [API](https://resend.com/docs/api-reference/webhooks/rotate-signing-secret),
   which needs a full-access key and returns the new secret. If the page has no
   rotate control, that is the owner's call, and after a leak ask the owner to
   take the webhook route offline meanwhile.
2. Save the new secret under a new secret name. Point the host's
   `RESEND_WEBHOOK_SECRET` at it. Follow the [restart rule](#know-this-first),
   then restart the webhook host: within 24 hours when planned, as soon as the
   rule allows when leaked. The host accepts only the value it is set to.
3. Check that the webhook is still enabled in Resend (it turns off one that keeps
   failing) and that deliveries succeed. **Success in the first 24 hours does not
   show which value is loaded,** because Resend signs with both.
4. **Prove that the old secret is refused,** at once after a leak: the running
   host refuses a test message signed with it. A protected job can make one
   while the old value is still under its old secret name; no such job exists
   yet. Until that test has passed on every serving instance, record the
   revocation as not proven. A successful delivery, even after the 24 hours,
   does not replace the test.
5. The test covers only the instance it reaches. Run it on every serving
   instance, older deployments too, or remove them under the [restart
   rule](#know-this-first). Then check deliveries again after the 24 hours.

If you miss the 24 hours, deliveries fail. Resend [retries for about a
day](https://resend.com/docs/webhooks/retries-and-replays), then a protected
replay is needed: do not replay by hand, and escalate. Keep sending frozen until
bounces and complaints are recorded again.

After a leak, tell the owner the time window. Bounces and complaints from that
window may be false. If a buyer stops getting mail, escalate.

**Roll back (planned change only):** within the 24 hours the old value still
verifies. Never set a leaked value again.

## Check it worked

- A test mail is accepted and shows in the Resend logs.
- A webhook delivery succeeds.
- The old key is gone in Resend.
- No mail failed with `expired_in_outbox` or `outcome_unknown` during the
  change.

A rejected key sends nothing, so it causes no duplicate. A retried mail with an
unknown first result could go out twice with a new API key: Resend does not say
whether it matches repeats per API key.

## If a key or secret is lost

Create a new one in Resend and follow the planned change. No data depends on the
old one.

## Never

- Delete and recreate the webhook to rotate its secret.
- Use a full-access key to send mail.
- Restart a sender or the webhook host without following the [restart
  rule](#know-this-first).
- Put a key or secret in a file, chat, ticket, pull request, command line or log.
