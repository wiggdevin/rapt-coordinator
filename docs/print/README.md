# Print worker integration

Use Node 22.12+ and a direct Postgres session. Production requires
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

All methods return promises. Reads honor the supplied abort signal. Writes
must be idempotent and preserve the vendor reference even after a worker
loses its lease. Use the pinned vendor and generation for every operation.

| PrintStore method | Required result and behavior |
| --- | --- |
| clientOrderId(task, signal) | Return the generation's immutable client reference even during deletion. |
| loadForSubmission(task, signal) | Return a PrintJob with short-lived access to the pinned bytes, or null for deleted, unpaid or stale orders. Verify the SHA-256 at the asset source. |
| canSubmit(task, signal) | Return a fresh boolean payment and deletion fence. The adapter checks again after waiting for capacity and immediately before POST. |
| order(task, signal) | Return StoredOrder or null. Read the historical binding without loading media. |
| recordOrder(task, order) | Atomically persist vendor acceptance including ID, attention and shipments. Return StoredOrder. Always journal stale or deleting generations and return cleanup. Reject identity changes and state regressions without losing the original binding. |
| recordCancellation(task, result) | Persist confirmation or refusal. Mark confirmed cancellations terminal and escalate refusals. |
| recordDeletion(task, record) | Persist the vendor, vendor order ID, recordedAt, ticketId, expectedCompletionDays, proofReference, status and nextAction when applicable. Escalate manual requests. |

`StoredOrder` contains `order: PrintOrderResult`, immutable `acceptedAt: Date`
and `disposition: "active" | "cleanup"`. Preserve the first acceptance time
on every update. Returning cleanup schedules both cancellation and deletion.
A restart after the write reads the same disposition and repairs the fan-out.
The private deletion transaction must also write cleanup triggers for every
possibly submitted generation. An external vendor can start printing before
cancellation arrives. Never promise a recall without confirmation.

### Producer and worker API

`PrintTask` contains `orderId`, `generation`, `vendor` (prodigi or cardly)
and `type`. Highest priority first, the types are `print.cancel`,
`print.vendor-deletion`, `print.submit`, `print.reconcile`.
`QueuePort.enqueue(task)` and `schedule(task, date)` return false on a duplicate.
`cancel(task)` returns true only for a never-started job. A false result is
not proof the vendor received nothing. Enqueue cleanup for uncertain orders.
`stats()` reports disjoint pending (created), retrying (including deferred),
active and dead counts, stuck active work and oldest ready age in seconds.
`MemoryPrintQueue.runDue(handler, now)` runs one deterministic test pass.

The handler receives the task, stable key, abort signal and attempt context.
The latter supplies a replay flag and an HTTP admission hook. When no order
is stored, retries and dead-letter redrives look up the client reference
before any submit. Cleanup does the same. A not-yet-visible acceptance
defers cleanup with increasing waits for up to eight hours, then escalates
as `unresolved_acceptance`. Reconciliation stops on terminal results or
after 21 days with `reconcile_horizon_exceeded`.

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

Timeouts, network failures, HTTP 429 and 5xx back off with jitter from
two seconds up to one hour. Twenty retries give a minimum nominal
36,494 seconds of delay. Non-JSON 500 gets only one retry. Other HTTP
failures (including 409), invalid responses, unqualified routes and
missing configuration go straight to dead letters. A terminal refusal
from the private store completes quietly. Map transient store timeouts
to `PrintHttpError(0)`. Never include raw diagnostics in error codes.
Alert on `onError`, any dead or stuck jobs and sustained oldest-ready age.
Inspect `print_dead.source_output` on the job table, reconcile the vendor
state, then call `queue.redrive(task)` for one exact task after remediation.
Pending and unresolved dead jobs have one year of retention. Do not purge
one-shot deduplication records. The queue uses pg-boss 12.43.0 job columns
for scoped cancellation, stats and deferral. Retest those before upgrading.

### Request budget

The decision document budgets 1,000 Prodigi requests/hour. The shared
worker defaults to 700/hour and four concurrent jobs. Cardly uses a
provisional 500/hour and two. Configure `limits[vendor]` with concurrency
and requestsPerHour. Four calls at full concurrency must fit in half a
lease. A shared Retry-After blocks subsequent calls for at most one hour.
A cooldown defers jobs in Postgres. No slot is requested for local-only
work. Budget quotes and callback reads separately. Allow headroom for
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
beforeRequest and beforeSubmit. Forward the worker context unmodified.
An in-flight POST may finish after lease loss. Preserve the response.
Order results and verified events may carry attention and shipments.
Persist every non-cancelled shipment. Only HTTPS tracking links are copied
to the legacy event field. The shipment list accepts HTTP and HTTPS.

### Prodigi

The [Prodigi v4 reference](https://www.prodigi.com/print-api/docs/v4/)
documents indefinite account-scoped idempotency, a 90-second create
timeout, edit-window holds, split shipments and action outcomes. Use the
same key after uncertainty. Check existing orders before redriving a 409.
Disable the edit window. OnHold can return only an ID and be invisible
to lookup until released. The worker journals the ID and alerts.
A Complete order needs live shipped shipments. Detail errors require
attention. Cancellation requires a matching GET showing Cancelled.

Use `PRODIGI_API_KEY`. `PRODIGI_BASE_URL` must be the official sandbox
(default) or production v4.0 HTTPS endpoint and agree with any explicit
sandbox setting. Set `PRINT_ASSET_ALLOWED_HOSTS` to comma-separated exact
HTTPS asset hosts. Empty configuration refuses submission. The default
`PRODIGI_DEFAULT_SKU` is GLOBAL-GRE-MOH-7X5-BLA for blank envelopes.
Only GB with GLOBAL-GRE-MOH-7X5-DIR qualifies for Prodigi direct mail.
Only the US sales-tax warning is tolerated on quotes. Non-zero tax or
inconsistent totals require a pricing decision.

Configure `PRINT_CALLBACK_BASE_URL` with the full HTTPS POST endpoint and
`PRINT_CALLBACK_TOKEN_SECRET` with a high-entropy secret. Omit the endpoint
for polling only. Supply `PRINT_CALLBACK_TOKEN_SECRET_PREVIOUS` during
rotation until the prior orders finish. Redact the query in logs, traces
and errors. Pass raw body and query parameter `token` to verifyWebhook.
The HMAC binds vendor, client reference and generation. Resolve
`callbackBinding(ref)` locally to a Prodigi-only {generation, vendorOrderId}
or null. Reject mismatches before any vendor read. Inject
`claimCallback(id)` using the database gate above (one read per order
per 30 seconds across replicas). Missing bindings or gates fail closed.
Return a retryable response for early or throttled callbacks. Deduplicate
event_id and compare occurred_at atomically before updating state.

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
order status is a free string. Qualify the explicit mapping, WARN handling,
rates, delivery and artwork before use. Missing local ID mappings cannot
prove absence at Cardly. Preserve identical bodies and idempotency keys
and reconcile uncertain orders manually before late redrive. Cancellation
and deletion are manual. Cardly callbacks are disabled.
