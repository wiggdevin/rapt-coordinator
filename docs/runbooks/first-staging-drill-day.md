# First staging drill day

For the first runs of the "Staging drills" workflow. The full rules are in
[Staging drills](../ops/STAGING-DRILLS.md). For a red step, use
[A failed staging drill](failed-staging-drill.md).

The simulated suite includes all ten drills. Drill 08 requires the pinned private
build and disposable PostgreSQL. Only `all` can supply provider evidence.
Earlier successful runs do not count for a later commit.

## 1. Before the first dispatch

- [ ] The `staging` environment exists (Settings, Environments) and only `main`
  may deploy to it. Set this up before the first run. A required reviewer holds
  every suite, `chaos` and `load` too.
- [ ] The storage settings under
  [Before dispatch](../ops/STAGING-DRILLS.md#before-dispatch) are set on the
  `staging` environment only. Check the extra provider settings for `all`,
  including the print sandbox and media bucket.
- [ ] The storage keys reach staging only. Check at each provider.
- [ ] The witness endpoint's host, region and bucket are checked by hand.
- [ ] You noted the commit under test:
  `gh api repos/{owner}/{repo}/commits/main --jq .sha`

The second, third and fourth checks matter for `live` and `all` only.

## 2. Dispatch

Run one at a time, from `main`, and wait for each to finish. A second queued run
cancels the one already queued. A dispatch from another branch skips the job
without an error.

| Order | Suite | What it tells you | Verification |
| --- | --- | --- | --- |
| 1 | `chaos` | The workflow and artifact upload work. Uses no secrets. | Check all ten files |
| 2 | `live` | The storage checks pass on the real staging providers. | Passed once, at `749ef44` |
| 3 | `load` | The simulated customer day. Uses no secrets. | Passes locally |
| 4 | `all` | The gate. Only this can count (section 3). | Require all proofs |

```sh
gh workflow run staging-drills.yml --ref main -f suite=chaos
gh run list --workflow staging-drills.yml --limit 3
gh run watch <run-id> --exit-status
```

If a `live` or `all` run fails in the live step or is interrupted, it can leave
objects under `drills/<run-id>-<attempt>/`. Do not clear them by hand. Escalate
before the next `live` or `all` run.

## 3. A green gate

`chaos` and `load` use simulated providers. A run counts only when the gate reports provider-backed evidence.
The provider step in an `all` run writes it, one proof per drill.

A green gate is an `all` run on `main` with every line true:

- [ ] The job is green.
- [ ] `summary.json`: `deployment_gate: true`, `success: true`,
  `ref: "refs/heads/main"`, `suite_requested: "all"`, and `commit_sha` is the
  commit you noted.
- [ ] `known_failures.count` and `retried.count` are 0.
- [ ] Each of `live`, `chaos` and `load` has `step: "success"`, `failed: 0` and
  `unhandled_errors: 0`. `skipped` is 2 for `load` (the burst tests) and 0 for
  the others.
- [ ] `passed` is 3 for `live`. For `chaos` and `load` it is the sum of
  `expected_passed` in [drill-manifest.json](../ops/drill-manifest.json):
  343 and 11 respectively.
- [ ] All ten chaos files (`drill-NN-<name>.json`, not `-provider.json`) have
  `unresolved_guarantees: 0`, and `provider_proofs` has ten `accepted` and no
  `issues`.
- [ ] `load-metrics.json` is within
  [load-thresholds.json](../ops/load-thresholds.json), and `ledger-metrics.json` within
  [ledger-thresholds.json](../ops/ledger-thresholds.json).

`launch_load_target_proven` stays `false`, because the load is simulated. A green
single suite shows `deployment_gate: false`: it helps diagnosis and is not the
gate.

## 4. Diagnosing failures

Read the error lines of the gate step, "Require coverage, evidence and load
budgets": `gh run view <run-id> --attempt <attempt> --log-failed`

A missing chaos file or private race is a failure. Only the two registered load
burst tests may print `allowed skip`.

A suite with failed tests also prints `test step did not succeed`,
`<path> failed` and `unsuccessful or inconsistent report`.

The workflow makes new checkpoint settings for each `live` and `all` run. Do not
add them to `staging` by hand.

While any drill has no accepted provider proof, `all` also prints
`Incomplete provider evidence. See summary.json`.

**Anything else is new.** That includes any failed test,
`unhandled error`, `retried`, `unexpected skip/todo`,
`marked as expected failure`, `Load budget missed`, any `live` failure, or
a red settings or sensitive-value step.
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
  in the provider or live storage step or was interrupted.
- What happens next and who does it.

Never copy secret values, bucket, account or endpoint names, raw test reports or
anything the sensitive-value check blocked.
