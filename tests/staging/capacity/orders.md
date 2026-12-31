# Timed print orders

Build with `npm ci --ignore-scripts && npm run build`. Point `DATABASE_DIRECT_URL`
at a disposable loopback PostgreSQL 16 database using local trust. Run
`node tests/staging/capacity/orders.mjs report.json`. The program creates
and removes a unique schema. Use `--smoke` after the filename for ten orders
and accelerated vendor admission. Smoke success checks only the harness.

The full schedule sends 375 orders every 2.4 seconds followed by 625 every
480 ms. All are standard blank-envelope orders routed to Prodigi. The
four-worker 700 request/hour default cannot drain this workload within
the 19-minute drain budget. A nonzero exit and backlog are evidence of
that limit. The budget leaves six minutes for setup, shutdown and upload.

The vendor is always a loopback simulator with 120–599 ms response delays.
Separate one-percent groups get a first-attempt 429 with a one-second
Retry-After, a 503, or a dropped reply after creation. Repeated POSTs for
an already-created reference count as duplicates even if deduplicated.
Rejections before acceptance count as attempts. Latencies run from planned
arrival to the first recorded acceptance, with missing orders reported separately.

Every fifth vendor order produces duplicate and reversed notifications.
Distinct synthetic notifications are compared with the PostgreSQL inbox.
The real callback verifier confirms current status once per order, then
the harness withdraws the delayed poll. A verified shipment is terminal.
The order binding is in memory. This measures synthetic ingress and the
real worker pipeline, without certifying deployed webhook durability.

Peak depth includes delayed work. Pool counts use the pinned pg-boss
implementation. Server connections include the observer. Peaks are sampled
at the reported interval. Connection errors, a full server, missed orders,
lost events, duplicate submissions, dead jobs or failure to drain fail the run.
