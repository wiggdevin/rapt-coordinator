# Print worker integration

Use Node 22.12+ and a session Postgres connection. The worker uses
`DATABASE_DIRECT_URL`, then `DATABASE_URL`. Keep both out of logs. A transaction
pooler is unsuitable. The role must own the worker schema and be able to
install pg-boss. Use the same schema, limits and adapter configuration on all
replicas. Queue settings such as expiry and retries apply at queue creation.

## Private order service

Import the port types from `src/queue/port.ts` without loading pg-boss. The
barrels are `src/queue/index.ts` and `src/print/index.ts`. The host owns the
package exports, private order store, signal handling and HTTP endpoint.

1. Generate an opaque order ID and positive generation. Use a distinct
   `client_order_id` per generation. Pin the SKU, vendor, artwork and recipient
   in the private service. Use `defaultProdigiSku()` when constructing the
   required SKU. Store the trigger in the same transaction as the order
   change using a durable outbox. Acknowledge it only after enqueue succeeds
   or reports an existing job. Reuse the pinned vendor on every replay.
2. Construct `new PrintRouter(new ProdigiFulfillmentAdapter(), optionalCardly)`.
   Call `router.quote(job)` and `router.route(job)` before payment. Enqueue
   only `{orderId, generation, vendor, type}`. Types are `print.submit`,
   `print.reconcile`, `print.cancel` and `print.vendor-deletion`. Never put
   artwork URLs, credentials, callback URLs or recipient fields in task data.
3. Implement `PrintStore` with durable idempotent writes keyed by order and
   generation. `loadForSubmission` must enforce payment, generation and
   deletion fences and mint any short-lived asset access. `order` must still
   return the pinned external reference during deletion. `recordOrder`
   must reject vendor or reference changes, stale generations and regressions
   from terminal states. `recordCancellation` must persist the result and
   mark confirmed cancellations terminal. Escalate refusals and uncertain
   outcomes for reconciliation. Never silently resubmit with a different key.
4. Run the following in a long-lived worker. On termination stop accepting
   triggers and await `queue.stop()` before exiting.

```ts
const queue = await PostgresPrintQueue.open({ onError: reportSanitizedError });
await queue.work(printHandler(router, store, queue));
```

`enqueue(task)` and `schedule(task, date)` return booleans. False means the
logical job already exists. `cancel(task)` only withdraws pending work.
Enqueue `print.cancel` for an existing vendor order. The submit handler
schedules hourly reconciliation until shipment or another terminal state.
Supply a fourth argument in milliseconds to change the polling interval.
A repeat poll is acknowledged and scheduled in one Postgres transaction.
`MemoryPrintQueue.runDue(handler, now)` runs one test pass without timers.

## Delivery and operations

