# Timed print orders

Build with `npm ci --ignore-scripts && npm run build`. Point `DATABASE_DIRECT_URL`
at a disposable loopback PostgreSQL 16 database using local trust. Run
`node tests/staging/capacity/orders.mjs report.json`. The program creates
and removes a unique schema. Use `--smoke` after the filename for ten orders
and accelerated vendor admission. Smoke success checks only the harness.

The fixed schedule sends 375 orders spaced 2.4 seconds apart followed by
625 spaced 480 ms apart. Intake measures from planned arrival and separately
times the enqueue call. It checks original durable submission IDs in PostgreSQL.
Physical retries and one-shot submission tombstones are counted separately.

Standard blank-envelope orders route to Prodigi (700 requests/hour, four
workers). Cardly (500/hour, two workers) is idle. The run stops after five
minutes of observation following intake. Minutes 10–25 must show continuous
sampled submission backlog and at least 95% of the Prodigi limit in successful
orders per hour. Worker requests including lookups are reported separately.
The smoke check instead requires a full drain. A pass cannot establish
sustained 1,500/hour. The projections assume one vendor order per request or
the measured rate, respectively. They exclude later reconciliation traffic.

The vendor is always a loopback simulator with 120–599 ms response delays.
Separate one-percent groups get a first-attempt 429 with a one-second
Retry-After, a 503, or a dropped reply after creation. Repeated POSTs for
an already-created reference count as duplicates even if deduplicated.
Rejections before acceptance count as attempts. Vendor acceptance is timed
separately from planned arrival to the first stored vendor binding.

Every fifth vendor order produces duplicate and reversed notifications.
Distinct synthetic notifications are compared with the PostgreSQL inbox.
The real callback verifier confirms current status once per order, then
the harness withdraws the delayed poll. A verified shipment is terminal.
The order binding is in memory. This measures synthetic ingress and the
real worker pipeline, without certifying deployed webhook durability.

Peak depth includes delayed work. Unfinished orders are reported and must
be accounted for in the live submission backlog. Future polls are separate. Pool counts use the pinned pg-boss
implementation. Server connections include the observer. Peaks are sampled
at the reported interval. Connection errors, a full server, missed orders,
lost events, duplicate submissions, dead jobs or insufficient throughput fail the run.
