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
