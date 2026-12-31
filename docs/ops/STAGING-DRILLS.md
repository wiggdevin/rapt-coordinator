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
| `all` | All three plus provider evidence | The suites passed and all ten drills met every required provider check in the same run and attempt on this commit. |

Until the provider runner covers all ten drills, **`all` must fail**. A green
diagnostic suite cannot authorize deployment. Even a green deployment gate
does not establish capacity for 1,500 orders an hour or 100,000 scans with
edge p95 below 200 ms. Those targets require separate measurements.
A pass also leaves production settings, credentials and providers untested.

The ten drills cover provider settlement, WAL takeover, concurrent withdrawal,
offline rollback, baseline reconstruction, aborted reinstatement, log truncation,
deletion, agent isolation and the scan/restore matrix. Keep separate evidence
for physical scans, off-host recovery, provider console permissions and capacity.

## Before dispatch

`chaos` and `load` need no environment settings. For `live` or `all`, configure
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
  production. All bucket names must end in `-staging-` followed by at least
  six lowercase hexadecimal digits. A suffix check cannot prove credential scope.
- The guard does not verify the destination of a database URL, callback URL or
  witness endpoint. No suite uses the database or callback URLs. **Live storage
  uses the witness endpoint**. Verify its host, region and bucket separately
  before dispatch. The job provides disposable Postgres 16 on loopback.
- `RAPT_LIVE_STAGING=1` enables live storage. Confine writes and cleanup to
  `RAPT_STORE_PREFIX` (`drills/<run-id>-<attempt>/`). Until integration adds
  run-prefix cleanup, check for leftovers after interrupted runs, including
  witness versions. Never clean a broader prefix.

## Harness contract

The Lead updates [drill-manifest.json](drill-manifest.json) in the same change
as the harness. Each of the ten chaos files and both load files must appear
once and match its `expected_passed` count exactly. Extra or missing passes
fail the gate, as do extra, renamed or duplicate files. The current
load counts are five in `load-1k.test.ts` and six in `findings.test.ts`.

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

The `all` job currently runs provider drills **02, 06, 07 and 09**.
The gate reports six missing proofs even if all four pass. The runner
uses a separate prefix per drill below `drills/<run-id>-<attempt>/providers/`.
It deletes objects and B2 versions and verifies both inventories before
writing proof. After an interruption, check that prefix for leftovers.

### Drill 09 settings

The protected **staging** environment needs these additional GitHub Actions
secrets for `all`. The provider step and artifact screen receive them. The
crash writer, live suite and simulated suites do not.

| Type | Names | Purpose |
| --- | --- | --- |
| Secret | `AGENT_R2_ACCESS_KEY_ID`, `AGENT_R2_SECRET_ACCESS_KEY`, `AGENT_R2_BUCKET` | Separate key restricted to its own disposable R2 bucket. |
| Secret | `AGENT_WITNESS_B_ACCESS_KEY_ID`, `AGENT_WITNESS_B_SECRET_ACCESS_KEY`, `AGENT_WITNESS_B_BUCKET` | Separate key restricted to its own disposable B2 bucket, including listing and deleting versions. |
| Secret | `AGENT_VERCEL_TOKEN`, `AGENT_VERCEL_PROJECT_ID` | Separate token limited to reading its own staging project. |
| Secret | `R2_BUCKET_MEDIA`, `R2_BUCKET_EDGE` | Shop print-file vault and edge storage. Give the shop R2 key list, read, write and delete access on these and Log A. |
| Secret | `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` | Read the shop's staging project and its active deployment. Both projects must use this team. |
| Secret | `VERCEL_PRODUCTION_PROJECT_ID` | Exclusion check only. All three project IDs must differ. |

Use separate staging buckets with the suffix above, in the same R2 account
or B2 region as the corresponding shop target. Only use disposable staging
projects. The runner first verifies each agent key on its own target. It
then checks list, read, write and delete on synthetic objects, comparing
the shop's inventory and bytes after the refusals. Cleanup includes B2 versions.
Check all six bucket prefixes after an interrupted run.

The shop token only reads the staging project. The restricted token must be
refused on read, promote and rollback. Both requests name the already active
deployment. The shop reads the active ID again to confirm it is unchanged.
Only HTTP 401 and 403 count as storage refusals. Vercel can also hide a project
with 404. Redirects, timeouts and server errors fail the drill. The proof
contains check outcomes and request counts alongside the standard run metadata.

### Evidence format

Keep the provider step in the same job as the gate.
[provider-manifest.json](provider-manifest.json) lists the required providers
and checks. Log A uses R2 and Witness B uses B2. The `postgres-disposable`
adapter uses a real Postgres 16 server the job creates and may destroy.
This server is separate from the staging database. A pass proves nothing
about staging's settings, pooler or roles.

Before the simulated suites run, write one compact JSON object per drill to
`$RUNNER_TEMP/provider-proofs/<drill>.json`. The drill stem must match
`drill`. The decimal strings `run_id` and `attempt`, together with
`commit_sha`, bind proof to the exact run, attempt and commit. The job uses
one clock. Format `started_at` and `ended_at` with JavaScript `toISOString()`
(`YYYY-MM-DDTHH:mm:ss.sssZ`). The end cannot precede the start. When the
gate reads proof, the start must be within the preceding six hours and the
end at most one minute ahead.

