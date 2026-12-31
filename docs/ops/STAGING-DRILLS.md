# Staging drills

Use **Actions → Staging drills → Run workflow**, select **main**, then choose a
suite. The CLI equivalent is `gh workflow run staging-drills.yml --ref main -f suite=all`.
Deployment proof requires a green job and **`deployment_gate: true`** in
`summary.json` for a `suite=all` run on `refs/heads/main`.
Individual suites are diagnostic. Runs never overlap.

| Choice | Path | What a green job establishes |
| --- | --- | --- |
| `live` | `tests/storage/live/` | The storage checks ran against staging and passed. |
| `chaos` | `tests/chaos/` | Ten simulated drills met their pass counts and produced evidence. |
| `load` | `tests/load/` | A simulated 1,000-customer run kept its invariants in memory. It does not test 1,500 orders an hour, the 5x burst, 100,000 scans, edge p95 under 200 ms, database connections, webhooks or queue drain. |
| `providers` | `tests/staging/` | Implemented provider checks passed, including shell settlement and restoration. This diagnostic cannot open the deployment gate. |
| `all` | All three plus provider evidence | The suites passed and all ten drills met every required provider check in the same run and attempt on this commit. |

Until the provider runner covers all ten drills, **`all` must fail**. A green
diagnostic suite cannot authorize deployment. Even a green deployment gate
does not establish capacity for 1,500 orders an hour or 100,000 scans with
edge p95 below 200 ms. Those targets require separate measurements.

The ten drills cover provider settlement, WAL takeover, concurrent withdrawal,
offline rollback, baseline reconstruction, aborted reinstatement, log truncation,
deletion, agent isolation and the scan/restore matrix. Keep separate evidence
for physical scans, off-host recovery, real provider permissions and capacity.

## Before dispatch

`chaos` and `load` need no environment settings. For `live`, `providers` or `all`, configure
the protected **staging** environment as follows. Live storage uses one marker, nine stored
secrets and four settings generated for each attempt.

| Type | Names |
| --- | --- |
| Variable | `RAPT_ENVIRONMENT` set to `staging` |
| Secrets for access | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `WITNESS_B_ACCESS_KEY_ID`, `WITNESS_B_SECRET_ACCESS_KEY` |
| Secrets for targets | `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL`, `WITNESS_B_ENDPOINT`, `WITNESS_B_BUCKET`, `WITNESS_B_REGION` |
| Generated per attempt | `WAL_AES_GCM_KEY_HEX`, `WAL_CHECKPOINT_LEDGER_ID`, `WAL_CHECKPOINT_PUBLIC_KEY_PEM`, `WAL_CHECKPOINT_PRIVATE_KEY_PEM` |

Move identifier values to secrets, verify the migration, then **delete the old
identifier variables**. Each scanned setting must have at least eight characters
after trimming. The guard generates a 32-byte payload key, random ledger ID
and disposable Ed25519 pair under the runner's temporary directory. It masks
all four values before preflight. An unconditional step immediately after live
storage deletes the private key file, even if the tests fail. The artifact
scan removes the remaining files and screens for those values, private PEM
markers and the Ed25519 private key format header.
Live tests use fresh prefixes and need no stored signing key or persistent
ledger identity. The simulated tests receive no credentials.
In chaos and load, `RAPT_LIVE_STAGING=1` makes known defects run as tests of
the required behavior. These two suites still use simulated providers.

- Confirm staging-only access before dispatch. R2 credentials may also reach
  production. Both bucket names must end in `-staging-` followed by at least
  six lowercase hexadecimal digits. A suffix check cannot prove credential scope.
- The guard does not verify the destination of a database URL, callback URL or
  witness endpoint. No suite uses the database or callback URLs. **Live storage
  uses the witness endpoint**. Verify its host, region and bucket separately
  before dispatch. The job provides disposable Postgres 16 on loopback.
- The provider step alone receives `VERCEL_TOKEN`, `VERCEL_PROJECT_ID`,
  `VERCEL_TEAM_ID` and `VERCEL_PRODUCTION_PROJECT_ID` from staging secrets.
  The step guards the IDs and scans its own proofs before upload. Use a token
  limited to the disposable project. The production ID must be different.
  The drill discovers two ready deployments through the API. Their public
  version endpoints must identify shell versions a and b. The coordinator
  publishes b, verifies the live address, freezes on repeated conflicts and
  publishes a again. After an interrupted job check that a is serving. A
  subsequent run also restores a before proceeding if b is still live.
- `RAPT_LIVE_STAGING=1` enables live storage. Confine writes and cleanup to
  `RAPT_STORE_PREFIX` (`drills/<run-id>-<attempt>/`). Until integration adds
  run-prefix cleanup, check for leftovers after interrupted runs, including
  witness versions. Never clean a broader prefix.

