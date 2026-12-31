# Print vendor outage and dead-letter redrive

- The print code is a library: the Prodigi and Cardly adapters and a Postgres
  queue with retries, timeouts and dead letters. The Cardly fallback is off by
  default.
- It has no CLI, and this repository runs no worker. `stats()` and `redrive()`
  are calls from host code.

## How you notice

- `Print provider HTTP <status>`, `Print provider timeout or network failure`, or
  a bare code such as `invalid_response`. A submit times out after 95 seconds,
  other calls after 20, unless `timeoutMs` is set.
- One 500 is not an outage. Prodigi's sandbox has returned a non-JSON 500 for a
  malformed order.
- `onError` receives a code, or `Print queue database error`. It does not always
  mean a dead job. `internal` also reports its first failure while still
  retrying. `vendor_attention` with no dead job is a warning or a changed flag on
  an accepted order: Prodigi has not downloaded the artwork, or a poll saw the
  order go on hold, report issues or turn unreadable.
- Keep the artwork URL working for at least 24 hours after submission, longer
  through holds and retries. Deletion and withdrawal override this: revoke access
  at once and never restore it.
- `stats()` shows `pending`, `active`, `retrying`, `dead`, `redriveConflicts`,
  `stuck` and `oldestPendingSeconds`. Dead jobs are rows named `print_dead` in
  `print_queue.job`. The reason is in `source_output`. A job that dies by queue
  expiry or lost heartbeat does not call `onError`. Reading either needs the live
  database, and no protected inspection exists yet.

## Safe to do

No protected workflow for this exists yet, so keep print submit and redrive
frozen and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

