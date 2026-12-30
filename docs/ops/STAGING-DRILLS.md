# Staging drills

Use **Actions → Staging drills → Run workflow**, select **main**, then choose a
suite. The CLI equivalent is `gh workflow run staging-drills.yml --ref main -f suite=all`.
Only manual dispatch on main can run this protected job. Runs share a concurrency group.

| Choice | Path | What a green job establishes |
| --- | --- | --- |
| `live` | `tests/storage/live/` | The selected staging storage checks actually passed. |
| `chaos` | `tests/chaos/` | All ten numbered drills ran with passing tests and corresponding evidence. |
| `load` | `tests/load/` | The synthetic day met the 1,000-customers-a-day target and the budgets below. |
| `all` | All three | All gates passed in the same attempt. |

The ten drills cover provider settlement, WAL takeover, concurrent withdrawal,
offline rollback, baseline reconstruction, aborted reinstatement, log truncation,
deletion, agent isolation and the scan/restore matrix. The current chaos and load
harnesses simulate providers. Expected failures in those tests track known
defects. Passing simulations do not certify those fixes, real cloud capacity,
physical scans, off-host recovery or provider permissions. Retain separate
evidence for each of those checks.

## Before dispatch

- The Lead must populate the protected staging settings listed in the workflow.
  Set the environment variable `RAPT_ENVIRONMENT` to `staging`. Store the
  account, bucket names, witness endpoint and region, project and team IDs and
  callback base URL as **secrets**. The production project comparison is active
  when `VERCEL_PRODUCTION_PROJECT_ID` is configured.
- **R2 credentials and the Vercel token may also reach production.** Hold
  provider drills until the Lead replaces them with staging-scoped credentials.
  The guard checks staging bucket naming, the Prodigi sandbox and the project
  comparison. These checks cannot establish credential scope.
- The preflight requires all listed settings except the optional production
  comparison. Missing database URL secrets block it. Their existence alone
  does not establish which database they address. Use the disposable Postgres
  16 service via `PGHOST`, `PGPORT`, `PGUSER` and `PGDATABASE` for destructive
  simulations. Neither database URL is forwarded to the current tests.
- Only live storage receives its ten required settings. Chaos and load receive
  no cloud credentials. Review any new provider access per suite when the cloud
  harness lands. Only preflight and the silent evidence scan receive all settings.
- Test cleanup can be interrupted. The Lead will add run-prefix cleanup after
  the storage adapters in PR #4 land. Until then check for leftovers, including
  witness versions, after abandoned runs. Never clean a broader prefix.

## Harness contract

- `RAPT_LIVE_STAGING=1` enables staging checks. `RAPT_STORE_PREFIX` is
  `drills/<run-id>-<attempt>/`. Confine writes and cleanup to that prefix.
- Each `tests/chaos/drill-NN-<name>.test.ts` for 01 through 10 must pass
  at least one test. Write `drill-NN-<name>.json` under `CHAOS_EVIDENCE_DIR`
  with a `drill` field matching the filename stem. Emit only synthetic
  identifiers, counts and statuses. Never include secrets or customer data.
  Load's detailed reports go to a separate private directory.
- Write exactly these ten finite, nonnegative JSON numbers to
  `RAPT_LOAD_METRICS_FILE`. Report measured values for the customer day.
  The gate reads [load-thresholds.json](load-thresholds.json).

| Metric | Limit |
| --- | --- |
| `customers` | Integer, at least 1,000 |
| `peak_orders_per_hour` | At least 42, the daily target divided by 24 and rounded up |
| `grant_p95_ms`, `restriction_p95_ms`, `print_submit_p95_ms`, `entitlement_check_p95_ms` | At most 5,000 ms each, matching the harness default |
| `invariant_violations`, `duplicate_vendor_orders`, `lost_acknowledged_writes`, `withdrawal_resurrections` | Exactly zero each |

A missing metrics writer fails the gate. The peak rate alone cannot prove a
sustained day. The customer count and all invariant checks must also pass.
Vitest requires assertions. Missing suites, failing steps, skipped tests and
todos fail the gate except for the exact full names in
[allowed-skips.json](allowed-skips.json). Only the two opt-in `LOAD_BURST=1`
cases are listed. Each exception applies once in the named file.

## Reading evidence

Download `staging-drills-<run-id>-<attempt>` within 14 days. Start with
`summary.json`. Require a green job, `success: true`, successful step outcomes
and positive passes in every requested suite. Inspect the matching drill JSON
and `load-metrics.json` for the requested suites. Missing or malformed evidence
cannot establish a pass. Save the run URL, commit, attempt and suite selection.

Failures identify the file and one-based test index without messages or stacks.
Only selected JSON is staged for upload. The silent scan blocks the entire
artifact if a secret appears. Never post raw reports or rerun locally with
staging credentials.
