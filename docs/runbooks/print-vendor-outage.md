# Print vendor outage and dead-letter redrive

- `main` (before PR 6) has the Prodigi adapter only: no queue, retry, timeout,
  dead letter or fallback vendor.
- PR 6 adds them; its Cardly fallback is off by default. **Every step that names
  the queue is confirm after merge: PR 6.** It has no CLI: `stats()` and
  `redrive()` are calls from host code.

## How you notice

- `main`: `Prodigi quote failed (status)`, `Prodigi submit failed (status)`,
  `Prodigi lookup failed (status)`, `Prodigi response missing order.id`, or a raw
  network error. A call can also hang: no timeout is set.
- After PR 6 (confirm after merge): `Print provider HTTP <status>`,
  `Print provider timeout or network failure`, or a bare code such as
  `invalid_response`. A submit times out after 95 seconds, other calls after 20.
- One 500 is not an outage. Prodigi's sandbox has returned a non-JSON 500 for a
  malformed order. Probe with `quote()` or `lookup()`, which place nothing.
- Queue (confirm after merge: PR 6): `onError` receives a code, or
  `Print queue database error`. It does not always mean a dead job: `internal`
  also reports its first failure while still retrying, and `vendor_attention`
  with no dead job means Prodigi has not downloaded the artwork. Keep the artwork
  URL working for at least 24 hours after submission, longer through holds and
  retries.
- Queue (confirm after merge: PR 6): `stats()` shows `pending`, `retrying`,
  `dead`, `redriveConflicts`, `stuck` and `oldestPendingSeconds`. Dead jobs are
  rows named `print_dead` in `print_queue.job`. The reason is in `source_output`.
  A job that dies by queue expiry or lost heartbeat does not call `onError`.

## Safe to do on `main`

After PR 6 (confirm after merge): do not `submit` a queued order by hand, redrive
it instead. In any script pass `sandbox: false`, or the adapter talks to the
sandbox and a healthy `quote()` proves nothing about production.

1. Stop submitting new orders.
2. Keep each job and its idempotency key.
3. Before any retry call `lookup(client_order_id)`. Only if it returns `null`,
   call `submit(job, theSameKey)`.
4. Check the real status with the vendor. `lookup` reports any unknown stage as
   `accepted` and never returns `failed`. (After PR 6 it also sets
   `attention: "unknown_status"`: confirm after merge.)
5. `cancel()` does not throw when refused. Check `cancelled` is `true`. (After
   PR 6 it throws on an HTTP error or an order Prodigi cannot find: confirm after
   merge.)

US direct gift mail cannot go through Prodigi (UK only). On `main` the error
names a fallback that does not exist. After PR 6 (confirm after merge) the error
is `validation` or `configuration`, and a Cardly fallback exists, off unless
`PRINT_FALLBACK_VENDOR=cardly`.

## Queue: during the outage (confirm after merge: PR 6)

- **Do not wait on an on-hold cancel.** If Prodigi answers 404 for an on-hold
  order, `print.cancel` stays in `retry` for up to 21 days with no `onError`,
  then dies as `reconcile_horizon_exceeded`, and the card can print meanwhile.
  Look for these rows in `print_work` and ask Prodigi to cancel by hand.
- Otherwise let it retry. Network errors, 429, 5xx, a 409 `InProgress` reply and
  unexpected errors (`internal`) back off from 2 seconds up to 1 hour, 20 times,
  which is at least about 10 hours. A longer outage starts dead-lettering.
- **Exception:** a 500 with a body that is not JSON gets one retry only if the
  job has not retried before. Otherwise it dead-letters at once as `http_500`. It
  can be an outage or a bad order.
- A 429 or `Retry-After` pauses the whole vendor for up to 1 hour. Jobs held by
  the pause use no retries. The job that got the reply uses one.
- To pause printing, shut down every worker process (each awaits `queue.stop()`
  as it exits). Calling `stop()` from your own script pauses nothing. While
  stopped, cancellations and deletion requests also wait, and the 8-hour and
  21-day clocks keep running.

## Queue: redrive (confirm after merge: PR 6)

