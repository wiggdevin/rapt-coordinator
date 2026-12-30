# Staging drills

After the workflow lands on main, open **Actions → Staging drills → Run workflow**.
Choose **main**, select a suite and run it. The CLI equivalent for all suites is
`gh workflow run staging-drills.yml --ref main -f suite=all`.
Only manual dispatch on main runs the single protected staging job. Runs share
one concurrency group. Wait for an active run to finish before queuing another.

| Choice | Vitest path | Intended scope |
| --- | --- | --- |
| `live` | `tests/storage/live` | Staging storage behavior, including R2 conditional writes and B2 version handling. |
| `chaos` | `tests/chaos` | Fault injection, publication takeover, withdrawal races and recovery invariants. |
| `load` | `tests/load` | Concurrent operations, throughput and latency under contention. |
| `all` | All three in order | Attempt each suite even after an earlier failure. Each must run tests. |

These are suite boundaries. Check the tests at the run commit for actual coverage.
The scripts allow empty directories during development. Staging fails with
`no tests found` for any requested suite with zero executed tests, including
all-skipped suites. Missing or malformed reports and nonzero process exits
also fail the job.

## Environment

The suite step alone receives the staging environment settings and
`RAPT_LIVE_STAGING=1`. Keep writes and cleanup inside the supplied
`RAPT_STORE_PREFIX` (`drills/<run-id>-<attempt>/`). Use synthetic data only.
The disposable Postgres 16 service is available through `PGHOST`, `PGPORT`,
`PGUSER` and `PGDATABASE`. The two explicit database URL secrets point at
the configured staging databases. Use the local service for destructive
database simulations. Never print environment values or raw provider bodies.

## Reading evidence

Download `staging-drills-<run-id>-<attempt>` from the run summary within 14 days.
Each requested suite with a valid Vitest report contributes one JSON file.
Compare `numTotalTests`, `numPassedTests`, `numFailedTests`, `numPendingTests`
and `numTodoTests`. Require a green job, `success: true`, positive passes and
zero failures for every requested suite. Investigate skipped or pending cases
before claiming coverage. The artifact excludes test names, messages, stacks,
logs and raw JSON. Missing evidence cannot establish a pass.

Record the run URL, commit, suite and attempt alongside any release decision.
Keep separate evidence for manual checks such as physical devices, operator
isolation and off-host restores. A passing run alone does not certify launch.
