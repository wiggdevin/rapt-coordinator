# First staging drill day

For the first runs of the "Staging drills" workflow. The full rules are in
[Staging drills](../ops/STAGING-DRILLS.md). For a red step, use
[A failed staging drill](failed-staging-drill.md).

Checked on 2026-12-31 against `main` `7df7d2d`. The PR 7 rows in section 4 come
from PR 7 `d7afeb1` on `main` `2e1e823`. The red output below comes from running
the simulated suites locally.

**Expect red today** from `chaos`, `load` and `all`. `live` passed once on
`main`, at `749ef44`. That is not proof for a later commit.
`chaos` and `load` wait for PR 7, and some of its tests still fail (section 4).
`all` needs both, plus a provider step that does not exist yet.

## 1. Before the first dispatch

- [ ] The `staging` environment exists (Settings, Environments) and only `main`
  may deploy to it. Set this up before the first run. A required reviewer holds
  every suite, `chaos` and `load` too.
- [ ] The variable and nine secrets under
  [Before dispatch](../ops/STAGING-DRILLS.md#before-dispatch) are set on the
  `staging` environment only. Identifiers are secrets, not variables.
- [ ] The storage keys reach staging only. Check at each provider.
- [ ] The witness endpoint's host, region and bucket are checked by hand.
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
| 2 | `live` | The storage checks pass on the real staging providers. | Passed once, at `749ef44` |
| 3 | `load` | The simulated customer day. Uses no secrets. | Red |
| 4 | `all` | The gate. Only this can count (section 3). | Red |

```sh
gh workflow run staging-drills.yml --ref main -f suite=chaos
gh run list --workflow staging-drills.yml --limit 3
gh run watch <run-id> --exit-status
```

If a `live` or `all` run fails in the live step or is interrupted, it can leave
objects under `drills/<run-id>-<attempt>/`. Do not clear them by hand. Escalate
before the next `live` or `all` run.

## 3. A green gate

**A green run is not yet a staging drill.** `chaos` and `load` run on in-memory
stores today. A run counts only when the gate reports provider-backed evidence.
The gate now requires it, but no provider step exists yet.

A green gate is an `all` run on `main` with every line true:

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
  319 and 7 on `main` today, 352 and 11 once PR 7 merges.
- [ ] All ten chaos files (`drill-NN-<name>.json`, not `-provider.json`) have
  `unresolved_guarantees: 0`, and `provider_proofs` has ten `accepted` and no
  `issues`.
- [ ] `load-metrics.json` is within
  [load-thresholds.json](../ops/load-thresholds.json).

`launch_load_target_proven` stays `false`, because the load is simulated. A green
single suite shows `deployment_gate: false`: it helps diagnosis and is not the
gate.

## 4. The red you should expect

Read the error lines of the gate step, "Require coverage, evidence and load
budgets": `gh run view <run-id> --attempt <attempt> --log-failed`

| `main` holds | `chaos` and `load` print |
| --- | --- |
| No PR 7 | `Missing <path>` for every drill and load file, and `no tests found (or all skipped)`. `load` adds `Missing or invalid load metrics`. The test steps themselves pass. |
| PR 7 (confirm after merge: PR 7) | Treat every failed test as new and escalate it. |

The list below is from older code (PR 7 `d7afeb1`). Do not take it as proof
that a failure is expected:

| File | Failed test numbers | Also prints |
| --- | --- | --- |
| `drill-01-vercel-settlement` | 8, 9, 57 | `unresolved_guarantees must be numeric zero` |
| `drill-02-wal-takeover-crash` | 28, 31, 35, 36, 38 | the same |
| `drill-04-ops-offline-litmus` | 13, 22, 27, 28 | the same |
| `load/findings` | 5, 6 | |

A suite with failed tests also prints `test step did not succeed`,
`<path> failed` and `unsuccessful or inconsistent report`.

The workflow makes new checkpoint settings for each `live` and `all` run. Do not
add them to `staging` by hand.

Until the provider step exists, `all` also prints
`Incomplete provider evidence. See summary.json`.

**Anything else is new.** That includes another file or test number,
`unhandled error`, `retried`, `unexpected skip/todo`,
`marked as expected failure`, `Load budget missed`, any `live` failure, or
a red settings or sensitive-value step. Test numbers move when the tests change.
Never loosen the manifest, the skip list or the thresholds to get green.

## 5. Copy into the status file

Do this for every run, in the Lead's status file. The artifact is deleted after
14 days. A skipped job, an interrupted run and a failure in setup, the settings
check or the sensitive-value check leave none. Record "no artifact" and why, and
skip the download.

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