1. Read the code in `source_output`:

| Code | Cause | Before redrive |
| --- | --- | --- |
| `timeout`, `http_5xx`, `http_429` | Vendor down too long, or a non-JSON 500 | Confirm the vendor is back. For `http_500`, check the order itself too. |
| `invalid_response`, `response_too_large`, other `http_4xx` | Unreadable reply or refused request | On a submit the order may exist. Check with the vendor and fix the cause. |
| `http_401`, `http_403` | API key | Fix the key. Every job that ran meanwhile died the same way. |
| `http_409` | Conflict | Look for an existing order first. |
| `validation` | Bad input (for example a US postcode that is not a ZIP), or an artwork host not in `PRINT_ASSET_ALLOWED_HOSTS` | Fix the input or setting. |
| `internal` | Unexpected error, such as a database blip or a bug, after all retries | Check your store and database logs and fix the cause. |
| `configuration`, `missing_dispatcher` | Setup, including a missing API key, a disabled or removed Cardly fallback, or a Cardly test-mode reply | Configure it. After a test-mode reply to a submit, check Cardly first. |
| `vendor_attention`, `unknown_status`, `order_mismatch` | The vendor order needs a person | Resolve it with the vendor. |
| `unresolved_acceptance` | Cleanup or a poll found no order for 8 hours | Check the vendor by hand. |
| `reconcile_horizon_exceeded` | Still open after 21 days. On `print.cancel`: the on-hold order never appeared | Resolve it with the vendor, then record the final status in the private order store. A redriven poll does not ask the vendor and fails while the stored order is open. A redriven cancel does ask. |

2. Check with the vendor whether the order already exists.
3. Fix the cause.
4. Redrive one exact task: `await queue.redrive({ orderId, generation, vendor, type })`.
   It returns `1` when the job moved and `0` when it did not. A redriven submit
   looks the order up before it posts.
5. Redrive `print.cancel` first, because the card may be about to print. For an
   order needing attention, redrive `print.reconcile` **before**
   `print.submit`. If submit goes first, redriving the dead reconcile job returns
   `0` and moves it from `dead` to `redriveConflicts`, and it can never be
   redriven. A live poll normally covers it. If none exists, `enqueue` a new
   `print.reconcile`.

## Never safe

- Resubmitting with a new idempotency key, or without a `lookup` first.
- Treating a timeout as "the vendor got nothing".
- Queue (confirm after merge: PR 6):
  - Raising the order generation to retry a failed or uncertain submit. It makes
    a new key and can print a second card.
  - Deleting or purging rows in `print_queue.job`. They stop replays.
  - Using pg-boss's own redrive on `print_dead` without a task filter. It moves
    up to 1,000 jobs.
  - Calling `enqueue` to restart a dead submit, cancel or vendor deletion. It
    returns `false`.
  - Using `queue.cancel()` to hold an order. A cancelled one-shot job can never
    be queued again for that generation.
  - Switching an order to another vendor after a timeout, or redriving an
    uncertain Cardly submit without checking by hand. The fallback is not an
    outage failover.

## Confirm recovery

- `quote()` succeeds again, against the live API.
- Exactly one vendor order per `client_order_id`. Check in the vendor dashboard:
  `lookup` on `main` shows only the first match. (After PR 6 it throws
  `order_mismatch` if there is more than one: confirm after merge.)
- Queue (confirm after merge: PR 6): `pending`, `retrying` and `dead` fall,
  `stuck` is 0, and every `redriveConflicts` job is accounted for.
  `oldestPendingSeconds` reads 0 while a vendor pause holds jobs, so it proves
  nothing alone.
- Queue (confirm after merge: PR 6): the private order store shows the vendor
  order ID, the expected status and no attention flag or `warning`. A completed
  job row alone is not proof: a deferred job leaves a `completed` row while a new
  row does the work, submit completes quietly for deleted, unpaid, stale or
  refused orders, and a completed cancel can hold a refusal.

Code: `src/print/prodigi.ts`. PR 6: `docs/print/README.md`, `src/queue/`,
`src/print/pipeline.ts`.
