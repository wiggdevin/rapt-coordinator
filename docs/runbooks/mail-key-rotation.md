# Mail provider key and webhook secret rotation

For Resend. **Applies once `rapt-private` #5 lands** (checked at its `3eccc4e`).
No mail host exists yet.

| Setting | Notes |
| --- | --- |
| `RESEND_API_KEY` | Secret. Read once at start-up. |
| `RESEND_WEBHOOK_SECRET` | Secret, `whsec_...`. One value only. |
| `RESEND_FROM_DOMAIN` | Not a secret. |

Live values and live operations stay inside a protected GitHub Actions
environment: see [who runs live operations](README.md#who-runs-live-operations).
**No workflow rotates these yet.** Do not start a planned rotation: escalate to
the owner. Deleting a leaked key, or rotating a leaked signing secret, is done by
hand in Resend, by the Lead or the owner
([how](README.md#revoking-a-secret-by-hand)). Who makes a replacement key and
puts new values in GitHub is not settled: escalate, and copy no value to your
machine. The other steps below are what that workflow must do.

## Know this first

- The outbox, the suppression list and the webhook store are only in memory so
  far. **A restart loses every waiting mail and forgets every bounce and
  complaint.** Do not restart a sender or the webhook host for a planned change
  until durable ones exist.
- After any restart, replay the earlier bounce and complaint events from the
  Resend dashboard before sending resumes (delivered ones can be replayed too).
  Tell the owner if some cannot be replayed.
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
3. Restart every process that sends mail.
4. Send one test mail and find it in the Resend logs.
5. Delete the old key.

Do not change the sender name, domain or reply-to address in the same release. A
retried mail that differs from its first try is refused and fails for good.

**Roll back:** before step 5, switch back to the old key.

## API key: leaked

1. **Delete the old key first.** The Lead or the owner opens Resend's
   [API keys](https://resend.com/api-keys) page, then the key's More options,
   **Remove API key**. It takes effect at once.
2. **Prove it:** the key is no longer listed, and a send with it is refused
   (HTTP 401, or `api_key_rejected`). Keep the old secret saved until that check
   has run. No workflow runs it yet, so record the revocation as not proven. Also
   check Logs for later successful requests, if the filter still offers the key.
3. Check the Resend logs for mail you did not send. If it was a full-access key,
   also check API keys, domains and webhooks, and rotate the webhook secret.
4. Escalate to have a new key deployed, ideally within 23 hours.

While the key is rejected, mail stays queued:

- A mail waits up to 7 days, then fails and its content is erased.
- A mail whose earlier try had an unknown result fails 23 hours after that try.
- After the fix, waiting mail can take up to 6 hours to go out.

Those times need a durable outbox. Today, deploying a new key restarts the sender
and loses the queue.

There is no command to send a failed mail again. The same idempotency key only
returns the old failure, so the host must use a new key. For `outcome_unknown`,
check the Resend logs first.

## Webhook secret: planned or leaked

1. The Lead or the owner rotates the signing secret on the webhook's page in the
   Resend dashboard. For 24 hours Resend signs with the old and the new one.
   Resend's documents describe rotation only through its
   [API](https://resend.com/docs/api-reference/webhooks/rotate-signing-secret),
   which needs a full-access key and returns the new secret. If the page has no
   rotate control, that is the owner's call, and after a leak ask the owner to
   take the webhook route offline meanwhile.
2. Save the new secret under a new secret name. Point the host's
   `RESEND_WEBHOOK_SECRET` at it and restart the webhook host: within 24 hours
   when planned, at once when leaked. The host accepts only the value it is set
   to.
3. Check that the webhook is still enabled in Resend (it turns off one that keeps
   failing) and that deliveries succeed. **Success in the first 24 hours does not
   show which value is loaded,** because Resend signs with both.
4. **Prove that the old secret is refused,** at once after a leak: the running host
   refuses a test message signed with it. A job can make one while the old value
   is still under its old secret name; no such job exists yet. Without it, wait
   out the 24 hours. Resend then signs only with the new secret, so a delivery
   that succeeds proves the host that took it holds the new one, and it accepts
   nothing else.
5. Either proof covers only one instance. Replace or remove every other one, older
   deployments too, before you call the old secret refused. Then check deliveries
   again after the 24 hours.

If you miss the 24 hours, deliveries fail. Resend
[retries for about a day](https://resend.com/docs/webhooks/retries-and-replays),
then replay them from its dashboard. Bounces and complaints are not recorded
until then.

After a leak, tell the owner the time window. A holder could report false bounces
or complaints and stop mail to a buyer. Nothing can list or lift a suppression
yet, so the owner may need to ask an affected buyer for another address.

**Roll back (planned change only):** within the 24 hours the old value still
verifies. Never set a leaked value again.

## Check it worked

- A test mail is accepted and shows in the Resend logs.
- A webhook delivery succeeds.
- The old key is gone in Resend.
- No mail failed with `expired_in_outbox` or `outcome_unknown` during the change.

A rejected key sends nothing, so it causes no duplicate. A retried mail with an
unknown first result could go out twice with a new key: Resend does not say
whether it matches repeats per key.

## If a key or secret is lost

Create a new one in Resend and follow the planned change. No data depends on the
old one.

## Never

- Delete and recreate the webhook to rotate its secret.
- Use a full-access key to send mail.
- Restart a sender with mail waiting in the in-memory outbox, except to replace a
  leaked key. That mail is lost, and the host must create it again.
- Put a key or secret in a file, chat, ticket, pull request, command line or log.
