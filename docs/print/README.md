# Print worker integration

Use Node 22 (22.23.0 or later) or 24 (24.17.0 or later) and a direct Postgres
session. Production requires
`DATABASE_DIRECT_URL`. Elsewhere it takes precedence over `DATABASE_URL`.
Known transaction pooler hints are rejected. Never log either value. Use a
dedicated schema and identical limits on all replicas. The role needs schema
creation and pg-boss DDL rights.

## Private order service

Use `src/queue/port.ts` for the lightweight producer API. The implementation
barrels are `src/queue/index.ts` and `src/print/index.ts`. The host owns
package exports, HTTP endpoints, the private store and process signals.

1. Assign an opaque order ID, positive generation and unique immutable
   `client_order_id` per generation. Pin the artwork digest, SKU, recipient
   and vendor. Use `defaultProdigiSku()` to populate the required SKU. Call
   `router.route(job)` and `router.quote(job)` before payment.
   Cache quotes by (SKU, country, copies) within each vendor account. At
   1,500 orders/hour, uncached quotes alone exceed Prodigi's hourly quota.
2. Persist a trigger in the same transaction as the order change using a
   durable outbox. Acknowledge only after enqueue succeeds or reports an
   existing job. Never put customer fields, credentials, media or callback
   URLs in queue payloads. Keep the old generation's opaque identifiers
   available until cleanup finishes.
3. Run the worker in a long-lived process. On termination stop accepting new
   requests and await `queue.stop()`. Redeliver unresolved outbox records.

```ts
const queue = await PostgresPrintQueue.open({ onError: reportSanitizedError });
const primary = new ProdigiFulfillmentAdapter({
  callbackBinding: readLocalProdigiBinding,
  claimCallback: id => queue.claimCallback(id),
  deletionDispatcher,
});
const router = new PrintRouter(primary, optionalCardly);
await queue.work(printHandler(router, store, queue));
```

### Store contract

All methods return promises. Every read method uses the primary with strong
consistency, including reference lookups and reads after lease loss. Honor
the supplied abort signal. Writes
must be idempotent and preserve the vendor reference even after a worker
loses its lease. Use the pinned vendor and generation for every operation.
Let transient errors propagate without wrapping them. Reserve `PrintFailure`
for permanent errors. Never reuse an (order ID, generation) pair within a
Prodigi account because its idempotency keys have no expiry.

| PrintStore method | Required result and behavior |
| --- | --- |
| clientOrderId(task, signal) | Return the generation's immutable client reference even during deletion. |
| loadForSubmission(task, signal) | Return `PrintSubmission` containing `{ job: PrintJob, artworkExpiresAt: Date }`, or null for deleted, unpaid or stale orders. Verify the SHA-256 at the asset source. Keep the exact same artwork URL per generation across retries. |
| canSubmit(task, signal) | Check payment, deletion and that task.generation is still current, ordered against edits and the deletion transaction. The adapter checks again after waiting for capacity and immediately before POST. |
| order(task, signal) | Return StoredOrder or null. Return the current disposition with the historical binding without loading media. |
| recordOrder(task, order) | Lock the parent order row with SELECT FOR UPDATE before computing disposition, using the same lock as deletion. Atomically persist vendor acceptance including ID, warning, attention and shipments. Resolve only after durable commit. Return StoredOrder. Always journal stale or deleting generations and return cleanup. Throw `PrintFailure("order_mismatch")` on identity mismatch. Apply same-status metadata updates, including clearing attention and adding split shipments. Treat a state regression as a no-op and return the current record without throwing. |
| recordCancellation(task, result) | Persist confirmation or refusal. Mark confirmed cancellations terminal and escalate refusals. |
| recordDeletion(task, record) | Persist the vendor, vendor order ID, recordedAt, ticketId, expectedCompletionDays, proofReference, status and nextAction when applicable. Escalate manual requests. |