Every logical operation uses the same SHA-256 of the order, generation and type
for the singleton and vendor key. One-shot jobs retain a deterministic UUID
and reference-only completion row indefinitely. Polls have fresh IDs under
the same exclusive singleton. The physical queue is `print_work` in schema
`print_queue`. The worker uses the [pg-boss queue policies](https://pgboss.io/api/queues)
and [worker API](https://pgboss.io/api/workers). Delivery is at least once.
The vendor key protects the interval between external acceptance and local
commit. Make an injected deletion ticket dispatcher idempotent by vendor
order ID too.

The default worker reserves 1,000 Prodigi requests/hour with four concurrent
jobs and 500 Cardly requests/hour with two. These are shared database limits
for queued work. Cancellation reserves two requests. Reserve separate capacity
for synchronous quotes and callback reads by reducing worker limits. Set
`limits[vendor] = {concurrency, requestsPerHour}` on open. The Cardly budget
is a local assumption. Budget for the time spent waiting for capacity within
the 180-second job timeout. At the default Prodigi quota a 1,500-order hour
builds a backlog even before polls, quotes and retries. Negotiate higher
quota and production capacity before promising that dispatch rate. The
burst test accelerates the quota and measures queue recovery only.

Monitor `stats()` for dead or stuck jobs, retries, active work, pending work
(including scheduled polls) and oldest ready age. Alert on any dead jobs
and sustained growth in age. Workers heartbeat every 15 seconds. A missed
30-second heartbeat or expired job is retried with exponential backoff and
jitter, up to ten retries with a 30-minute backoff cap. A vendor Retry-After
sets a lower bound. Inspect `print_dead` promptly and reconcile the vendor
reference before redriving through pg-boss with the same task and key.
Pending jobs and unresolved dead letters have one year of queue retention.
Do not purge the one-shot deduplication rows. Tests use fresh isolated schemas
and drop only their own schemas.

## Prodigi

[REST v4 documentation](https://www.prodigi.com/print-api/docs/v4/) covers
quotes, order creation, idempotency, actions, stages and CloudEvents.
The supplied scrubbed sandbox evidence confirms Created, AlreadyExists,
Ok, EntityNotFound, Yes availability, Cancelled and a non-JSON error. US
tax warnings can accompany a valid quote. Use the USD item and shipping
figures as estimates. Complete indicates dispatch, without proof of delivery.

Use `PRODIGI_API_KEY` and optional `PRODIGI_BASE_URL` (sandbox v4 by default).
An explicit base URL wins. `PRODIGI_DEFAULT_SKU` defaults to
`GLOBAL-GRE-MOH-7X5-BLA`. This is a blank-envelope product. The direct SKU
is unavailable for US gift mail.

Set `PRINT_CALLBACK_BASE_URL` to the full HTTPS POST endpoint and
`PRINT_CALLBACK_TOKEN_SECRET` to a high-entropy server secret. Without the
endpoint, use polling. Redact the query string from proxy logs, traces and
error reports. Pass the raw body and URL query parameter `token` to
`verifyWebhook(rawBody, callbackToken)`. Prodigi sends no signature header.
The adapter authenticates the client reference, retrieves the order by ID
and verifies both identifiers before deriving the event from vendor data.
Bind both IDs to the stored generation before applying it. Deduplicate by
`event_id` and compare `occurred_at` in the same transaction to ignore stale
writes. Keep polling as a safety net.

## Deletion receipts

`PrintStore.recordDeletion(task, record)` must preserve vendor identity,
order generation, request time, ticket reference when available, expected
days and next action. With no dispatcher, Prodigi's 45-day automatic window
is an estimate. Open a tracked ticket for expedited removal (the decision
document specifies seven business days on request and a 60-day backup
overwrite window). Neither the ticket nor an elapsed deadline proves deletion.
Keep `external_copies.print_vendor` outstanding and the receipt PROVISIONAL.
Collect and verify vendor evidence, persist its reference and confirmation
time, then mark that copy confirmed. FINAL also requires verified internal
prefix removal and all other external copies confirmed or not applicable.
The private receipt owner performs this transition. No automated vendor
asset-deletion endpoint has been verified.

## Cardly qualification

Cardly is disabled unless `PRINT_FALLBACK_VENDOR=cardly` and the host injects
a configured adapter. It only handles US direct gift mail. Reject that mode
when unavailable. Never fail over a timed-out Prodigi order. Existing orders
remain pinned when the flag is turned off.

The [Cardly v2 guide](https://api.card.ly/v2/docs) describes authentication,
idempotency and test mode. The [published OpenAPI specification](https://api.card.ly/openapi/en-AU/2-2-0/json)
describes POST /orders/quote, POST /orders/place and GET /orders/{id}.
All three calls are mock-tested only. No account or live credentials were
used. Inject the key, an immutable pre-uploaded artwork resolver, a private
client-to-vendor ID lookup and a contracted USD price function for card
credits. Confirm artwork compatibility, pricing, timing/status mapping,
idempotent retries, rates and delivery before enabling. The spec has no
order cancellation operation. Handle cancellations and deletion manually.
Cardly callbacks are disabled. Poll by vendor ID.
