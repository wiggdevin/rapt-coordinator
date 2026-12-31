# A failed staging drill

**Everything on this page is confirm after merge: PR 5.** `main` has no staging
drill workflow. The live storage tests are on `main`. The `chaos` and `load`
suites come from PR 7 (confirm after merge: PR 7).

## Known problems at the heads checked

Checked with `main`, PR 5 `45e8ad3` and PR 7 `906eab3` together (confirm after
merge: PR 5 and PR 7). `chaos`, `load` and therefore `all` are red. `live` was
not run, because it needs staging. Actions hides test errors, so
`Cipher environment required` and `configuration` show only when you reproduce
locally.

- PR 7 builds the payload cipher without an environment, and `main`'s ledger
  requires one. Most `chaos` and `load` tests fail with
  `Cipher environment required`, and `load` also says
  `Missing or invalid load metrics` because the run never writes them.
- Drills 8 and 9 give the print adapter their own test address. `main` accepts
  only the official Prodigi addresses, so some of their tests fail with
  `configuration`.
- Drills 1 to 5, 7 and 8 register guarantees that `src/` does not meet, and so
  does the `load` findings file. In Actions each one runs as a failing test.
  Those drills also say `unresolved_guarantees must be numeric zero`.
- PR 5's `drill-manifest.json` does not match PR 7's test counts for drills 1, 2,
  7, 8, 9 and 10 or for either load file, so `expected N passes, got M` appears
  even where nothing fails.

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
lowercase hex digits. The storage config also refuses a staging bucket name with
`prod`, `prd` or `live` in it (`Environment mismatch`, hidden in the live step).

| Gate message | Meaning |
| --- | --- |
| `Missing or invalid commit SHA` | The run has no 40-character commit. |
| `<suite>: test step did not succeed` | The test command failed. |
| `<suite>: staging flag was not set` | `chaos` or `load` ran without `RAPT_LIVE_STAGING=1`, so unmet guarantees were not tested as requirements. |
| `<suite>: unhandled error` | The test run had an error outside any test. |
| `<path> failed`, `<path> test #N failed` | Test number N in that file, counting from 1. |
| `<path> test #N retried` | A test needed a retry. |
| `<path> test #N unexpected skip/todo` | A skip that is not on the allow list. |
| `<path> test #N marked as expected failure` | A test marked `it.fails`. Always red. Full names are in `summary.json` under `known_failures.names`. |
| `<path> expected N passes, got M` | `chaos` and `load`: the passes differ from `drill-manifest.json`, more or fewer. Skips, retried tests and `it.fails` tests do not count. |
| `<path> unresolved_guarantees must be numeric zero` | The drill's evidence does not hold the number 0. It counts every `unresolved()` registration, so a fixed guarantee stays counted until the harness changes too (confirm after merge: PR 7). |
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

No protected workflow for the live drill exists yet, so keep live drills frozen
and escalate (confirm after merge: PR 5). Once it exists, run them only through
it. See [who runs live operations](README.md#who-runs-live-operations).

1. Reproduce `chaos` or `load` on your machine. They use simulated providers and
   need no credentials, and you see test names and stack traces. Use a shell that
   holds no live or staging settings. Each has two modes (confirm after merge:
   PR 7):

   | Mode | A guarantee that `src/` does not meet |
   | --- | --- |
   | `RAPT_LIVE_STAGING=1`, as Actions runs them | Runs as the requirement, named `guarantee:`, and fails. |
   | Unset | Checks today's behaviour, named `today, unresolved:`, and passes. |

   To reproduce Actions, set it on these two commands only:

   ```sh
   d="$(mktemp -d)"; echo "$d"
   RAPT_LIVE_STAGING=1 CHAOS_EVIDENCE_DIR="$d" \
     npm run test:chaos -- --expect.requireAssertions
   RAPT_LIVE_STAGING=1 CHAOS_EVIDENCE_DIR="$d/load-reports" RAPT_LOAD_METRICS_FILE="$d/load-metrics.json" \
     npm run test:load -- --expect.requireAssertions
   ```

2. A failed scan uploads nothing. The log names the setting that matched, in
   plain or encoded form. Only `live` and `all` runs load settings, so a `chaos`
   or `load` scan fails only on a missing, unexpected or invalid file. Never
   print the value to look for it.
3. Run `chaos` and `load` again as often as you like. A failed or interrupted
   `live` run can leave objects and witness versions under its
   `drills/<run-id>-<attempt>/`. No protected workflow lists or clears them yet,
   so leave them, note the prefix and escalate before you run `live` again.
4. Read the evidence in the artifact `staging-drills-<run-id>-<attempt>`, kept
   for 14 days. Start with `summary.json`.

## Never safe

- Adding to `allowed-skips.json`, renaming the two burst tests, loosening
  `load-thresholds.json` or lowering `drill-manifest.json` to get a green run.
- Hiding a guarantee whose defect is not fixed: removing its `unresolved()`
  registration, skipping it, marking it `.fails`, running the gate without
  `RAPT_LIVE_STAGING=1` or editing its evidence.
- Running the live suite on your machine, or putting live or staging credentials
  there. Owner approval does not change this.
- Setting `RAPT_LIVE_STAGING=1` on `npm test`, on any command that includes
  `tests/storage/live/`, or for a whole shell session. It also turns on the live
  storage tests.
- Posting raw test reports or uploading evidence that the scan blocked.
- Cleaning up a run's objects by hand or with your own script, or cleaning a
  wider prefix than that run's.
- Running provider drills before the staging keys are confirmed to reach staging
  only.
- Reading a green `chaos` or `load` run as proof that recovery or capacity works.
  Both are in-memory simulations.

## Confirm recovery

Only an `all` run on `main` can pass the gate. Check every line:

- The job is green.
- `summary.json` has `deployment_gate: true`, `ref: "refs/heads/main"`, the
  `commit_sha` you expect, `suite_requested: "all"` and `success: true`.
- `known_failures.count` and `retried.count` are 0.
- `live`, `chaos` and `load` under `suites` each have `step: "success"`, `passed`
  above 0, `failed` 0 and `unhandled_errors` 0. The only skips are the two allowed
  burst tests in `load`.
- Each of the ten drill files has `unresolved_guarantees` as the number 0.
- You read `load-metrics.json`. The summary still says
  `launch_load_target_proven: false`: the load is simulated and is not proof of
  launch capacity.
- You recorded the run URL, commit, attempt and suite.

A green single-suite run has `deployment_gate: false`. It helps diagnosis and
does not pass the gate.
