# Emergency rollback

Rolls the production shell back to an earlier deployment.

A shell rollback does not stop one edition or card from playing. For that, block
it where it is served (nothing on `main` does this), then record it on a healthy
ledger with `ledger.recordRestriction({ epoch, op_id, op_type, payload })`:
`WITHDRAW_COPY` with `{ copy_id }` for one card, or `WITHDRAW_EDITION` with
`{ edition_id }` for every buyer of that edition. Take `epoch` from
`reconstruct()`, use a new `op_id`, and check `witnessed: true` (confirm after
merge: PR 4). With PR 4, if only Witness B is down, `reconstruct()` fails but the
call still writes Log A and returns `witnessed: false`. First check Log A against
your last record, use that record's `epoch` (never guess higher), and call again
with the same `op_id` once B is back.

## How you notice

A bad release is live: the player or shop fails, or serves something it must not.
Nothing in this repository detects that.

A publication that threw
`... withdrawn concurrently during COMMIT; never LIVE_VERIFIED.` has still left
the new shell live, with no lease held. (With PR 4 the pointer is activated too:
confirm after merge: PR 4.) Check at once that the edition is blocked where it is
served. If the release must come down, use case B.

## First: is a lease held?

**Confirm after merge: PR 4.** Call `coordinator.readLease()` against the real
lease store. A `null` from a fresh in-memory store proves nothing. If you cannot
read the real lease, do not use the console or CLI.

- **A lease is held:** case A.
- **`null`:** case B. The library cannot roll back a release that finished.
  `recoverOrEmergencyRollback` throws
  `No active external shell lease found to recover`.

## Choose the target

- Pick one from the live release approval's `pre_signed_rollback_targets`. The
  code does not check this. If none works, get the owner's go-ahead for another.
- It must have served production before.
- Check `min_shell_version` for **every** active edition, from
  `reconstruct().editions`. Compare by hand any version with two hyphens, a `+`
  or a leading `v`, because the built-in comparison gets those wrong. A leading
  `v` can let an older shell pass.

## Case A: a lease is held

Check all of these first:

- The old publisher process is stopped. Revoking its token does not stop its
  ledger writes, and racing it can break the ledger for good.
- `reconstruct()` succeeds **and** both
  [checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile)
  pass. The takeover reconciles and writes, and checks none of this.
- Witness B answers reliably. One miss at the wrong moment wedges the lease.
- The owner has revoked the old Vercel token and made a new one. The code does
  not do this.
- `getSettlementInfo` works with the new token. `HttpVercelApiClient` sends no
  team ID, and this is untested against a team project.
- The leased Vercel request has settled. If Vercel never got it, this takeover
  cannot run: see [stuck shell lease](stuck-shell-lease.md).
- You know whether the primary database is up.

Then call:

```ts
await coordinator.recoverOrEmergencyRollback({
  newHolderId,
  newTokenId,
  newToken,
  rollbackTargetDeploymentId,
  rollbackTargetShellVersion,
  activeEditionMinShellVersions, // every active edition. An empty list checks nothing.
  primaryDbRecovered,            // see below
  primary,                       // a real adapter, only when the primary is up
  pollIntervalMs: 5_000,
  retryBackoffMs: 5_000,
});
```

The default waits are 250 ms, too short for a real rollback. The values above are
a suggestion and are untested against Vercel. They give about 45 seconds of
polling. The number of polls (10) and retries (5) cannot be changed here.

- **Primary down:** `primaryDbRecovered: false`, no `primary`, and a ledger built
  **without** `primaryHook`. With the hook, the epoch step fails after the lease
  was already rewritten, and the lease wedges.
- **Primary up:** `primaryDbRecovered: true` and a real `primary` adapter. Never
  pass `primaryPointerActivatedAndApprovalConsumed: true` without an adapter. The
  code trusts it, skips the real check and leaves pointers unreverted.

Do not kill the run. On `main` the reconcile step re-reads the log many times and
can take very long on a large ledger. (PR 4 changes this. Confirm after merge:
PR 4.)

