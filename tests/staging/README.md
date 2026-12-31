# Provider drills

Run `node_modules/.bin/vitest run tests/staging` locally. The test starts a
loopback fake S3 server, compiles the runner, and uses the same fake from
both processes. It supplies synthetic settings only. No live credentials
or persistent signing keys are needed.

For drills 03 and 05, set `RAPT_TEST_PG_PORT` to the port of a disposable
Postgres service on loopback with a `drills` database and the `postgres`
role with database creation rights. The staging job already supplies these settings and requires the
service. The runner ignores database URLs. In drill 03, the order is fixed inside
`finalizeRestriction`. A stale publication finishes after the withdrawal is
witnessed and before the primary finalizes it.
The Postgres statements run sequentially in one session against a temporary table.
Drill 05 creates a separate randomly named database, drops it, verifies
its absence and rebuilds it under a new database OID. It checks playable
bundle resolution from a new session, then removes the database. This
covers the drill schema and signed ledger. Media delivery, production
roles and the staging database remain outside this check.

## Drill 08 bridge

Spread `workerDrills(callDeletion)` from `worker.ts` after the database drills.
Run serially because SQL counting observes the runner's pg connections.
Use the loopback Postgres settings above and a sandbox-only `PRODIGI_API_KEY`.
Leave callbacks unset. The worker accepts only `https://api.sandbox.prodigi.com/v4.0`.

After deriving `RAPT_STORE_PREFIX` as `drills/<run-id>-<attempt>/`, include
`<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com/<R2_BUCKET_MEDIA>/<RAPT_STORE_PREFIX>orders/`
in `PRINT_ASSET_ALLOWED_HOSTS`. Keep the same prefix for all four calls.
The worker checks that the signed URL is inside this order's folder.
The staging key needs read, write, list and delete access to the media
bucket, including permission to list and abort unfinished multipart uploads.
Cleanup removes media and leaves database rows. Each run and attempt gets
a distinct order ID.

The workflow bridge starts the pinned `rapt-private/dist/drills/deletion.js`
once per call. Send one JSON object on stdin. Resolve with the parsed compact
stdout object `{requests:{logA,postgres},result}`. Counts are per-call deltas
including retries and refusals. Include zero counts for unused providers.
The worker adds them once. Reject on exit 1 with empty stdout. Keep requests,
artwork URLs and replies out of the logs. Pass only `RAPT_ENVIRONMENT`,
`RAPT_STORE_PREFIX`, `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET_MEDIA`, `PGHOST`, `PGPORT`, `PGDATABASE`
and `PGUSER` to the child. The coordinator alone calls Prodigi.
Every operation is idempotent and receives `orderId` (1–64 letters, digits,
underscores or hyphens), `generation` (1) and `op`. The witnessed `DELETE_ORDER`
payload binds `order_id` to the new generation returned by `begin`.

| op | Additional input | Required result |
| --- | --- | --- |
| prepare | None | `artworkUrl`, `artworkSha256` (verified lowercase hex), `artworkExpiresAt` (UTC ISO, over 24 hours left) |
| begin | None | `{generation: 2}` after committing `DELETING` in the primary, before the ledger append |
| delete | `vendor` set to `prodigi`, `vendorOrderId` and `ledger: {seq, headHash}` from the witnessed DELETE_ORDER | `ticketId`, positive integer `expectedCompletionDays`, `objects_and_versions_absent` and `receipt_provisional_while_vendor_outstanding` both true after fresh checks |
| cleanup | None | `{}` after cleaning the scoped fixture on success or failure |

Use the original deletion entry's sequence and hash even when later entries
have advanced the witness. After successful checks and fixture cleanup,
the GitHub step summary records “limits shortened for the drill, no upload link was issued”.
The three-second window covers link lifetime, upload and transaction
(one second each), with zero job time and clock difference. This concerns
upload authorization. The vendor receives a separate artwork download URL.

The coordinator tests a disposable generation table and two database sessions.
The private child owns media cleanup and the provisional receipt. The loopback
test uses synthetic child replies. The bridge gives the child only the staging storage settings,
media bucket and disposable Postgres connection. Its calls run asynchronously
with a 60-second deadline so the queue can keep heartbeating. The worker
counts the returned request deltas and its own sandbox requests separately.
Live evidence requires a pinned private build with `dist/drills/deletion.js`.

The normal sandbox path makes four calls under `/v4.0` in order.

1. `POST /orders` with one synthetic order and a stable idempotency key.
2. `GET /orders/{id}/actions` to check cancellation availability.
3. `POST /orders/{id}/actions/cancel` when available.
4. `GET /orders/{id}` to confirm cancellation.

On replay, a worker missing the binding can look up
`GET /orders?merchantReferences=…` before resubmitting with the same key.
Every HTTP attempt counts, including retries. The drill fails without a
cancel attempt and confirmed cancellation. Success leaves a cancelled
sandbox order and its history. Prodigi may retain the artwork. The drill
does not erase vendor records or prove asset removal. The internal ticket
records an outstanding request with a 30-day estimate. It provides no proof
of vendor receipt or removal. The deletion receipt remains provisional.
