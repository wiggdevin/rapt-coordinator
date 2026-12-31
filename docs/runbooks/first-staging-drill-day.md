# First staging drill day

For the first runs of the "Staging drills" workflow. The full rules are in
[Staging drills](../ops/STAGING-DRILLS.md). For a red step, use
[A failed staging drill](failed-staging-drill.md).

Checked on 2026-12-31 against `main` `ef5476e`, PR 7 `b1a0174` and PR 9
`9df9aad`. The red output below comes from running the simulated suites locally.
No live suite was run and nothing was dispatched.

**Expect red today.** Only a `live` run can pass. `chaos`, `load` and `all` stay
red until PR 7 merges and its unmet guarantees are fixed (confirm after merge:
PR 7). Once #9 lands, `live` turns red too (section 4).

## 1. Before the first dispatch

- [ ] The `staging` environment exists (Settings, Environments) and only `main`
  may deploy to it. A run that names a missing environment creates one with no
  protection rules and no secrets. A required reviewer holds every suite,
  `chaos` and `load` too.
- [ ] The variable and nine secrets under
  [Before dispatch](../ops/STAGING-DRILLS.md#before-dispatch) are set on the
  `staging` environment only. Identifiers are secrets, not variables.
- [ ] The storage keys reach staging only. Check at each provider. A bucket
  name suffix does not prove it.
- [ ] The witness endpoint's host, region and bucket are checked by hand. No
  guard checks where it points.
- [ ] You noted the commit under test:
  `gh api repos/{owner}/{repo}/commits/main --jq .sha`

The second, third and fourth checks matter for `live` and `all` only.

## 2. Dispatch

Run one at a time, from `main`, and wait for each to finish. A second queued run
cancels the one already queued. A dispatch from another branch skips the job
without an error.

| Order | Suite | What it tells you | Today |
| --- | --- | --- | --- |
| 1 | `chaos` | The workflow and artifact upload work. Uses no secrets. | Red |
| 2 | `live` | The storage checks pass on the real staging providers. | Can pass until #9 lands |
| 3 | `load` | The simulated customer day. Uses no secrets. | Red |
| 4 | `all` | The gate. Only this counts. | Red |

```sh
gh workflow run staging-drills.yml --ref main -f suite=chaos
gh run list --workflow staging-drills.yml --limit 3
gh run watch <run-id>
```

If a `live` or `all` run fails in the live step or is interrupted, it can leave
objects under `drills/<run-id>-<attempt>/`. Do not clear them by hand. Escalate
before the next `live` or `all` run.

## 3. A green gate

An `all` run on `main` with every line true:

- [ ] The job is green.
- [ ] `summary.json`: `deployment_gate: true`, `success: true`,
  `ref: "refs/heads/main"`, `suite_requested: "all"`, and `commit_sha` is the
  commit you noted.
- [ ] `known_failures.count` and `retried.count` are 0.
- [ ] Each of `live`, `chaos` and `load` has `step: "success"`, `failed: 0` and
  `unhandled_errors: 0`. `skipped` is 2 for `load` (the burst tests) and 0 for
  the others.
- [ ] `passed` is 2 for `live`. For `chaos` and `load` it is the sum of
  `expected_passed` in [drill-manifest.json](../ops/drill-manifest.json):
  319 and 7 on `main` today, 339 and 11 once PR 7 merges.
- [ ] All ten `drill-NN-*.json` files have `unresolved_guarantees: 0`.
- [ ] `load-metrics.json` is within
  [load-thresholds.json](../ops/load-thresholds.json).

`launch_load_target_proven` stays `false`, because the load is simulated. A green
single suite shows `deployment_gate: false`: it helps diagnosis and is not the
gate.

## 4. The red you should expect

Read the error lines of the gate step, "Require coverage, evidence and load
budgets": `gh run view <run-id> --log-failed`

| `main` holds | `chaos` and `load` print |
| --- | --- |
| No PR 7 | `Missing <path>` for every drill and load file, and `no tests found (or all skipped)`. `load` adds `Missing or invalid load metrics`. The test steps themselves pass. |
| PR 7 (confirm after merge: PR 7) | The 14 failed tests below, and `expected N passes, got M` for drills 1, 2, 4 and `findings`. |

The 14 are all guarantees that `src/` does not meet. PR 7's description says what
each needs.

| File | Failed test numbers | Also prints |
| --- | --- | --- |
| `drill-01-vercel-settlement` | 8, 9, 57 | `unresolved_guarantees must be numeric zero` |
| `drill-02-wal-takeover-crash` | 23, 26, 30, 31, 33 | the same |
| `drill-04-ops-offline-litmus` | 12, 21, 26, 27 | the same |
| `load/findings` | 5, 6 | |

A suite with failed tests also prints `test step did not succeed`,
`<path> failed` and `unsuccessful or inconsistent report`.

**Once #9 lands** there is more red:

- `live` and `all` print `tests/storage/live/staging.test.ts test #1 failed` and
  `test #2 failed`. `staging` then needs `WAL_CHECKPOINT_LEDGER_ID` and
  `WAL_CHECKPOINT_PUBLIC_KEY_PEM`, and the workflow passes neither. The workflow
  needs a change.
- Unless PR 7's imports are updated, `drill-10` test 4 and `load/findings` test 3
  fail too, with their count lines. #9 moves a test cipher that PR 7 imports.

**Anything else is new.** That includes another file or test number,
`unhandled error`, `retried`, `unexpected skip/todo`,
`marked as expected failure`, `Load budget missed`, any other `live` failure, or
a red settings or sensitive-value step. Test numbers move when the tests change.
Never loosen the manifest, the skip list or the thresholds to get green.

## 5. Copy into the status file

Do this for every run, in the Lead's status file. The artifact is deleted after
14 days. A run that is interrupted, or fails the settings check or the
sensitive-value check, has no artifact.

```sh
gh run download <run-id> -n staging-drills-<run-id>-<attempt> -D <new-empty-dir>
jq '{commit_sha, ref, suite_requested, deployment_gate, success,
  known_failures: .known_failures.count, retried: .retried.count, suites}' \
  <new-empty-dir>/summary.json
```

- Date and time (UTC), run URL, attempt, job colour, artifact name and expiry.
- The `jq` output.
- The gate step's error lines, or the name of the other step that failed.
- For `load` and `all`: the ten numbers in `load-metrics.json`, if the artifact
  has it, marked "simulated, not launch proof".
- A leftover `drills/<run-id>-<attempt>/` prefix, if a `live` or `all` run failed
  in the live step or was interrupted.
- What happens next and who does it.

Never copy secret values, bucket, account or endpoint names, raw test reports or
anything the sensitive-value check blocked.