## Harness contract

The Lead updates [drill-manifest.json](drill-manifest.json) in the same change
as the harness. Each of the ten chaos files and both load files must appear
once and match its `expected_passed` count exactly. Extra or missing passes
fail the gate, as do extra, renamed or duplicate files. The current
load counts are three in `load-1k.test.ts` and four in `findings.test.ts`.

**Known limit** — Deleting one test and adding a different passing test in
the same file can preserve the expected count. The manifest does not pin
individual test names.

The reporter checks the staging flag and configuration at the start and end
of each suite. This catches configuration mistakes. It cannot prove what a
worker ran or turn simulated results into provider evidence. Review changes
to the workflow, package scripts and root configuration together with the
guard tests. A deliberate workflow change must update the SHA-256 pin in
the same PR. npm supplies its own user and global config paths, so the
workflow guard rejects explicit overrides of those paths.

Vitest requires assertions. The [second reporter](known-failures.mjs) records
tests marked `fails` alongside the JSON report. Each expected failure blocks
the gate even if Vitest reports a pass. A retry or an unhandled error also
blocks the gate. Skips and todos never count as passes. Only the two exact
opt-in `LOAD_BURST=1` cases in
[allowed-skips.json](allowed-skips.json) can be skipped, once each.
Release verification uses the same names for manifest files and also permits
the opt-in live storage suite to sit out. Every queue test must pass.

Write `drill-NN-<name>.json` under `CHAOS_EVIDENCE_DIR` with a `drill` field
matching the filename stem. Each file must include `unresolved_guarantees`
as the number zero. A missing field, a string or any nonzero value fails the
gate. This additional evidence check covers chaos only. Use only synthetic
identifiers, counts and statuses.
Keep secrets and customer data out of evidence and test names. Detailed load
reports stay private. Write exactly these ten finite, nonnegative JSON numbers
to `RAPT_LOAD_METRICS_FILE` per [load-thresholds.json](load-thresholds.json).

| Metric | Limit |
| --- | --- |
| `customers` | Integer, at least 1,000 |
| `synthetic_orders_per_hour` | At least 42, extrapolated from the in-memory runtime |
| `grant_p95_ms`, `restriction_p95_ms`, `print_submit_p95_ms`, `entitlement_check_p95_ms` | At most 5,000 ms each in memory |
| `invariant_violations`, `duplicate_vendor_orders`, `lost_acknowledged_writes`, `withdrawal_resurrections` | Exactly zero each |

## Provider proof

[provider-manifest.json](provider-manifest.json) lists the mandatory providers
and guarantee checks per drill. Log A uses R2 and Witness B uses B2. Other
requirements cover Postgres, Vercel, the Prodigi print sandbox and edge delivery.
The provider step writes one compact JSON object per drill to
`$RUNNER_TEMP/provider-proofs/<drill>.json` before the simulated suites run.
Use the exact drill stem, decimal strings `run_id` and `attempt`, `commit_sha`,
UTC ISO timestamps `started_at` and `ended_at`, and three maps. The `adapters`
map names the approved adapter for each provider. The `requests` map counts
actual requests as positive integers. Every named guarantee in `checks` must
be boolean true. No target names, paths, credentials or free text belong here.

The provider step emits the SHA-256 digest of the compact JSON array of its
proof objects in drill order. The gate checks that step's outcome and digest
and rejects extra, missing, repeated, stale or malformed proof. This binds the
files to the step. Review the runner itself to verify what each check measures.
The summary lists accepted drills and outstanding issues under `provider_proofs`.
Only validated objects are copied into `results` as `<drill>-provider.json`
for the same sensitive-value scan as the other artifacts.

## Reading evidence

The gate prints its final line before the sensitive-value scan, so the job
must also finish green even when the log says `deployment_gate: true`.

Download `staging-drills-<run-id>-<attempt>` within 14 days. Check that the
job is green and `summary.json` has `deployment_gate: true`, the expected
`commit_sha`, `ref: "refs/heads/main"`,
`suite_requested: "all"`, `success: true` and `known_failures.count` of zero.
Check each suite's `mode`, step outcome and counts. Chaos and load remain simulated.
Review the ten provider proofs, the ten chaos files and `load-metrics.json` alongside `scope`
and `launch_load_target_proven: false`. Save the run URL, commit and attempt.

On failure, logs identify the file and one-based test index. The summary lists
expected failures under `known_failures.names`, retries under `retried.names`
and the `unhandled_errors` count for each suite. Missing or malformed
evidence cannot establish a pass. A sensitive match blocks the entire upload
and logs only the setting name. Never post raw reports or rerun locally with
staging credentials.
