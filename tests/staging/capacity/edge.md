# Timed edge scans

With Node 22.18+ set `EDGE_BASE_URL` to the public HTTPS staging bucket prefix.
Run `node tests/staging/capacity/edge.mjs report.json v2/head.json`. The last
argument is the head path relative to that prefix, with shards in its sibling
`shards/` directory. Only use a staging target provisioned for this traffic.

A full run schedules 100,000 pairs over 890 seconds and allows 900 seconds
through the last body. Ten percent use a fresh connection. The head uses
no-cache. Its v2 payload selects the immutable shard using the leading bits
of the synthetic edition ID's SHA-256. Twenty hot editions get 80% of traffic,
with a tail of 2,000. The manifest must stay current throughout the run.
This measures the network path from this runner, including full body reads
and shard digest checks. It does not verify player signatures or playback.

Request times start at dispatch. Pair times start at the planned arrival.
Non-200s, Retry-After, malformed or expired heads, corrupt shards, incomplete
pairs, a p95 of 200 ms or higher, or exceeding the time limit fail the run.
Loopback results always have `simulated: true`, `harnessOnly: true` and
`passed: false`. The local `edge-smoke.mjs` checks success and refusal cases.

The manual Capacity workflow runs both parts in separate jobs. Only the
edge job reads the staging variable `EDGE_BASE_URL`. Jobs pass one line of
aggregate JSON each to the report job. The resulting `capacity.json`
includes failed limits and records what the measurements cannot establish.
The workflow requires the companion orders program on main.
