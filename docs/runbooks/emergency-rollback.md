# Emergency rollback

Rolls the production shell back to an earlier deployment. A shell rollback does
not stop one edition or card from playing: [block that first](#block-first).

## How you notice

A bad release is live: the player or shop fails, or serves something it must not.
Do not wait for an alert.

If a publication threw
`... withdrawn concurrently during COMMIT; never LIVE_VERIFIED.`, assume that
the new release is live, whatever the message says. Check the pointer, the
approval and the lease, and check at once that the edition is blocked where it
is served. Rolling that release back is a separate mutation: see
[no lease held](#no-lease-held).

If a publication threw `Lease changed before rollback`, it did not finish
undoing its own release. Assume that the new release is still live. Read the
lease, and check at once that the edition is blocked where it is served.

## Safe to do

No protected workflow for this exists yet, so keep production rollback and
publishing frozen and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

### Block first

Do this before you investigate.

1. At once, deny playback, printing, media access and new grants for every
   affected edition or card. If you cannot tell what is affected, fail closed for
   that whole scope.
2. Keep incoming withdrawals, deletion requests, refunds and disputes durably in
   the isolated service. Do not acknowledge one as durable until it is stored.
3. Stop the publisher and confirm it is gone, so it cannot promote. Do this
   even when its token is already revoked. Never race it.
4. If you suspect ledger damage, freeze every ledger writer too.
5. No protected workflow does this blocking yet. Escalate at once and name the
   scope to block.

The blocking operation must also record on a healthy ledger each card or edition
that must stay withdrawn, including for a refund or dispute. A precautionary
block for a bad release is not a withdrawal: hold it in the service and write
nothing to the ledger for it. This is a requirement on a tool that does not
exist yet:

- `ledger.recordRestriction({ epoch, op_id, op_type, payload })`, with
  `WITHDRAW_COPY` and `{ copy_id }` for one card, or `WITHDRAW_EDITION` and
  `{ edition_id }` for every buyer of that edition.
- Take `epoch` from `reconstruct()` and use a new `op_id`. Require
  `witnessed: true`, and verify separately that the primary finalized it. Retry
  with the same `op_id` and payload.

A call that returns `witnessed: false` is not done, and it may still have
written Log A. If only Witness B is down, expect that result, and expect
`reconstruct()` to fail. An older matching head establishes only the prefix it
recorded. If erasure is suspected, the latest verified height is unknown, or
the entries since then cannot be accounted for, do not append or reconcile.
Keep the block and its durable retry record. Write to the ledger again only
after the intact authoritative history is established, with the current
verified epoch and the original `op_id`. To finalize the primary, repeat the
same `recordRestriction` call, also after a reconcile.

### Approvals

- No protected workflow denies or withdraws an approval yet. Escalate.
- **Never withdraw an approval that an existing `COMMIT` needs.** Completing that
  publication consumes it. If you cannot tell, leave it and escalate.
- Where withdrawal is not available, keep the publisher stopped until the
  approval expires, at most 4 hours.

### Is a lease held?

Reading the real lease is a live read, and no protected workflow does it yet. The
planned route is the read-only operator CLI in PR #10, which is not available
yet. See [inspecting the ledger](README.md#inspecting-the-ledger). A `null` from a
fresh in-memory store proves nothing.

- **A lease is held:** [the takeover](#lease-held-the-takeover).
- **`null`:** [no lease held](#no-lease-held).
  `recoverOrEmergencyRollback` throws
  `No active external shell lease found to recover`. A `null` also follows a
  rollback whose pointer revert is still waiting: see [afterwards](#afterwards).

### Choose the target

- Require a target covered by valid signed authorization: a
  `pre_signed_rollback_targets` entry of a signed release approval. If none is
  compatible, obtain a new valid authorization. Before the call,
  check the signature and the list.
- It must have served production before. Going back further than the previous
  production deployment needs a Vercel Pro or Enterprise plan.
- Establish the complete set of active editions from verified ledger and primary
  evidence, including changes made during reconciliation.
  Use both sources, never one alone.
- Before the call, check every part of the compatibility envelope of each
  active edition, and compare versions by SemVer 2.0. A target or minimum
  version that is not valid SemVer 2.0 counts as uncertain.
- If any required version or edition is uncertain, freeze. **A withdrawal is
  never a rollback step.**

### Lease held: the takeover

No protected workflow runs this yet: keep frozen and escalate. What follows is
the requirement on that operation. All of these come before the call:

- The old publisher is stopped. The Lead or the owner has deleted its Vercel
  token [by hand](README.md#revoking-a-secret-by-hand), and the old token is
  proven refused. Its saved value is kept until then. The new token goes only
  into the protected environment. It is never stored on an operator machine or put in a
  file, command, ticket or chat. If that cannot be done, keep frozen and
  escalate.
- A fresh `reconstruct()` succeeds and both
  [checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile) pass.
  For a signed ledger, a full `audit()` from a fresh reader also passes. The
  takeover reconciles and writes, so finish these checks, and compare with your
  last record, before the call.
- Any failed witness read, write or read-back stops the operation. Before the
  call, Witness B answers several reads in a row quickly and with no failure. If
  not, do not start.
- `getSettlementInfo` works with the new token, proven on the production
  project itself. If it does not, keep frozen and escalate.
- The leased request has
  [positively settled](stuck-shell-lease.md#what-a-protected-inspection-must-show).
  If delivery cannot be established, keep the lease and escalate.
- For a `COMMIT`,
  [complete it](stuck-shell-lease.md#a-commit-the-primary-has-not-activated)
  first. For an absent decision on a `PROMOTE`, seal and verify the `ABORT`. A
  successful `ROLLBACK` recovered to the same target needs no new `ABORT` or
  epoch increment. See
  [inspection](stuck-shell-lease.md#what-a-protected-inspection-must-show). On
  `invalid` or `superseded`, keep the lease and escalate.
- The ledger epoch is not above `intent.expected_epoch`. If it is, see
  `Stale epoch` under [afterwards](#afterwards).
- The target passed [choose the target](#choose-the-target).
- You know whether the primary database is up.

The call is `coordinator.recoverOrEmergencyRollback`:

| Argument | Requirement |
| --- | --- |
| `newHolderId`, `newTokenId`, `newToken` | The new holder and its new token, injected in the protected environment. |
| `rollbackTargetDeploymentId`, `rollbackTargetShellVersion` | The chosen target. |
| `activeEditionMinShellVersions` | Every active edition, each with its minimum shell version. |
| `primaryDbRecovered`, `primary` | Primary down: `false`, no `primary`, and a ledger built **without** `primaryHook`. Primary up: `true` and a real adapter. |
| `primaryPointerActivatedAndApprovalConsumed` | Only what a real adapter has confirmed. |
| `pollIntervalMs`, `retryBackoffMs` | Pass 5000 for each. This value is untested against Vercel. |

Do not cancel a run in progress. It can take long. Do not take a successful run
as a check of the whole ledger. A signed ledger still needs a full `audit()`.

A lease left by [the standalone call](#the-standalone-call) has
`dispatch.context.kind` `emergency`. Pass its `intent.target_deployment_id` and
`dispatch.context.shell_version` as the target. On such a lease the takeover
sends no rollback. It releases the lease or throws. Some of these leases need no
settled request: see [find your row](stuck-shell-lease.md#find-your-row).


| Result | Meaning and next step |
| --- | --- |
| `status: "rolled_back"` | Rolled back. With `pointersPending: true`, primary pointers are not reverted yet: see [afterwards](#afterwards). [Confirm](#confirm-recovery). |
| `status: "released_unsent"` or `"released_refused"` | Only on a lease left by the standalone call. Its rollback was never sent, or Vercel refused or failed it. The lease is now released. Confirm that production is unchanged. Check primary pointers, which may already be reverted. Keep the blocks on and escalate. A new try needs a new authorization. |
| `status: "blocked_pending_primary_activation"` | A `COMMIT` exists and the primary has not confirmed it. Nothing was rolled back. The lease now carries the new holder and token. [Complete the COMMIT](stuck-shell-lease.md#a-commit-the-primary-has-not-activated). Then choose the target again from a new edition set. A rollback after that is a separate authorized run. |
| `IncompatibleShellError` | The shell did not change and the lease is still held, so nothing can be published. Use a newer target with valid signed authorization, or obtain one. If none fits, keep frozen and escalate. A rollback never includes a withdrawal. On a lease left by the standalone call, its rollback had already succeeded and the takeover accepts no other target: keep the lease and escalate. |
| `did not settle` or `stale threshold` **before** the rollback was sent | The old request has not settled. That does not prove it was never sent. Keep the lease and escalate: [stuck shell lease](stuck-shell-lease.md). |
| `COMMIT not confirmed for this pointer. Lease retained.` | The run stopped before any rollback. The `COMMIT`'s witness, approval or pointer could not be confirmed. Do not put it down to a withdrawal. If `pendingLogACommits` holds the `op_id`, Witness B must be restored and the `COMMIT` witnessed before another run. Otherwise it is an evidence failure: freeze and escalate. |
| `COMMIT raced the epoch fence. Original lease retained.` | Nothing was rolled back. A `COMMIT` exists and must go forward. Keep the lease, keep frozen and escalate: [a COMMIT the primary has not activated](stuck-shell-lease.md#a-commit-the-primary-has-not-activated). Do not run again. |
| Another error, and `readLease()` shows the same `intent_id` as before the call, for example `EPOCH_INCREMENT to N was NOT confirmed by Witness B ...` | This run sent no rollback. It may still have written to the ledger and put the new holder and token on the lease. Find the cause before another run. If the ledger epoch is now above `intent.expected_epoch`, do not run again: escalate. For `Stale epoch`, see [afterwards](#afterwards). |
| Any error once `readLease()` shows the new `ROLLBACK` intent, for example repeated 409, `Vercel ROLLBACK rejected (status)`, or a settlement, network, token, storage or pointer-revert error | **Do not run again on the error.** It does not say whether Vercel got the request. Read the lease again and query settlement for a [matching](stuck-shell-lease.md#what-a-protected-inspection-must-show) `rollback` to your target. The last request may still be the old `promote`. Succeeded, and production on the target: a new run to that same target, after every check above, releases the lease and sends no second rollback. `failed` or `skipped`, and production unchanged: a new run is allowed. Pending, absent or disagreeing: keep the lease and escalate for human verification. |
| `Vercel rollback did not succeed (outcome=failed ...)` or `skipped` | Vercel ran it and it failed. Confirm that production is unchanged and fix the cause before another run. |
| `Emergency rollback not confirmed on the requested target. Lease retained.` | The lease is from the standalone call. The target must be its `intent.target_deployment_id`. If it already was, keep the lease and escalate. |
| `Primary pointer reconciliation required` | A pointer revert is still waiting and this call has no `primary`. See [afterwards](#afterwards). |
| `Lease changed before rollback` | Another run changed or released the lease, so this run stopped. Do not run again. Confirm that no other publisher or rollback is alive, read the lease and production, and escalate. |

### No lease held

**A missing lease never establishes that a publication is safe to undo.**

1. Find the publication intent and operation ID in the publisher's records.
2. Inspect the actual decision and witness evidence.
3. An existing `COMMIT` must go forward: activation and approval consumption,
   with every withdrawal block kept. If this cannot be proved or completed, freeze
   publishing and rollback. A missing or unconfirmed pointer is an evidence
   failure. With the primary down, a `LIVE_VERIFIED` result for that publication
   in the publisher's records proves the activation and the consumption.
4. After that, a rollback is a separate authorized mutation through the
   serialized coordinator.

Step 4 is [the standalone call](#the-standalone-call). No protected workflow
runs it yet. Keep the blocks on, keep production and publishing frozen and
escalate. Do not roll back from the Vercel console, CLI or API.

### The standalone call

The call is `coordinator.standaloneEmergencyRollback`. It rolls back when no
lease is held, with the primary up or down. What follows is the requirement on
the operation that runs it. All of these come before the call:

- Steps 1 to 3 above are done, and the old publisher is confirmed gone.
- The `reconstruct()`, `audit()`, Witness B and token checks of
  [the takeover](#lease-held-the-takeover) pass.
- The target passed [choose the target](#choose-the-target). The call also needs
  the authorization below, even for a pre-signed target.
- The coordinator is built with `verifyEmergencyAuthorization`. The call refuses
  without it.
- Nothing else promotes or rolls back during the run.

The signed authorization has these fields and no others:

| Field | Must be |
| --- | --- |
| `project_id` | The coordinator's project. |
| `source_deployment_id` | The deployment in production now. It differs from the target. |
| `target_deployment_id`, `target_shell_version` | The chosen target, equal to `rollbackTargetDeploymentId` and `rollbackTargetShellVersion`. The version is full SemVer 2.0. |
| `expected_epoch` | `epoch` from a fresh `reconstruct()`. |
| `lease_generation` | One more than `generation` in the released shell lease record, or 1 if there never was a lease. The protected operation reads it. |
| `primary_available` | Equal to `primaryDbRecovered`: `false` with the primary down. |
| `expires_at` | A UTC time that will not pass before the rollback request is sent. |
| `nonce`, `signature` | A new value, and a signature that the verifier accepts. |

The call takes `authorization` and the arguments of the takeover, with
`holderId`, `tokenId` and `token` in place of the three `new` ones.

Do not cancel a run in progress. After any error, read the lease and production.
With the primary up, pointers are reverted before the rollback is sent, so check
them too. If they do not match the live shell, keep the blocks on and escalate.
Once a run has taken the lease, its authorization is used up. If this run left a
lease held, do not run the call again, whatever the error. Confirm that the run
is gone, then use [the takeover](#lease-held-the-takeover) on that lease.

| Result or error | Meaning and next step |
| --- | --- |
| `status: "rolled_back"` | Rolled back. With `pointersPending: true`, see [afterwards](#afterwards). [Confirm](#confirm-recovery). |
| `Invalid emergency authorization`, `Missing, expired or mismatched emergency authorization` or `Emergency authorization has a mismatched lease generation` | No rollback was sent. Compare every field with the arguments and the live state, then get a new authorization. Never edit a signed one. |
| `Shell lease held` | Another run holds the lease. Confirm that its holder is gone, then use [the takeover](#lease-held-the-takeover). |
| `Primary pointer reconciliation required` | An earlier pointer revert is still waiting, so no second rollback runs with the primary down. Escalate: [afterwards](#afterwards). |
| `Emergency ledger baseline is not confirmed` | The ledger is not at `expected_epoch`, or has an entry that is not witnessed or a decision that is not sequenced. No rollback was sent. Keep frozen and escalate. |
| `Primary activation unconfirmed` | The primary does not confirm a published edition. No rollback was sent. A `COMMIT` must go forward first: escalate. |
| `IncompatibleShellError` | A minimum version, yours or the ledger's, is newer than the target or is not full SemVer 2.0. No lease was taken, so no lease stops publishing: keep it frozen. Use a target that fits, with a new authorization, or escalate. |
| `Emergency baseline is not confirmed` or `Emergency baseline changed` | Production or the last Vercel request is not what the run requires, or a request is still running. Stop. Find out who changed it before you get a new authorization. |
| Another error | If no lease is held and production has not moved, nothing was rolled back: find the cause, then get a new authorization. If production has moved, escalate. |

### Afterwards

- A rollback raises the ledger epoch, and a failed run may have raised it. Issue
  new approvals. **Never publish with an older one.**
- **If a publication fails with `Stale epoch` or `SupersededByEpochError`,**
  check which deployment is live and do not run the takeover on its lease. Also
  do not run it when the ledger epoch is above `intent.expected_epoch`. Keep
  production and publishing frozen and escalate.
- After a rollback, Vercel stops assigning production domains automatically until
  a deployment is promoted. The next publication promotes one.
- A `rolled_back` result with the primary down carries `pointersPending: true`:
  primary pointers are not reverted yet. Keep publishing and pointers frozen. Do
  not take a missing lease as clearance. When the primary is back, a protected
  operation must call `recoverOrEmergencyRollback` with
  `primaryDbRecovered: true` and a real `primary`, only while `readLease()` is
  `null` and no publisher or rollback is running. It reverts the pointers, then
  throws `No active external shell lease found to recover`, which is expected
  here. Then verify every pointer. On any other error, take the revert as still
  waiting. No protected workflow does this yet: escalate.
- Do not rebuild the primary from the ledger alone. Check every pointer against
  the live shell.

## Never safe

- Promoting a previously promoted deployment again as a way to roll back.
- Promoting or rolling back by hand from the Vercel console, CLI or API.
- Running a takeover while the original publisher may be alive.
- Starting a takeover before the full set of active editions is established.
- Withdrawing an edition as a rollback step.
- Treating a missing lease or a withdrawal as proof that a publication can be
  undone.
- Running the takeover again to "make sure".
- Doing with the standalone call what this list forbids for a takeover.
- Resending, changing production or releasing the lease on elapsed time, an
  absent job or an error alone.
- Writing to the ledger while erasure is suspected or the latest verified height
  is unknown.
- Running a takeover, a ledger write or a Vercel change from your own machine
  with live credentials.

## Confirm recovery

- Vercel production is the target. The last alias request is newer than the
  stored baseline and shows a `succeeded` rollback to that target. If a failed
  or skipped promotion left the requested previous deployment live, no rollback
  POST was needed. In that case, confirm the matching `promote` request has
  status `failed` or `skipped` and production still points to its source.
- The rollback call returned `rolled_back`, `readLease()` is `null`, and a fresh
  `reconstruct()` succeeds with `epoch` at least `newEpoch` and no orphaned or
  pending decisions. For a signed ledger, a full `audit()` also passes.
- If the lease ended through the
  [manual release](stuck-shell-lease.md#manual-release-last-resort) instead,
  check [that page's list](stuck-shell-lease.md#confirm-recovery).
- No `pointersPending` revert is waiting, and primary pointers match the live
  shell.
- Every withdrawal, deletion, refund and dispute received meanwhile is recorded,
  witnessed and finalized in the primary. Outstanding deletion and cancellation
  work is checked.
- Scan real cards: active, personalized, legacy and withdrawn. Withdrawn cards
  stay blocked.

Only then reopen.

Code: `src/coordinator/vercel.ts`. Spec: §§2.1, 2.2 and 6.
