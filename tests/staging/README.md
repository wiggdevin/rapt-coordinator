# Provider drills

Run `node_modules/.bin/vitest run tests/staging` locally. The test starts a
loopback fake S3 server, compiles the runner, and uses the same fake from
both processes. It supplies synthetic settings only. No live credentials
or persistent signing keys are needed.

On main, the staging workflow runs these checks for `providers` and `all`.
The protected environment supplies the same storage targets as `live`.
The guard runs before any request. Each drill has its own directory below
`drills/<run-id>-<attempt>/providers/`.

| Drill | Guarantee checked against R2 and B2 |
| --- | --- |
| 01 | Confirm the served version after alias settlement, freeze on repeated conflicts and restore a through the coordinator. |
| 02 | Exit the writer immediately after a successful decision PUT. Recover a single witnessed COMMIT, witness the takeover epoch and reject the previous holder’s late COMMIT. |
| 06 | Lose the response to an ABORT witness write. Advance the witness and verify the copy remains withdrawn on cold replay. |
| 07 | Remove a witnessed restriction. Verify that reconstruction detects the missing tail and the durable audit fence blocks a new grant. |

The parent reserves time and requests for cleanup, including exact B2
version deletes. It verifies both inventories are empty on success and
failure. The printed totals include child requests, retries and cleanup.
Proof counts cover each drill before cleanup. A cleanup failure fails the
step and withholds proof. If the runner itself is interrupted, check both
stores under that attempt's provider prefix for leftovers.

Only `providers` writes a standalone diagnostic summary, always with
`deployment_gate: false`. The `all` gate requires the provider evidence
validator and proofs from all ten drills. These checks cannot authorize a
deployment. See [Staging drills](../../docs/ops/STAGING-DRILLS.md).
