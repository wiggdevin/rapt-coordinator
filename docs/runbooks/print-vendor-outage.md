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
  mean a dead job. `internal` and `uncertain_cancel` can also report while still
  retrying. `vendor_attention` with no dead job is a warning or a changed flag on
  an accepted order: Prodigi has not downloaded the artwork, or a poll saw the
  order go on hold, report issues or turn unreadable.
- Keep the artwork URL working for at least 24 hours after submission, longer
  through holds and retries. Deletion and withdrawal override this: revoke access
  at once and never restore it.
- `stats()` shows `pending`, `active`, `retrying`, `dead`, `redriveConflicts`,
  `stuck` and `oldestPendingSeconds`. Dead jobs are rows named `print_dead` in
  `print_queue.job`. The reason is in `source_output`. Check `dead` in `stats()`
  for dead jobs. Reading `stats()` or
  these rows needs the live database, and no protected inspection exists yet.

## Safe to do

No protected workflow for this exists yet, so keep print submit and redrive
frozen and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

1. **Block first.** Nothing may print for an order with a withdrawal, refund,
   dispute or deletion. If you cannot tell which orders are affected, hold them
   all. Revoke artwork access for a withdrawn or deleting order. Keep each
   request durably, and do not acknowledge it until it is saved. Do not try to
   hold one order in the queue. To pause printing, shut down every worker
   ([during the outage](#queue-during-the-outage)). Escalate at once. An order
   the vendor already holds can still print, so have a person ask the vendor to
   cancel it.
2. Do not submit, retry or redrive anything by hand. Keep each job and its
   idempotency key.

A protected print operation does not exist yet. These are requirements on it:

- Probe with `quote(job)` or `lookup(clientOrderId)`, which place nothing. Select
  production explicitly (`sandbox: false`). The Prodigi adapter talks to the
  sandbox unless `sandbox: false`, `baseUrl` or `PRODIGI_BASE_URL` selects
  production, and a healthy sandbox `quote(job)` proves nothing about production.
- Before anything that can make the vendor print, verify that the order is paid,
  eligible and the current generation, with no withdrawal, refund, dispute or
  deletion hold. `canSubmit` must refuse on each of these. Do not take its
  answer alone as proof.
- Never `submit` a queued order by hand. Redrive the queued job.
- Do not take an empty or incomplete `lookup` alone as proof that the vendor has
  no order. Keep the original vendor, request body, artwork identity and
  idempotency key.
- If a `lookup` shows `attention: "unknown_status"`, treat the order's status
  as unknown. Check the real status with the vendor.
- To learn whether an order failed, ask the vendor, not only a Prodigi
  `lookup`.
- The operator must see `cancelled: true` from `cancel()` before treating the
  order as cancelled. Treat `cancelled: false` as not cancelled. `cancel()` can
  also throw on an HTTP error or an order Prodigi cannot find. Cardly
  cancellation is manual.

US direct gift mail cannot go through Prodigi, whose direct mail is UK only. It
fails as `configuration` or `validation` unless the Cardly fallback is set up,
which needs both `PRINT_FALLBACK_VENDOR=cardly` and a Cardly adapter.

## Queue: during the outage

- **To stop all printing,** every worker process must be shut down (each awaits
  `queue.stop()` as it exits). Do not call `stop()` from any other process as a
  pause. No protected workflow stops or starts workers, so escalate. While they
  are stopped, cancellations and deletion requests also wait, and the 8-hour and
  21-day clocks keep running. A person must take each urgent cancellation and
  deletion to the vendor meanwhile.
- **Do not wait on an on-hold cancel.** For an order flagged `on_hold` or
  `unknown_status`, do not take a `print.cancel` job in `retry` as a cancel. No
  protected inspection lists these jobs (rows in `print_work`), so escalate, and
  have a person ask Prodigi to cancel each such order.
- **A held order keeps the workers down.** While any held, withdrawn or deleting
  order could still have a queued or retrying `print.submit`, every worker must
  stay shut down. No protected workflow stops workers, so escalate at once and
  say so.
- Do not cancel or delete jobs: cancellation and vendor deletion depend on the
  queue's retries. Network errors, 5xx, a 409 `InProgress` reply,
  `uncertain_create` (an unreadable reply to a submit or to a search for the
  order), `uncertain_cancel` (an unconfirmed cancel) and unexpected errors
  (`internal`) are retried for at least about 10 hours. A longer outage starts
  dead-lettering. A 429 defers the job without spending a retry. Check `stats()`
  to see that jobs are moving.
- **Exception:** a 500 with a body that is not JSON can dead-letter early as
  `http_500`. It can be an outage or a bad order.
- A 429, or another propagated HTTP error with a usable `Retry-After`, pauses
  the whole vendor for up to 1 hour.

## Queue: redrive

No protected workflow for a redrive exists yet, so leave dead jobs as they are
and escalate. The steps below are requirements on that workflow.

1. Read the code in `source_output`:

| Code | Cause | Before redrive |
| --- | --- | --- |
| `timeout`, `http_5xx` | Vendor down too long, or a non-JSON 500 | Confirm the vendor is back. On a submit the order may exist. For `http_500`, check the order itself too. |
| `uncertain_create`, `uncertain_cancel` | The final attempt reported `uncertain_create` or `uncertain_cancel` after exhausting the retry budget. Earlier attempts may have failed differently. | For `uncertain_create` the order may exist. For `uncertain_cancel` treat the order as not cancelled. Check with the vendor. |
| `invalid_response`, `response_too_large`, other `http_4xx` | Unreadable reply or refused request | On a submit the order may exist. Check with the vendor and fix the cause. |
| `http_401`, `http_403` | API key | The key must be fixed in its protected environment. A rejected key can dead-letter jobs immediately. Check active, retrying and dead jobs. Some polls continue after a 403, and an uncertain cancellation can retry. Verify every cancellation with the vendor. Redrive only confirmed dead jobs after fixing the key, cancellations first. |
| `http_409` | Conflict | Look for an existing order first. |
| `validation` | Bad input (for example a US postcode that is not a ZIP), or artwork outside every `host/path-prefix/` entry in `PRINT_ASSET_ALLOWED_HOSTS` (a host-only entry matches nothing) | Fix the input or setting. |
| `artwork_expiring` | Less than 24 hours of artwork access left, or no valid expiry | Extend access behind the same URL, only for an order that passes step 2. |
| `internal` | Unexpected error, such as a database blip or a bug, after all retries | Check the order store and database logs and fix the cause. |
| `configuration`, `missing_dispatcher` | Setup, including a missing API key, a disabled or removed Cardly fallback, or a Cardly mode mismatch on a quote or lookup | Configure it. After a submit with a Cardly mode mismatch, check for a saved vendor ID and `vendor_attention`, and verify the order with Cardly before redrive. |
| `vendor_attention`, `unknown_status`, `order_mismatch` | The vendor order needs a person | Resolve it with the vendor. |
| `unresolved_acceptance` | Cleanup or a poll found no order for 8 hours | Check the vendor by hand. |
| `reconcile_horizon_exceeded` | Still open after 21 days. On `print.cancel`: the on-hold or unknown-status order never appeared | Resolve it with the vendor. Record the final status in the private order store before you redrive `print.reconcile`. |

2. Before a `print.submit` redrive, verify that the order is paid, eligible and
   the current generation, with no withdrawal, refund, dispute or deletion hold.
   `print.cancel` and `print.vendor-deletion` are cleanup: held, withdrawn and
   deleting orders still need them.
3. Check with the vendor whether the order already exists. If Cardly confirms an
   existing order but its local ID mapping is missing, restore and verify that
   mapping before redriving the submit. Without it, `lookup` returns `null` and
   another placement can follow. A submit that is still retrying can do the same
   with no redrive, so do not count on Cardly to refuse a second order. No
   protected workflow restores the mapping, so keep the job held, escalate at
   once and say whether the submit is still retrying.
4. Fix the cause.
5. Redrive one exact task: `queue.redrive({ orderId, generation, vendor, type })`.
   It returns `1` when the job moved and `0` when it did not. With no saved
   vendor order, a redriven submit looks the order up before it posts. With one,
   it does not post again, and it may not ask the vendor. Do not take its
   completion as proof of the order's state.
6. Redrive `print.cancel` first, because the card may be about to print. For an
   order needing attention that passes step 2, redrive `print.reconcile`
   **before** `print.submit`, never after. If a reconcile redrive returns `0`
   and the job shows in `redriveConflicts`, do not retry it. A live poll
   normally covers it. If none exists, a new `print.reconcile` must be enqueued.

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
  - Raising the order generation to retry a failed or uncertain submit.
  - Deleting or purging rows in `print_queue.job`.
  - Using pg-boss's own redrive on `print_dead` without a task filter. It moves
    up to 1,000 jobs.
  - Calling `enqueue` to restart a dead submit, cancel or vendor deletion. It
    returns `false`.
  - Using `queue.cancel()` to hold an order. It cannot be undone.
  - Switching an order to another vendor after a timeout, or redriving an
    uncertain Cardly submit without checking by hand. The fallback is not an
    outage failover.

## Confirm recovery

- `quote(job)` succeeds again against the live API. Only a protected operation
  may run it.
- Exactly one vendor order per `client_order_id`. Check in the vendor dashboard.
  (`lookup` throws `order_mismatch` if it finds more than one.)
- In `stats()`, `pending`, `retrying` and `dead` fall, `stuck` is 0, and every
  `redriveConflicts` job is accounted for. Do not take `oldestPendingSeconds`
  alone as proof.
- The private order store shows the vendor order ID, the expected status and no
  attention flag or `warning`. A completed job row alone is not proof. Check the
  result of each completed cancel for a refusal.
- Before printing reopens, every withdrawal, refund, dispute and deletion that
  arrived is in force, with its primary finalization verified, and the required
  ledger checks pass. Every cancellation and vendor deletion is confirmed or
  still tracked as outstanding. No worker restarts while any held,
  withdrawn or deleting order still has a queued or retrying `print.submit`.

Code: `src/print/`, `src/queue/`. Integration: `docs/print/README.md`.
