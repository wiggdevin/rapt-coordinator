# A failed staging drill

The drill workflow, the live storage tests and the `load` suite are on `main`.
The ten `chaos` drill files are not.

## Known problems at the heads checked

Checked with `main` `TO-BE-FILLED`.

- `chaos` and `all` are red: the gate says `Missing <path>` for each drill file
  and `chaos: no tests found (or all skipped)`.
- `all` runs a provider step against the real staging providers. A drill
  without an accepted proof keeps `all` red, and the gate says
  `Incomplete provider evidence. See summary.json`.
- `live` passed on `main` at `7eca99e`, inside an `all` run. That is not proof
  for a later commit. The workflow makes the checkpoint settings for each run.
  Do not add them to `staging` by hand.

## Start a drill

From Actions, "Staging drills", "Run workflow" on `main`, or:

```sh
gh workflow run staging-drills.yml --ref main -f suite=chaos
```

The suites are `live`, `chaos`, `load` and `all`. Only `all` on `main` counts as
the gate; single suites are for diagnosis. `chaos` and `load` need no settings or
secrets. Use `live` or `all` only once the staging keys are confirmed to reach
staging only, and the witness endpoint, region and bucket are confirmed to be
staging's. `all` also needs the Vercel secrets under
[Before dispatch](../ops/STAGING-DRILLS.md#before-dispatch). Use it only once
the Vercel token is confirmed limited to the disposable project, and
`VERCEL_PRODUCTION_PROJECT_ID` is confirmed to name production, not that
project.
The full contract is `docs/ops/STAGING-DRILLS.md`.

## How you notice

A red run, or a run whose job was skipped. A skipped job is not a pass: run the
drill from `main`. For a red run, find the red step:

| Step | How to read it |
| --- | --- |
| Check settings and staging targets | Each missing or wrong setting prints its variable name. `<NAME> too short to scan for` means under 8 characters. Nothing else runs and there is no artifact. |
| Provider drills | `all` only. `Provider drill failed: preflight ...` means a check before the drills failed, such as a Vercel setting. It names no setting, so check each one. A line holding only a setting's name means the scan of the proofs matched it. Neither case uploads an artifact. Any other word after `failed:` names the drill or stage that failed. |
| Live storage, Ten chaos drills, Customer day | Output is thrown away on purpose. Read the gate step. |
| Require coverage, evidence and load budgets | The gate. Messages below. |
| Check artifacts for sensitive values | A match prints only the setting's name. No name means `summary.json` is missing, a file is unexpected or a file is not valid JSON. No artifact is uploaded. |

Target checks (`live` and `all` only): `RAPT_ENVIRONMENT` is `staging`, and
`R2_BUCKET_WAL` and `WITNESS_B_BUCKET` end in `-staging-` plus at least six
lowercase hex digits. The storage config also refuses a staging bucket name with
`prod`, `prd` or `live` in it (`Environment mismatch`). If a live test fails,
check these names by hand. In `all`, `VERCEL_PROJECT_ID` and
`VERCEL_PRODUCTION_PROJECT_ID` start with `prj_` and differ.

| Gate message | Meaning |
| --- | --- |
| `Missing or invalid commit SHA` | The run has no 40-character commit. |
| `<suite>: test step did not succeed` | The test command failed. |
| `<suite>: RAPT_LIVE_STAGING must be 1 without configuration overrides` | A suite ran without the flag or with changed test settings. A reason in brackets may follow. The run does not count. |
| `<suite>: unhandled error` | The test run had an error outside any test. |
| `<path> failed`, `<path> test #N failed` | Test number N in that file, counting from 1. |
| `<path> test #N retried` | A test needed a retry. |
| `<path> test #N unexpected skip/todo` | A skip that is not on the allow list. |
| `<path> test #N marked as expected failure` | A test marked `it.fails`. Always red. Full names are in `summary.json` under `known_failures.names`. |
| `<path> expected N passes, got M` | `chaos` and `load`: the passes differ from `drill-manifest.json`, more or fewer. Skips, retried tests and `it.fails` tests do not count. |
| `<path> unresolved_guarantees must be numeric zero` | The drill's evidence does not hold the number 0. After a fix, update the drill harness as well. |
| `Missing <path>` | A file in the manifest is not in the report. |
| `<path> unexpected or duplicate drill` | A `chaos` or `load` test file that the manifest does not list. |
| `<path> missing or invalid evidence` | `drill-NN-<name>.json` is absent, or its `drill` field does not match. |
| `<suite>: no tests found (or all skipped)` | Nothing ran. |
| `<suite>: unsuccessful or inconsistent report` | Follows any failed test. With no other line, the report's counts do not add up. |
| `<suite>: missing or invalid report` | No report, a crash, or a test file in an unexpected place. |
| `Load budget missed: <key>` | A number in `load-thresholds.json` was not met. |
| `Missing or invalid load metrics` | The ten numbers were not written correctly. |
| `Incomplete provider evidence. See summary.json` | `all` only. `provider_proofs.issues` in `summary.json` lists why. An `all` run prints it while any drill has no accepted proof. Keep the gate failed. |

A line ending `allowed skip` is not a failure.

## Safe to do

Run live drills only through the Staging drills workflow, in the protected
`staging` environment. If that environment is not set up, keep live drills frozen
and escalate. See [who runs live operations](README.md#who-runs-live-operations).

1. Reproduce `chaos` or `load` on your machine. They use simulated providers and
   need no credentials, and you see test names and stack traces. Use a shell that
   holds no live or staging settings. Actions runs them with
   `RAPT_LIVE_STAGING=1`, which names requirement tests `guarantee:`. A pass
   without it does not count.

   To reproduce Actions, set `RAPT_LIVE_STAGING=1` on these two commands only:

   ```sh
   d="$(mktemp -d)"; echo "$d"
   RAPT_LIVE_STAGING=1 CHAOS_EVIDENCE_DIR="$d" \
     npm run test:chaos -- --expect.requireAssertions
   RAPT_LIVE_STAGING=1 CHAOS_EVIDENCE_DIR="$d/load-reports" RAPT_LOAD_METRICS_FILE="$d/load-metrics.json" \
     npm run test:load -- --expect.requireAssertions
   ```

2. A failed scan uploads nothing. The log names the setting that matched, in
   plain or encoded form. For a failed `chaos` or `load` scan, look for a
   missing, unexpected or invalid file. Never print the value to look for it.
3. Run `chaos` and `load` again as often as you like. A `live` or `all` run that
   is interrupted, or fails in the provider or live step, can leave objects and
   witness versions under its `drills/<run-id>-<attempt>/`. No protected
   workflow lists or clears them yet, so leave them, note the prefix and
   escalate before you run `live` or `all` again. After an `all` run that was
   interrupted or failed in the provider step, also check that `/version.json`
   on the disposable project's domain shows `a`. If it does not, or you cannot
   read it, escalate. Do not promote by hand. A later `all` run restores `a`
   first.
4. Read the evidence in the artifact `staging-drills-<run-id>-<attempt>`, kept
   for 14 days. Start with `summary.json`.

## Never safe

- Changing a test, its evidence, a limit, an allow list or how the gate is run
  to get a green run.
- Running the live suite on your machine, or putting live or staging credentials
  there. Owner approval does not change this.
- Setting `RAPT_LIVE_STAGING=1` on `npm test`, on any command that includes
  `tests/storage/live/`, or for a whole shell session. It also turns on the live
  storage tests.
- Posting raw test reports or uploading evidence that the scan blocked.
- Cleaning up a run's objects by hand or with your own script, or cleaning a
  wider prefix than that run's.
- Running provider drills before the staging keys are confirmed to reach staging
  only, or before the Vercel token is confirmed limited to the disposable
  project.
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
- Each of the ten chaos files (not `-provider.json`) has
  `unresolved_guarantees` as the number 0.
- `provider_proofs` in `summary.json` has ten `accepted` and no `issues`.
- You read `load-metrics.json`. The summary still says
  `launch_load_target_proven: false`: the load is simulated and is not proof of
  launch capacity.
- You recorded the run URL, commit, attempt and suite.

A green single-suite run has `deployment_gate: false`. It helps diagnosis and
does not pass the gate.
