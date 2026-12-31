# Timed edge scans

Use Node 22 (22.23.0 or later) or 24 (24.17.0 or later).
Set `RAPT_ENVIRONMENT` to `staging` and `EDGE_BASE_URL` to
the public HTTPS staging bucket prefix. Run
`node tests/staging/capacity/edge.mjs report.json v2/head.json`. The last
argument is the head path relative to that prefix, with shards in its sibling
`shards/` directory. Only use a staging target provisioned for this traffic.
The client rejects raptcards.com, all its subdomains, loopback, private and
link-local addresses. It uses a validated address throughout the run.

A full run schedules 100,000 pairs over 890 seconds and allows 900 seconds
through the last body. Ten percent use a fresh connection. A scan here covers
two of the three reads, the manifest head and one shard. It omits the media
read. The head uses no-cache. Its v2 payload selects the immutable shard using
the leading bits of the synthetic edition ID's SHA-256. Twenty hot editions
get 80% of traffic, with a tail of 2,000. A head must be unexpired and at
least as recent as the highest generation seen when its request started.

Request times start at dispatch. Only complete, validated responses contribute
to `latencyMs`. Other failures and timeouts have separate distributions in
`failedMs` and `timedOutMs`. Pair times start at planned arrival and include
failed scans. A 429 or Retry-After stops new requests and counts remaining
scans as skipped. Any error, incomplete coverage, pair p95 of 200 ms or
higher, or exceeding the time limit fails the run. The command exits 1 on
failure. The local `edge-smoke.mjs` uses loopback and always withholds a
capacity pass.

The manual Capacity workflow runs both measurements on main in separate jobs.
Only the edge job reads the staging environment secret `EDGE_BASE_URL`. It is
stored there for log masking. The URL must contain no credentials. Jobs pass
one line of aggregate JSON each to the report job. The resulting `capacity.json`
records limits and gaps including the real print vendor, media read and
signature verification. It always reports `sustained_1500_per_hour: false`.
The workflow requires the companion orders program on main.
