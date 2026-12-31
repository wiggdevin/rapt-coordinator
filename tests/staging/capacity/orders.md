# Timed print orders

Build with `npm ci --ignore-scripts && npm run build`. Point `DATABASE_DIRECT_URL`
at a disposable loopback PostgreSQL 16 database using local trust. Run
`node tests/staging/capacity/orders.mjs report.json`. The program creates
a unique schema and removes it on normal completion. Use `--smoke` after the
filename for ten orders and accelerated vendor admission. Smoke success
checks only the harness.
Its exit code follows `metLimits`, with `passed: false` and null rates and projections.

The fixed schedule sends 375 orders spaced 2.4 seconds apart followed by
625 spaced 480 ms apart. Intake measures from planned arrival and separately
times the enqueue call. It checks original durable submission IDs in PostgreSQL.
Planned arrival to durable intake must take at most 1,000 ms at p99.
The original row serves as the one-shot tombstone. Physical retries do not
count as additional original submissions.

Standard blank-envelope orders route to Prodigi (700 requests/hour, four
workers). Cardly (500/hour, two workers) is idle. The run stops after five
minutes of observation following intake. Minutes 10–25 must show continuous
sampled submission backlog and at least 92% of the 700/hour limit in successful
orders per hour. The 8% allowance covers planned faults and recovery lookups.
The configured ceiling must equal 700. Worker requests including lookups may
exceed that rate by at most 1% over the measurement window.
`vendorRequestsPerHour` also counts confirmation reads (`GET /orders/{id}`),
which are outside the queue's budget today. The full simulator counts all
vendor requests over a sliding hour, returns 429 with Retry-After above 700,
and fails the run on any breach. The 25-minute run is shorter than that
one-hour window. Zero breaches covers only the time observed. Confirmation
reads can push the combined rate above 700/hour before the first refusal.

The report projects two times to clear 1,500 orders at the observed request mix.
`secondsFor1500CountingAllRequests` scales the observed order rate down when
total vendor traffic exceeds 700/hour. At 680 orders and 1,380 requests per
hour, the projected rate is about 345 orders/hour. `secondsAfterPeakHour`
uses this estimate. `secondsFor1500IfConfirmationReadsAreFree` uses the
observed rate unchanged and assumes confirmation reads consume no quota.
Both projections exclude later reconciliation traffic. A pass cannot establish
sustained 1,500/hour. The smoke check requires a full drain.

The vendor is always a loopback simulator with 120–599 ms response delays.
Separate one-percent groups get a first-attempt 429 with a one-second
Retry-After, a 503, or a dropped reply after creation. Repeated POSTs for
an already-created reference count as duplicates even if deduplicated.
Rejections before acceptance count as attempts. Vendor acceptance is timed
separately from planned arrival to the first stored vendor binding.
`vendorAcceptanceMs` is right-censored. Its `observed` count and percentiles
cover only orders with a binding recorded before the cutoff.

Every fifth vendor order produces duplicate and reversed notifications.
The inbox comparison counts missing distinct notifications as `syntheticEventsLost`.
The real callback verifier confirms current status once per order, then
the harness withdraws the delayed poll. A verified shipment is terminal.
The order binding is in memory. This measures synthetic ingress and the
real worker pipeline, without certifying deployed webhook durability.

Peak depth includes delayed work. Unfinished orders are reported and must
be accounted for in the live submission backlog. Submissions due more than
an hour ahead count as unaccounted. Final counts follow worker shutdown.

The command has an overall deadline of 28 minutes (45 seconds in smoke).
It covers setup, intake, observation, final accounting and cleanup. The full
profile allows 25 minutes for intake and observation, 45 seconds for worker
shutdown and two seconds for callbacks. That leaves 133 seconds for setup,
final queries and cleanup. The orders job has a 45-minute limit.

An overall timeout sets `runTimedOut: true` and records `runTimeoutMs`. If
worker shutdown alone exceeds 45 seconds (five in smoke), the report instead
sets `workerStopTimedOut: true` and records `workerStopTimeoutMs`. Both paths
flush a failed report and a diagnostic on stderr and exit 1 without waiting
for cleanup. A worker timeout leaves the test schema in the disposable
database. An overall timeout or cleanup failure can also leave it behind.

Future polls are separate. Pool counts use the pinned pg-boss
implementation. Server connections include the observer. Peaks are sampled
at the reported interval. Connection errors, a full server, missed orders,
lost events, duplicate submissions, dead jobs or insufficient throughput fail the run.