1. **Block first.** Nothing may print for an order with a withdrawal, refund,
   dispute or deletion. If you cannot tell which orders are affected, hold them
   all. Revoke artwork access for a withdrawn or deleting order. Keep each
   request durably, and do not acknowledge it until it is saved. The code cannot
   hold one order yet: the queue has no hold, and the private order store behind
   `canSubmit` is not written. Escalate at once. The only pause the code offers
   is to shut down every worker ([during the outage](#queue-during-the-outage)).
   An order the vendor already holds can still print, so have a person ask the
   vendor to cancel it.
2. Do not submit, retry or redrive anything by hand. Keep each job and its
   idempotency key.

A protected print operation does not exist yet. These are requirements on it:

- Probe with `quote(job)` or `lookup(clientOrderId)`, which place nothing. Select
  production explicitly (`sandbox: false`). The Prodigi adapter talks to the
  sandbox unless `sandbox: false`, `baseUrl` or `PRODIGI_BASE_URL` selects
  production, and a healthy sandbox `quote(job)` proves nothing about production.
- Before anything that can make the vendor print, verify that the order is paid,
  eligible and the current generation, with no withdrawal, refund, dispute or
  deletion hold. The `canSubmit` contract names only payment, deletion and
  generation. The other holds must be added to it.
- Never `submit` a queued order by hand. Redrive the queued job.
- An empty or incomplete `lookup` alone does not prove that the vendor has no
  order. An on-hold order can be invisible to it. Keep the original vendor,
  request body, artwork identity and idempotency key.
- The Prodigi `lookup` reports an unreadable state as `accepted` with
  `attention: "unknown_status"` and never returns `failed`. The Cardly `lookup`
  can return `failed`. Check the real status with the vendor.
- `cancel()` can return `cancelled: false` without throwing. The operator must
  see `cancelled: true` before treating the order as cancelled. It can also throw
  on an HTTP error or an order Prodigi cannot find. Cardly cancellation is
  manual.

US direct gift mail cannot go through Prodigi, whose direct mail is UK only. It
fails as `configuration` or `validation` unless the Cardly fallback is set up,
which needs both `PRINT_FALLBACK_VENDOR=cardly` and a Cardly adapter.

## Queue: during the outage

- **To stop all printing,** every worker process must be shut down (each awaits
  `queue.stop()` as it exits). Calling `stop()` from any other process pauses
  nothing. No protected workflow stops or starts workers, so escalate. While they
  are stopped, cancellations and deletion requests also wait, and the 8-hour and
  21-day clocks keep running. A person must take each urgent cancellation and
  deletion to the vendor meanwhile.
- **Do not wait on an on-hold cancel.** If Prodigi answers 404 for an order
  flagged `on_hold` or `unknown_status`, `print.cancel` stays in `retry` until 21
  days after acceptance with no `onError`, then dies as
  `reconcile_horizon_exceeded`, and the card can print meanwhile. No protected
  inspection lists these jobs (rows in `print_work`), so escalate, and have a
  person ask Prodigi to cancel each such order.
- **A held order keeps the workers down.** Queued and retrying jobs include
  `print.submit`, and `canSubmit` does not yet cover withdrawal, refund or
  dispute holds. While any held, withdrawn or deleting order could still have a
  queued submit, every worker must stay shut down, or that submit can print.
  No protected workflow stops workers, so escalate at once and say so.
- Do not cancel or delete jobs: cancellation and vendor deletion depend on the
  queue's retries. Network errors, 5xx, a 409 `InProgress` reply,
  `uncertain_create` (an unreadable reply to a submit) and unexpected errors
  (`internal`) back off from 2 seconds up to 1 hour, 20 times, which is at least
  about 10 hours. A longer outage starts dead-lettering. A 429 spends no retries
  and raises no `onError`: the job is deferred.
- **Exception:** a 500 with a body that is not JSON gets one retry only if the
  job has not retried before. Otherwise it dead-letters at once as `http_500`. It
  can be an outage or a bad order.
- A 429, or another error with `Retry-After`, pauses the whole vendor for up to 1
  hour (60 seconds for a 429 with no header). The job that got a 429 and the jobs
  held by the pause use no retries. A job that got another error with
  `Retry-After` uses one.

## Queue: redrive

No protected workflow for a redrive exists yet, so leave dead jobs as they are
and escalate. The steps below are requirements on that workflow.

1. Read the code in `source_output`:

| Code | Cause | Before redrive |
| --- | --- | --- |
| `timeout`, `http_5xx` | Vendor down too long, or a non-JSON 500 | Confirm the vendor is back. On a submit the order may exist. For `http_500`, check the order itself too. |
| `uncertain_create` | The reply to a submit stayed unreadable through every retry | The order may exist. Check with the vendor. |
| `invalid_response`, `response_too_large`, other `http_4xx` | Unreadable reply or refused request | On a submit the order may exist. Check with the vendor and fix the cause. |
| `http_401`, `http_403` | API key | The key must be fixed in its protected environment. Every job that called the vendor meanwhile died the same way. |
| `http_409` | Conflict | Look for an existing order first. |
| `validation` | Bad input (for example a US postcode that is not a ZIP), or artwork outside every `host/path-prefix/` entry in `PRINT_ASSET_ALLOWED_HOSTS` (a host-only entry matches nothing) | Fix the input or setting. |
| `artwork_expiring` | Less than 24 hours of artwork access left, or no valid expiry | Extend access behind the same URL, only for an order that passes step 2. |
| `internal` | Unexpected error, such as a database blip or a bug, after all retries | Check the order store and database logs and fix the cause. |
| `configuration`, `missing_dispatcher` | Setup, including a missing API key, a disabled or removed Cardly fallback, or a Cardly test-mode reply | Configure it. After a test-mode reply to a submit, check Cardly first. |
| `vendor_attention`, `unknown_status`, `order_mismatch` | The vendor order needs a person | Resolve it with the vendor. |
| `unresolved_acceptance` | Cleanup or a poll found no order for 8 hours | Check the vendor by hand. |
| `reconcile_horizon_exceeded` | Still open after 21 days. On `print.cancel`: the on-hold or unknown-status order never appeared | Resolve it with the vendor. The final status must then be recorded in the private order store. A redriven poll does not ask the vendor and fails while the stored order is open. A redriven cancel does ask. |

2. Before a `print.submit` redrive, verify that the order is paid, eligible and
   the current generation, with no withdrawal, refund, dispute or deletion hold.
   `print.cancel` and `print.vendor-deletion` are cleanup: held, withdrawn and
   deleting orders still need them.
3. Check with the vendor whether the order already exists.
4. Fix the cause.
5. Redrive one exact task: `queue.redrive({ orderId, generation, vendor, type })`.
   It returns `1` when the job moved and `0` when it did not. A redriven submit
   looks the order up before it posts.
6. Redrive `print.cancel` first, because the card may be about to print. For an
   order needing attention that passes step 2, redrive `print.reconcile`
   **before** `print.submit`. If submit goes first, redriving the dead reconcile
   job returns `0` and moves it from `dead` to `redriveConflicts`, and it can
   never be redriven. A live poll normally covers it. If none exists, a new
   `print.reconcile` must be enqueued.

## Never safe

- Calling the vendor or the queue from an operator machine with a live key or
  database address.
- Submitting or redriving a submit for an order that is not paid or not eligible,
  or that is held, withdrawn or being deleted.
- Restoring or extending artwork access for a withdrawn or deleting order.
- Submitting a queued order by hand, resubmitting with a new idempotency key, or
  submitting without a `lookup` first.
- Treating a timeout or an empty `lookup` as "the vendor got nothing".
- In the queue:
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

- `quote(job)` succeeds again against the live API. Only a protected operation
  may run it.
- Exactly one vendor order per `client_order_id`. Check in the vendor dashboard.
  (`lookup` throws `order_mismatch` if it finds more than one.)
- In `stats()`, `pending`, `retrying` and `dead` fall, `stuck` is 0, and every
  `redriveConflicts` job is accounted for. `oldestPendingSeconds` reads 0 while a
  vendor pause holds jobs, so it proves nothing alone.
- The private order store shows the vendor order ID, the expected status and no
  attention flag or `warning`. A completed job row alone is not proof: a deferred
  job leaves a `completed` row while a new row does the work, submit completes
  quietly for deleted, unpaid, stale or refused orders, and a completed cancel
  can hold a refusal.
- Before printing reopens, every withdrawal, refund, dispute and deletion that
  arrived is in force, with its primary finalization verified, and the required
  ledger checks pass. Every cancellation and vendor deletion is confirmed or
  still tracked as outstanding. No worker restarts while a queued `print.submit`
  could still reach the vendor for an order that is held, withdrawn or being
  deleted.

Code: `src/print/`, `src/queue/`. Integration: `docs/print/README.md`.
