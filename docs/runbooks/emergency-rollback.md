# Emergency rollback

Rolls the production shell back to an earlier deployment. A shell rollback does
not stop one edition or card from playing: [block that first](#block-first).

## How you notice

A bad release is live: the player or shop fails, or serves something it must not.
Nothing in this repository detects that.

A publication that threw
`... withdrawn concurrently during COMMIT; never LIVE_VERIFIED.` has still left
the new shell live, with no lease held. The `COMMIT` stands: before the error,
the primary confirmed the pointer active and the approval consumed. Check at once
that the edition is blocked where it is served. Rolling that release back is a
separate mutation: see [no lease held](#no-lease-held).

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
3. Stop the publisher and confirm it is gone, so it cannot promote. Revoking its
   token does not stop its ledger writes, and racing it can break the ledger for
   good.
4. If you suspect ledger damage, freeze every ledger writer too.
5. Nothing in this repository can do this blocking, and no protected workflow
   does it yet. Escalate at once and name the scope to block.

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

If only Witness B is down, `reconstruct()` fails, but the call can still write
Log A and return `witnessed: false`. It also returns that when the Witness B
reads it makes before appending take over one second in total, or when a signed
ledger's audit fence is set. An older matching head establishes only the prefix
it recorded. If erasure is suspected, the latest verified height is unknown, or
the entries since then cannot be accounted for, do not append or reconcile. Keep
the block and its durable retry record. Write to the ledger again only after the intact
authoritative history is established, with the current verified epoch and the
original `op_id`. A reconcile alone does not finalize the primary: the same
`recordRestriction` call, repeated, does.

### Approvals

- Proposed approvals can be denied.
- An owner can withdraw an approved approval that nothing has consumed yet, in
  the primary approval service (confirm after merge: `rapt-private` PR 4).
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
  `No active external shell lease found to recover`.

### Choose the target

- Require a target covered by valid signed authorization: a
  `pre_signed_rollback_targets` entry of a signed release approval. If none is
  compatible, obtain a new valid authorization. The code checks neither the
  signature nor the list.
- It must have served production before. Going back further than the previous
  production deployment needs a Vercel Pro or Enterprise plan.
- Establish the complete set of active editions from verified ledger and primary
  evidence, including changes made during reconciliation.
  `reconstruct().editions` alone can keep an old pointer or differ from the
  primary.
- Check the compatibility envelope of each active edition. The code compares only
  `min_shell_version`.
- Verify each version comparison yourself, by SemVer 2.0. The built-in comparison
  gets these wrong: two hyphens, a `+`, a leading `v`, and mixed-case prerelease
  text (it puts `1.0.0-BETA` after `1.0.0-alpha`). A leading `v` can let an older
  shell pass.
- If any required version or edition is uncertain, freeze. **Never withdraw an
  edition to get past compatibility.**

### Lease held: the takeover

No protected workflow runs this yet: keep frozen and escalate. What follows is
the requirement on that operation. All of these come before the call:

- The old publisher is stopped. The Lead or the owner has deleted its Vercel
  token [by hand](README.md#revoking-a-secret-by-hand), and the old token is
  proven refused. Its saved value is kept until then. The new token goes only
  into the protected environment. It is never stored on an operator machine or put in a
  file, command, ticket or chat. If that cannot be done, keep frozen and
  escalate. The code does none of this.
- A fresh `reconstruct()` succeeds and both
  [checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile) pass.
  For a signed ledger, a full `audit()` from a fresh reader also passes. The
  takeover reconciles and writes. It runs no audit and does not compare with
  your last record.
- Any failed witness read stops the operation. Witness B answers reliably and
  fast: the Witness B reads that the epoch step makes before it appends share
  one second. A miss or a slower answer there wedges the lease, and so does a
  failed witness write or read-back after it.
- `getSettlementInfo` works with the new token. `HttpVercelApiClient` sends no
  team ID, and this is untested against a team project.
- The leased request has
  [positively settled](stuck-shell-lease.md#what-a-protected-inspection-must-show).
  If delivery cannot be established, keep the lease and escalate.
- For a `COMMIT`,
  [complete it](stuck-shell-lease.md#a-commit-the-primary-has-not-activated)
  first. With no decision, seal the `ABORT` with `abortGrant` and read it back,
  sequenced and witnessed. The takeover then skips its own seal.
- The ledger epoch is not above `intent.expected_epoch`. If it is, see
  `Stale epoch` under [afterwards](#afterwards).
- The target passed [choose the target](#choose-the-target).
- You know whether the primary database is up.

The call is `coordinator.recoverOrEmergencyRollback`:

| Argument | Requirement |
| --- | --- |
| `newHolderId`, `newTokenId`, `newToken` | The new holder and its new token, injected in the protected environment. |
| `rollbackTargetDeploymentId`, `rollbackTargetShellVersion` | The chosen target. |
| `activeEditionMinShellVersions` | Every active edition. An empty list checks nothing. |
| `primaryDbRecovered`, `primary` | Primary down: `false`, no `primary`, and a ledger built **without** `primaryHook`. With the hook, the epoch step fails after the lease was rewritten, and the lease wedges. Primary up: `true` and a real adapter. |
| `primaryPointerActivatedAndApprovalConsumed` | Never `true` without an adapter. The code trusts it, skips the real check and leaves pointers unreverted. |
| `pollIntervalMs`, `retryBackoffMs` | The 250 ms defaults are too short for a real rollback. 5000 gives about 45 seconds of polling and is untested against Vercel. The call cannot change the 10 polls or the 5 total attempts. |

Do not cancel a run in progress. It can take long. On a signed ledger it can
start at the last signed checkpoint, so success does not check the whole
ledger.


| Result | Meaning and next step |
| --- | --- |
| `status: "rolled_back"` | Done. [Confirm](#confirm-recovery). |
| `status: "blocked_pending_primary_activation"` | A `COMMIT` exists and the primary has not confirmed it. Nothing was rolled back. The lease now carries the new holder and token. [Complete the COMMIT](stuck-shell-lease.md#a-commit-the-primary-has-not-activated). Then choose the target again from a new edition set. A rollback after that is a separate authorized run. |
| `IncompatibleShellError` | The shell did not change and the lease is still held, so nothing can be published. Use a newer target with valid signed authorization, or obtain one. If none fits, keep frozen and escalate. Never withdraw an edition to get past this. |
| `did not settle` or `stale threshold` **before** the rollback was sent | The old request has not settled. That does not prove it was never sent. Keep the lease and escalate: [stuck shell lease](stuck-shell-lease.md). |
| `COMMIT not confirmed for this pointer. Lease retained.` | The run stopped before any rollback. The `COMMIT`'s witness, approval or pointer could not be confirmed. A withdrawal alone does not cause this. If `pendingLogACommits` holds the `op_id`, Witness B must be restored and the `COMMIT` witnessed before another run. Otherwise it is an evidence failure: freeze and escalate. |
| Another error, and `readLease()` shows the same `intent_id` as before the call | This run sent no rollback. Find the cause before another run. For `Stale epoch`, see [afterwards](#afterwards). |
| Any error once `readLease()` shows the new `ROLLBACK` intent, for example `EPOCH_INCREMENT to N was NOT confirmed by Witness B ...`, repeated 409, `Vercel ROLLBACK rejected (status)`, or a settlement, network, token, storage, hook or pointer-revert error | **Do not run again on the error.** It does not say whether Vercel got the request: a release write can fail after Vercel finished. Read the lease again and query settlement for a [matching](stuck-shell-lease.md#what-a-protected-inspection-must-show) `rollback` to your target. The last request may still be the old `promote`. Succeeded, and production on the target: only the [release](stuck-shell-lease.md#manual-release-last-resort) is left. `failed` or `skipped`, and production unchanged: a new run is allowed. Pending, absent or disagreeing: keep the lease and escalate for human verification. |
| `Vercel rollback did not succeed (outcome=failed ...)` or `skipped` | Vercel ran it and it failed. Confirm that production is unchanged and fix the cause before another run. |

### No lease held

**A missing lease never establishes that a publication is safe to undo.**

1. Find the publication intent and operation ID. The released marker keeps
   neither, so take them from the publisher's records.
2. Inspect the actual decision and witness evidence.
3. An existing `COMMIT` must go forward: activation and approval consumption,
   with every withdrawal block kept. If this cannot be proved or completed, freeze
   publishing and rollback. A missing or unconfirmed pointer is an evidence
   failure.
4. After that, a rollback is a separate authorized mutation through the
   serialized coordinator.

The library cannot do step 4 today, because `recoverOrEmergencyRollback` needs a
held lease. So there is no supported rollback of a finished release. Keep the
blocks on, keep production and publishing frozen and escalate. Do not roll back
from the Vercel console, CLI or API.

### Afterwards

- A takeover raises the ledger epoch. Issue new approvals. A publication with an
  older one **promotes the shell first** and only then fails with `Stale epoch`,
  leaving a held lease.
- **Do not run the takeover on that lease.** It throws `Stale epoch` too, and if
  the approval is two or more epochs behind, a second run wedges the lease. Keep
  production and publishing frozen and escalate.
- After a rollback, Vercel stops assigning production domains automatically until
  a deployment is promoted. The next publication promotes one.
- If the takeover ran with the primary down, no pointer was reverted and the
  lease is now free. Keep publishing and pointers frozen until the primary is
  back and the pointers are reverted and verified. No protected workflow does
  that yet: escalate.
- The ledger still records the rolled-back edition pointer. Do not rebuild the
  primary from `reconstruct().editions` without checking it.

## Never safe

- Promoting a previously promoted deployment again as a way to roll back.
- Promoting or rolling back by hand from the Vercel console, CLI or API.
- Running a takeover while the original publisher may be alive.
- Passing an empty or partial list of minimum shell versions.
- Withdrawing an edition to get past compatibility.
- Treating a missing lease or a withdrawal as proof that a publication can be
  undone.
- Running the takeover again to "make sure". Each run that gets far enough raises
  the epoch and sends another rollback.
- Resending, changing production or releasing the lease on elapsed time, an
  absent job or an error alone.
- Writing to the ledger while erasure is suspected or the latest verified height
  is unknown.
- Running a takeover, a ledger write or a Vercel change from your own machine
  with live credentials.

## Confirm recovery

- Vercel production is the target. The last alias request is a `rollback` to it,
  newer than the stored baseline, with status `succeeded`.
- The takeover returned `rolled_back`, `readLease()` is `null`, and a fresh
  `reconstruct()` succeeds with `epoch` at least `newEpoch` and no orphaned or
  pending decisions. For a signed ledger, a full `audit()` also passes.
- If the lease ended through the
  [manual release](stuck-shell-lease.md#manual-release-last-resort) instead,
  check [that page's list](stuck-shell-lease.md#confirm-recovery).
- Primary pointers match the live shell.
- Every withdrawal, deletion, refund and dispute received meanwhile is recorded,
  witnessed and finalized in the primary. Outstanding deletion and cancellation
  work is checked.
- Scan real cards: active, personalized, legacy and withdrawn. Withdrawn cards
  stay blocked.

Only then reopen.

Code: `src/coordinator/vercel.ts`. Spec: §§2.1, 2.2 and 6.