| Result | Meaning and next step |
| --- | --- |
| `status: "rolled_back"` | Done. Confirm below. |
| `status: "blocked_pending_primary_activation"` | A `COMMIT` exists, so the release must go forward first. Follow [a COMMIT the primary has not activated](stuck-shell-lease.md#a-commit-the-primary-has-not-activated). Then rebuild the minimum-version list from `reconstruct().editions` and run again. That run rolls the shell back. |
| `IncompatibleShellError` | The shell did not change and the lease is still held, so nothing can be published. Pick a newer target. If none fits, withdraw the edition and run again without its version. To fix forward you must first do the [manual release](stuck-shell-lease.md#manual-release-last-resort). |
| `did not settle` or `stale threshold` **before** the rollback was sent | The old request never settled. See [stuck shell lease](stuck-shell-lease.md). |
| Any settlement, network or token error **after** the rollback was sent | Vercel may still be running it. **Do not run again.** Read `getSettlementInfo` for a `rollback` to your target. The last request may still be the old `promote`, which says nothing about your rollback. `succeeded`: [manual release](stuck-shell-lease.md#manual-release-last-resort). `failed` or `skipped`: run again. Still pending or absent after three minutes: freeze and check the console. If Vercel never got it, use the next row's steps. |
| `EPOCH_INCREMENT to N was NOT confirmed ...`, repeated 409, `Vercel ROLLBACK rejected`, or a hook or pointer-revert error, once `readLease()` shows the new `ROLLBACK` intent | The lease holds a rollback that Vercel never received. Running again cannot finish it. Freeze, verify by hand, then use the manual release. (With PR 4 this also covers `StorageUnavailableError`: confirm after merge: PR 4.) |
| `COMMIT not confirmed for this pointer. Lease retained.` (confirm after merge: PR 4) | Nothing was sent to Vercel. If `pendingLogACommits` holds the `op_id`, fix Witness B and run again. If `withdrawnEditions` has the edition, it will refuse every time: follow [a COMMIT the primary has not activated](stuck-shell-lease.md#a-commit-the-primary-has-not-activated), then the manual release. Otherwise escalate. |
| Another error, and `readLease()` shows the same `intent_id` as before the call | Nothing was sent. Fix the cause and run again. For `Stale epoch`, see Afterwards. |
| `Vercel rollback did not succeed (outcome=failed ...)` or `skipped` | Vercel ran it and it failed. Fix the cause and run again. |

## Case B: no lease held

The owner rolls back by hand.

1. Stop the publisher, so it cannot promote over your rollback.
2. [Choose the target](#choose-the-target).
3. Revert the edition pointers in the primary first. The spec order for a
   rollback is pointers, then shell.
4. Use [Vercel Instant Rollback](https://vercel.com/docs/instant-rollback): the
   console, `vercel rollback <deployment>`, or
   `POST /v1/projects/{id}/rollback/{deploymentId}`. Going back further than the
   previous production deployment needs a Pro or Enterprise plan.
5. After a rollback, Vercel stops assigning production domains automatically
   until a deployment is promoted. The next publication promotes one.
6. Deny proposed approvals. An approved one cannot be cancelled: keep the
   publisher stopped until it expires, at most 4 hours (confirm after merge:
   `rapt-private` PR 4).

## Afterwards

- A case A rollback raises the ledger epoch. Issue new approvals. A publication
  with an older one **promotes the shell first** and only then fails with
  `Stale epoch`, leaving a held lease.
- **Do not run the takeover on that lease.** It throws `Stale epoch` too, and if
  the approval is two or more epochs behind, a second run wedges the lease. Roll
  production back by hand to `prev_deployment_id`, then use the
  [manual release](stuck-shell-lease.md#manual-release-last-resort).
- If you ran with the primary down, no pointer was reverted and the lease is now
  free. Stop publishing and keep pointers frozen until the primary is back and
  you have reverted them.
- The ledger still records the rolled-back edition pointer. Do not rebuild the
  primary from `reconstruct().editions` without checking it.

## Never safe

- Promoting a previously promoted deployment again as a way to roll back.
- Running a takeover while the original publisher may be alive.
- Passing an empty or partial list of minimum shell versions.
- Using the console or CLI while a lease is held, except as part of the
  [manual release](stuck-shell-lease.md#manual-release-last-resort).
- Running the takeover again to "make sure". Each run that gets far enough raises
  the epoch and sends another rollback.

## Confirm recovery

- Vercel production is the target. The last alias request is a `rollback` with
  status `succeeded`.
- Case A: the call returned `rolled_back`, `readLease()` is `null`, and
  `reconstruct()` succeeds with `epoch` at least `newEpoch`. If you finished with
  the manual release, check its list instead.
- Primary pointers match the live shell.
- Scan real cards: active, personalized, legacy and withdrawn. Withdrawn cards
  stay blocked.

Code: `src/coordinator/vercel.ts`. Spec: §§2.1, 2.2 and 6.