Use exactly the required keys in each map. The `adapters` map names each
approved adapter. The `requests` map counts every HTTP request or SQL statement
sent to each provider, including retries and refused requests, as a positive
integer. Every guarantee in `checks` must be boolean true. Keep targets,
paths, credentials and free text out of evidence.

Emit the SHA-256 digest of the compact JSON array of proofs sorted by drill
name. The gate requires a successful provider step, matching digest and
no extra files before it copies validated proofs to `results` as
`<drill>-provider.json` for scanning. The summary lists accepted drills and
issues under `provider_proofs`. Missing drills block deployment even when
the gate accepts the available proofs.

Rollback settlement belongs to drill 04. Only the simulated suite covers
a provider timeout and a job that stays stale for three minutes, because
neither condition can be triggered reliably on the real provider.

| Drill | Check | Required observation |
| --- | --- | --- |
| 01 | `alias_settled` | Vercel reported successful alias settlement and the public address served the target version before the Log A publication committed. |
| 01 | `conflict_frozen` | Repeated Vercel conflicts left the Log A lease held without a publication decision. |
| 01 | `invalid_token_refused` | Vercel refused both a read and a promotion with an invalid token, and the live version stayed unchanged. |
| 02 | `takeover_epoch_witnessed` | A second holder advanced the epoch in Log A and Witness B confirmed that entry. |
| 02 | `stale_writer_refused` | The first holder's late COMMIT was refused without a new Log A decision. |
| 02 | `decision_recovered_once` | Repeated reconciliation sequenced the interrupted decision in Log A exactly once. |
| 02 | `commit_witnessed` | Witness B confirmed the recovered Log A COMMIT hash and sequence. |
| 03 | `withdrawal_wins` | Replay of Log A and Witness B kept the edition withdrawn despite a racing COMMIT. |
| 03 | `primary_restricted` | Postgres blocked playback, and refused activation before COMMIT, while the withdrawal was pending and after it became durable. |
| 04 | `offline_rollback` | With the primary offline, the ledger-backed rollback settled on Vercel and the public address served the rollback version. |
| 04 | `incompatible_shell_refused` | The coordinator refused a shell incompatible with the witnessed active editions before changing the Vercel alias. |
| 05 | `signed_baseline_restored` | Recovery verified the signed Log A checkpoint against Witness B and restored its state to Postgres. |
| 05 | `suffix_replayed` | Postgres reflected the witnessed Log A changes after the checkpoint. |
| 05 | `withdrawals_retained` | Postgres kept withdrawals from both sides of the checkpoint after recovery. |
| 05 | `primary_rebuilt_after_loss` | The job dropped the drill database and rebuilt a new Postgres database from the two stores. |
| 05 | `active_cards_resolve` | The rebuilt Postgres primary returned the correct playable bundle for an active card and refused a withdrawn card. |
| 06 | `abort_retained` | Log A and Witness B retained the ABORT after a lost acknowledgement. |
| 06 | `withdrawn_after_witness_advance` | A cold ledger replay still denied the copy after Witness B advanced. |
| 07 | `witness_ahead` | Witness B retained a confirmed head missing from Log A. |
| 07 | `recovery_blocked` | Reconstruction refused the truncated Log A history and persisted an audit fence. |
| 07 | `grant_blocked` | A fresh writer honored the Log A fence and wrote no grant. |
| 08 | `worker_fenced` | Postgres prevented the active worker from completing work for the deleted generation. |
| 08 | `delete_restriction_witnessed` | Witness B confirmed the deletion restriction in Log A. |
| 08 | `objects_and_versions_absent` | Fresh R2 listings found no remaining targeted object, version or multipart upload under the staging and final prefixes. |
| 08 | `receipt_provisional_while_vendor_outstanding` | The Postgres receipt stayed `PROVISIONAL` while the print vendor's deletion was outstanding. Vendor confirmation is not part of this drill. |
| 09 | `agent_denied_log_a` | R2 denied the restricted agent access to Log A. |
| 09 | `agent_denied_witness_b` | B2 denied the restricted agent access to Witness B. |
| 09 | `agent_denied_vercel` | Vercel denied the restricted agent project access. |
| 09 | `agent_denied_media` | R2 denied access to the private print-file vault (`media`, `r2-media`). Drill 08 still requires Prodigi. |
| 09 | `agent_denied_edge` | R2 denied access to edge storage (`edgeStorage`, `r2-edge`). Drill 10 still requires edge delivery. |
| 09 | `authorized_controls_passed` | Agent controls succeeded on their own targets and shop controls succeeded on the four buckets and staging project. |
| 09 | `evidence_redacted` | Before writing its proofs, the provider step screened the evidence for the protected settings of those five providers and found none. The job's artifact scan repeats the check after the gate. |
| 10 | `restored_restrictions_enforced` | Edge delivery denied restricted cards after Postgres recovery from Log A and Witness B. |
| 10 | `allowed_scan_resolves` | Edge delivery returned the expected content for an allowed card after recovery. |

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