The [Prodigi download guidance](https://www.prodigi.com/print-api/docs/v4/)
lists ten attempts without giving their intervals. Require at least **24 hours**
of artwork access after submission as an operating assumption. The worker
checks the supplied expiry at load and again immediately before POST.
A shorter lifetime or invalid expiry raises `artwork_expiring` and alerts.
Provision enough time for queueing and retries. Renew access behind the
stable URL without changing the signed request body. Extend access
through any hold or remaining retries and until download succeeds or the
vendor reports a final failure. Deletion still revokes access immediately.

`StoredOrder` contains `order: PrintOrderResult`, immutable `acceptedAt: Date`
and `disposition: "active" | "cleanup"`. Preserve the first acceptance time
on every update. Returning cleanup schedules both cancellation and deletion.
A restart after the write reads the same disposition and repairs the fan-out.
While holding the order-row lock, the private deletion transaction must
write cleanup triggers for every generation for which a submit was ever
enqueued, including generations with no saved vendor ID. Retain opaque
order, generation, client and vendor ID bindings until both cancellation
and vendor deletion are final. A deletion ticket alone is provisional.

Serialize poll and callback writes under that same lock. Persist a separate
callback watermark per binding and deduplicate event IDs. Reject callbacks
older than the watermark. Apply the same forward-only transitions and
same-status metadata rules to both paths. A poll has no vendor timestamp,
so never advance the callback watermark from the local poll time.
`printHandler` reads the binding, fetches the vendor order once and calls
`recordOrder(task, order)`. It passes no expected revision and cannot detect
a callback that committed during that GET. Row locking alone cannot order
the two observations. Preserve the current record on conflicting evidence
and arrange a fresh reconciliation in the private store integration. Preserve
terminal states and escalate conflicting terminal evidence.

After HTTP 400, 403, 404 or an unreadable poll reply, the handler skips
`recordOrder` when attention is already `on_hold` or `unknown_status`.
Otherwise `recordOrder` receives the previously read record with its
existing attention flag or `unknown_status` if none was set. Update only
the attention flag in that case. The window begins at `order()` and
includes rate waits. To reconcile sooner while a poll is pending, call
`cancel` and then `enqueue`. An active or retrying poll cannot be withdrawn.

An external vendor can start printing before
cancellation arrives. Never promise a recall without confirmation.

### Producer and worker API

`PrintTask` contains `orderId`, `generation`, `vendor` (prodigi or cardly)
and `type`. Highest priority first, the types are `print.cancel`,
`print.vendor-deletion`, `print.submit`, `print.reconcile`.
`QueuePort.enqueue(task)` and `schedule(task, date)` return false on a duplicate.
`cancel(task)` returns true only for a pending job without a prior
attempt or redrive. Once the worker admits a vendor request, a cooldown keeps the job in retry state, including
between a cancellation POST and its confirming GET. A false result leaves
vendor acceptance uncertain. Enqueue cleanup for uncertain orders.
`stats()` reports disjoint pending, retrying, active and redrivable dead
counts, stuck active work and oldest ready age in seconds. Inspect
`redriveConflicts` separately for failed redrives blocked by another job.
`MemoryPrintQueue.runDue(handler, now)` runs one deterministic test pass.

The handler receives the task, stable key, abort signal and attempt context.
The latter supplies `replay`, optional `redriven` and `reportWarning()`,
and HTTP admission hook `beforeRequest()`. When no order
is stored, retries and dead-letter redrives look up the client reference
before any submit. Cleanup does the same. A not-yet-visible acceptance
defers cleanup with increasing waits for up to eight hours, then escalates
as `unresolved_acceptance`. For `on_hold` and `unknown_status`, both polls
and cancellation treat a 404 as temporarily invisible until 21 days from
original acceptance. If a cancellation POST has an uncertain outcome and
its confirming GET returns an unrecognised 404 for either flag, the worker
alerts once with `uncertain_cancel`. It defers that job for at most five
minutes at a time without spending the normal retry budget. The original
21-day deadline still applies, and shared vendor cooldowns still govern
when the next request can run.

A submit redrive that still cannot see a held order retains the ID and
attention, keeps the poll scheduled and alerts again. Unreadable polls
and HTTP 400, 403 or 404 follow the [store rules](#private-order-service)
above. When the flag is already `on_hold` or `unknown_status`, the worker
skips the write. Pending orders keep their next poll. Reconciliation stops
on terminal results or after 21 days with `reconcile_horizon_exceeded`.

## Delivery and operations

The singleton and vendor key are a SHA-256 digest of order, generation and
type. Deterministic one-shot IDs and permanent reference-only completion
rows guard against replay. Polls get fresh IDs under the same exclusive
singleton. Completing one poll and scheduling its successor share a
transaction. The physical queues are `print_work` and `print_dead` in
`print_queue`. See [pg-boss queues](https://pgboss.io/api/queues) and
[workers](https://pgboss.io/api/workers). Delivery is at least once.
Vendor idempotency covers acceptance before the durable local write.

`PostgresPrintQueue.open` accepts schema, max (pool size, default 10),
schedule and reindex (both off), monitorIntervalSeconds and
superviseIntervalSeconds (pg-boss defaults), stopTimeoutMs (30,000),
expireSeconds (300), retryLimit (20), limits and onError. Use short
monitor intervals only in isolated tests. Expiry and retries are queue
creation settings. Migrate existing queues before starting a new policy.
The worker heartbeats every 15 seconds. The 30-second heartbeat timeout
and job expiry are evaluated on supervisor passes.

A 429 defers the recipient and other queued work for the same vendor for
Retry-After. Positive delays range from one second to one hour.
Fractional seconds round up. Zero, negative, missing or malformed values
and past HTTP dates use 60 seconds. A 429 consumes no retry budget.
A create with an unreadable success body retries as `uncertain_create`.
Both paths look up prior acceptance before another POST with the same key.
An unreadable reference lookup also retries as `uncertain_create` without
placing another order.
Timeouts, network failures, 409 InProgress and 5xx back off with jitter from
two seconds up to one hour. Twenty retries give a minimum nominal
36,494 seconds of delay. A non-JSON 500 normally gets one retry.
An uncertain cancellation takes precedence over this limit when the
confirmation read also fails without a usable Retry-After. A confirming
4xx other than 429 retains cancellation retries even when it sets a vendor
hold. Held orders follow the 21-day visibility rule above. Outside these
and the poll exceptions, permanent HTTP failures, invalid responses,
unqualified routes and missing configuration go straight to dead letters. A terminal refusal
from the private store completes quietly. Unexpected errors retry as
`internal`. They alert on the first occurrence and on exhaustion. Stopping
a worker or losing a lease causes recovery without a false alert. Worker
settlement preserves the alert marker across retries. A pg-boss hard timeout
can replace the job output before the worker settles it, so a later internal
error can alert again. Never include raw diagnostics in error codes.
Alert on `onError`, any dead or stuck jobs and sustained oldest-ready age.
Inspect `print_dead.source_output` on the job table, reconcile the vendor
state, then call `queue.redrive(task)` for one exact task after remediation.
A redriven submit with attention refreshes and saves vendor state first.
Pending and unresolved dead jobs have one year of retention. Do not purge
one-shot deduplication records. The queue uses pg-boss 12.43.0 job columns
for scoped cancellation, stats and deferral. Retest those before upgrading.

### Request budget

The decision document budgets 1,000 Prodigi requests/hour. The shared
worker defaults to 700/hour and four concurrent jobs. Cardly uses a
provisional 500/hour and two. Configure `limits[vendor]` with concurrency
and requestsPerHour. Four calls at full concurrency must fit in half a
lease. The shared Retry-After hold begins when the vendor cooldown commits
and lasts until the recorded deadline, at most one hour. Requests already
started cannot be recalled. The PostgreSQL worker holds a shared vendor
row lock for the final check and start of fetch, releasing it before waiting
for the response.
A cooldown delays queued vendor jobs before loading media. A racing claim,
a long clock displacement or a pending acceptance is deferred atomically
under the same singleton key with a fresh physical ID. The new row preserves
the deadline and retry count. The first row retains the deduplication key.
A first submission deferred before any request remains cancellable.
No slot is requested for local-only
work. Quotes and callback reads ignore the worker hold and need a separate
request budget. Allow headroom for
cancellation (actions, possible POST, confirmation and sometimes lookup).

At 1,000 orders/day and 48-hour dispatch, poll at ages 1, 5, 17, 29, 41
and 53 hours (intervals 1, 4, then 12 hours). Six polls plus one submit
per order gives 7,000 worker calls/day, about 292/hour. One quote and two
callback reads per order add 125/hour, about 417/hour combined. This
assumes evenly distributed demand and prompt status updates. It leaves
about 408 worker calls/hour for retries and cleanup and 175/hour in the
non-worker budget. Enforce that separate budget at HTTP ingress. Large
numbers of stalled orders or a 1,500-order hour create a backlog.
Negotiate higher quota and capacity before promising same-hour dispatch.
The accelerated local burst measures crash recovery, not production speed.

## Adapters

`PrintFulfillmentAdapter` exposes vendor, quote(job), submit(job, key,
context), lookup(clientOrderId, context), optional lookupByVendorId(id,
clientOrderId, context), cancel(id, context), verifyWebhook(body, token)
and requestDeletion(id). `PrintRequest` supplies generation, signal,
beforeRequest, beforeSubmit and optional dispatch. Forward the worker context
unmodified. After the submission check, dispatch starts fetch synchronously
under the vendor cooldown lock.
An in-flight POST may finish after lease loss. Preserve the response.
Order results and verified events may carry attention and shipments.
Persist every non-cancelled shipment. Only HTTPS tracking links are copied
to the legacy event field. The shipment list accepts HTTP and HTTPS.

### Prodigi

The [Prodigi v4 reference](https://www.prodigi.com/print-api/docs/v4/)
documents indefinite account-scoped idempotency, a 90-second create
timeout, edit-window holds, split shipments and action outcomes. Use the
same key after uncertainty. A 409 with outcome InProgress retries with
that key. Investigate any other conflict before redriving.
Disable the edit window. OnHold can return only an ID and be invisible
to lookup until released. The worker journals the ID and alerts.
A create reply or matching reference lookup with unreadable state preserves
the vendor ID and flags attention. A retryable download warning sets
`warning: "asset_download"`, alerts via `onError` and continues polling.
A Complete order needs live shipped shipments. Detail errors require
attention. Cancellation requires a matching GET showing Cancelled.
Unreadable actions or confirmation replies retry as `uncertain_cancel`.
After a cancellation POST times out, returns 5xx or has an unreadable
reply, the worker still checks the order. If that GET also fails, the
worker retries as `uncertain_cancel` unless a more specific rule applies.
A 4xx with Retry-After keeps both the vendor hold and the retry budget.
A 429 still defers the job without consuming a retry. A 5xx with a usable
Retry-After retains its HTTP retry and cooldown rules. See the held-order
exception above for 404s. An order ID mismatch remains `order_mismatch`.
Each attempt rechecks availability before any new POST. Only record an
outcome after confirmation.

Use `PRODIGI_API_KEY`. `PRODIGI_BASE_URL` must be the official sandbox
(default) or production v4.0 HTTPS endpoint and agree with any explicit
sandbox setting. Set `PRINT_ASSET_ALLOWED_HOSTS` to comma-separated
`host/path-prefix/` entries, such as `example.invalid/print/`. Each entry must
cover print files only. Use the exact HTTPS host including any non-default
port and a non-root, case-sensitive directory prefix. Host-only entries,
private paths outside the prefix, invalid UTF-8, dot segments with path
parameters and empty configuration refuse submission. The decoded path
after the prefix must contain more than slashes and whitespace. The default
`PRODIGI_DEFAULT_SKU` is GLOBAL-GRE-MOH-7X5-BLA for blank envelopes.
Only GB with GLOBAL-GRE-MOH-7X5-DIR qualifies for Prodigi direct mail.
Only the US sales-tax warning is tolerated on quotes. Non-zero tax, branding or
inconsistent totals require a pricing decision.

The private store enforces US-only launch shipping. The adapter also accepts
GB addresses. In recipient text, emoji sequences that use joiners or
variation selectors are refused. Flag pairs, skin-tone sequences and keycaps
without variation selectors can pass. Before international shipping, review
support for scripts that need joiners, including those used for Persian,
Kurdish, Urdu, Marathi, Sinhala, Malayalam and Bengali.

Configure `PRINT_CALLBACK_BASE_URL` with the full HTTPS POST endpoint and
`PRINT_CALLBACK_TOKEN_SECRET` with a high-entropy secret. Omit the endpoint
for polling only. Supply `PRINT_CALLBACK_TOKEN_SECRET_PREVIOUS` during
rotation until the prior orders finish. Redact the query in logs, traces
and errors. Limit the request body to **64 KiB (65,536 bytes)** before
buffering at ingress. The adapter checks the UTF-8 byte size before parsing.
Pass raw body and query parameter `token` to verifyWebhook.
The HMAC binds vendor, client reference and generation. Resolve
`callbackBinding(ref)` locally to a Prodigi-only {generation, vendorOrderId}
or null. Before submission, make the generation available with
`vendorOrderId: null` so a valid early callback can authenticate and retry.
Return null for unknown references, which always fail as `invalid_callback`.
Reject binding mismatches before any vendor read. Inject
`claimCallback(id)` using the database gate above (one read per order
per 30 seconds across replicas). Missing bindings or gates fail closed.
Return a retryable response for `callback_pending` (binding not saved yet)
and `callback_throttled`. An invalid token is `invalid_callback`. Deduplicate
event_id and compare occurred_at atomically before updating state.

### Prodigi for the private service

`ProdigiPrinter` (`src/print/port.ts`) is the printer behind the private service's `PrintVendorPort`. That service keeps the
orders, decides when to send, stop and ask, and repeats what failed. So this class has no queue, no store and no callback, and
the pipeline above does not run for its orders. It is not connected to a process yet.

| Setting | Meaning |
|---|---|
| `products` | Our product codes with the printer's. An order with a code that is missing here is never sent |
| `Rejected` | `PrintRejectedError` of the running copy of the private service. Another copy of that class is not recognized |
| `PRODIGI_API_KEY`, `PRODIGI_BASE_URL`, `PRINT_ASSET_ALLOWED_HOSTS` | As above |
| `onFailure` | Gets the call and a code of each failure, for the log. Neither quotes the order or the printer |

- One order has one item for each card, 100 at most, because each card has its own file.
- Only an address that no card can be sent to is a rejection. Everything else that fails means "not known", an HTTP 400 as well:
  the printer does not say whether the address was the reason.
- An order is taken only with a good outcome, our reference and an id of up to 120 letters, digits, `_` and `-` that begins
  with a letter or digit. Only an order
  on hold may lack the reference.
- `null` and "the only one" need a list with `hasMore: false`. The sandbox sends that field with every list, an empty one as
  well (read on 2026-12-31).
- Before it asks to cancel, it checks that the order is ours. `cancelled` needs a list of parcels in which none
  left, and a shipping step that is not complete.
- `refused` needs the printer's own "no longer available" and an order that is still going on.
- An order is `shipped` once the printer calls it complete, no step failed or is unknown, and every parcel left and has an id of its own. Otherwise it stays in production
  and needs attention.
- `attention` is `asset_download`, `vendor_issues` or `unknown_status`. What exactly is wrong is in the printer's dashboard.
- After a 429, every call fails at once until the time that the printer asked for is over, or for a minute. The
  object keeps this to itself, so make one in a process. A restart forgets it.
- The printer knows an idempotency key within one account only. So `version` holds a hash of the API key, and a new key counts
  as another account: an order handed over under the old key is looked up, and not sent again. Before you change to **another
  account**, wait until no job is handed over or being withdrawn. The new account does not know them, and its empty answer would
  end a withdrawal.
- Keep the order edit window off in the printer's dashboard. An order that it pauses cannot be read, by its id at least.
- Raise `REQUEST_VERSION` with every change to the request. An order that was handed over under another version is looked up,
  and not sent again.

### Deletion

The [v4 reference](https://www.prodigi.com/print-api/docs/v4/) specifies
automatic removal of image copies after 30 days. This is unverified live
and does not prove removal from backups. An idempotent deletionDispatcher
must open or recover a tracked ticket by vendor order ID. Missing dispatch
dead-letters with missing_dispatcher. Record the ticket's timeline and
keep the print copy outstanding and the receipt PROVISIONAL. Verify vendor
evidence and persist its reference and confirmation time. FINAL requires
internal prefix verification and every other external copy confirmed or
not applicable. The private receipt owner performs that transition.

### Cardly qualification

Disabled unless `PRINT_FALLBACK_VENDOR=cardly` and a configured adapter
are both supplied. Only US direct mail is eligible. Do not change the
pinned vendor after a timeout. The [v2 guide](https://api.card.ly/v2/docs)
and [OpenAPI specification](https://api.card.ly/openapi/en-AU/2-2-0/json)
cover POST /orders/quote, POST /orders/place and GET /orders/{id}.
All three are unverified live. Inject the key, immutable pre-uploaded
artworkId resolver, private vendorOrderId resolver and contracted USD
pricing function. The resolvers accept an abort signal. The published
order status is a free string. Unreadable placement metadata preserves the order ID
and raises attention. Held timings flag `on_hold`. Reply mode must match
the configured `testMode` (default false, absent response flag means live).
Never configure test mode with `NODE_ENV=production`. Qualify the explicit mapping, WARN handling,
rates, delivery and artwork before use. Missing local ID mappings cannot
prove absence at Cardly. Preserve identical bodies and idempotency keys
and reconcile uncertain orders manually before late redrive. Cancellation
and deletion are manual. Cardly callbacks are disabled. Placement reads the
order ID before checking test mode. A mode mismatch retains that ID with
`vendor_issues` for operator review. Quotes and lookups still reject mismatches.
