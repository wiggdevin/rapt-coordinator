# A failed staging drill

**Everything on this page is confirm after merge: PR 5.** `main` has no staging
drill workflow. The suites it runs come from PR 4 (live) and PR 7 (chaos, load).

## Known problems at the heads checked

Checked at PR 4 `92fd553`, PR 5 `b3a97b6` and PR 7 `ab00636`. `chaos`, `load`
and therefore `all` are red (confirm after merge):

- PR 7's tests do not yet fit PR 5's contract (approvals need `issued_at` and
  last at most four hours) or PR 4's ledger (a payload cipher with an environment
  is required).
- PR 7 writes `peak_orders_per_hour` and the gate wants
  `synthetic_orders_per_hour`, so `load` also says
  `Missing or invalid load metrics`.
- Every `it.fails` test now turns the run red, so fixing the harness alone is not
  enough.

## Start a drill

From Actions, "Staging drills", "Run workflow" on `main`, or:

```sh
gh workflow run staging-drills.yml --ref main -f suite=chaos
```

The suites are `live`, `chaos`, `load` and `all`. Only `all` on `main` counts as
the gate; single suites are for diagnosis. `chaos` and `load` need no settings or
secrets. Use `live` or `all` only once the staging keys are confirmed to reach
staging only, and the witness endpoint, region and bucket are checked by hand (no
guard checks where the endpoint points). The full contract is
`docs/ops/STAGING-DRILLS.md`.

## How you notice

A red run. Or nothing ran at all: a dispatch from another branch skips the job
without an error. Find the red step:

| Step | How to read it |
| --- | --- |
| Check settings and staging targets | Each missing or wrong setting prints its variable name. `<NAME> too short to scan for` means under 8 characters. Nothing else runs and there is no artifact. |
| Live storage, Ten chaos drills, Customer day | Output is thrown away on purpose. Read the gate step. |
| Require coverage, evidence and load budgets | The gate. Messages below. |
| Check artifacts for sensitive values | A match prints only the setting's name. No name means `summary.json` is missing, a file is unexpected or a file is not valid JSON. No artifact is uploaded. |

Target checks (`live` and `all` only): `RAPT_ENVIRONMENT` is `staging`, and
`R2_BUCKET_WAL` and `WITNESS_B_BUCKET` end in `-staging-` plus at least six
lowercase hex digits. PR 4 also refuses a bucket name with a production-like word
in it (`Environment mismatch`, hidden in the live step).

| Gate message | Meaning |
| --- | --- |
| `<suite>: test step did not succeed` | The test command failed. |
| `<path> failed`, `<path> test #N failed` | Test number N in that file, counting from 1. |
| `<path> test #N unexpected skip/todo` | A skip that is not on the allow list. |
| `<path> test #N marked as expected failure` | A known defect marked `it.fails`. Always red. Full names are in `summary.json` under `known_failures.names`. |
| `<path> below minimum passing tests` | Fewer passes than `drill-manifest.json` requires. Skips and `it.fails` tests do not count. |
| `Missing <path>` | A file in the manifest is not in the report. |
| `<path> unexpected or duplicate drill` | A `chaos` or `load` test file that the manifest does not list. |
| `<path> missing or invalid evidence` | `drill-NN-<name>.json` is absent, or its `drill` field does not match. |
| `<suite>: no tests found (or all skipped)` | Nothing ran. |
| `<suite>: unsuccessful or inconsistent report` | Follows any failed test. With no other line, the report's counts do not add up. |
| `<suite>: missing or invalid report` | No report, a crash, or a test file in an unexpected place. |
| `Load budget missed: <key>` | A number in `load-thresholds.json` was not met. |
| `Missing or invalid load metrics` | The ten numbers were not written correctly. |

A line ending `allowed skip` is not a failure.

## Safe to do

1. Reproduce `chaos` or `load` on your machine. They use simulated providers and
   need no credentials, and you see test names and stack traces. An `it.fails`
   test passes here but turns the run red in Actions; get its name from
   `summary.json` (`known_failures.names`).

   ```sh
   d="$(mktemp -d)"; echo "$d"
   CHAOS_EVIDENCE_DIR="$d" npm run test:chaos -- --expect.requireAssertions
   CHAOS_EVIDENCE_DIR="$d/load-reports" RAPT_LOAD_METRICS_FILE="$d/load-metrics.json" \
     npm run test:load -- --expect.requireAssertions
   ```

2. A failed scan uploads nothing. The log names the setting that matched, in
   plain or encoded form. Only `live` and `all` runs load settings, so a `chaos`
   or `load` scan fails only on a missing, unexpected or invalid file. Never
   print the value to look for it.
3. Run `chaos` and `load` again as often as you like. Before running `live`
   again, look for leftovers under that run's `drills/<run-id>-<attempt>/`,
   including witness versions.
4. Read the evidence in the artifact `staging-drills-<run-id>-<attempt>`, kept
   for 14 days. Start with `summary.json`.

## Never safe

- Adding to `allowed-skips.json`, renaming the two burst tests, loosening
  `load-thresholds.json`, lowering `drill-manifest.json`, or removing `.fails`
  from a test whose defect is not fixed, to get a green run.
- Running the live suite on your machine with staging credentials.
- Posting raw test reports or uploading evidence that the scan blocked.
- Cleaning a wider prefix than that run's.
- Running provider drills before the staging keys are confirmed to reach staging
  only.
- Reading a green `chaos` or `load` run as proof that recovery or capacity works.
  Both are in-memory simulations.

## Confirm recovery

- The job is green and `summary.json` has the commit you expect, `success: true`
  and `known_failures.count` 0. To pass the gate, `suite_requested` must also be
  `"all"`.
- Each suite you asked for shows a successful step with more than 0 passed.
- You looked at the drill files and `load-metrics.json`.
- You recorded the run URL, commit, attempt and suite.
