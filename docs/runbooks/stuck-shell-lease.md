# Stuck shell lease

`locks/shell-mutation.json` stops two processes from changing the production
shell at once. It is released only after a known outcome. While it is stuck,
nothing can be published.

## How you notice

- A new publication fails with `PreconditionFailedError` (`Shell lease held`)
  before it changes anything in Vercel.
- An earlier publication or takeover threw:
  - `SettlementFreezeError`: `... reached 3-min stale threshold ... Locks retained.`,
    `... did not settle within N polls. Locks retained.`,
    `... repeatedly returned 409. Locks retained.`,
    `Reversion rollback failed (...). Lease retained.`,
    `Post-PROPOSE reversion rollback failed (...). Lease retained.`,
    `COMMIT ... reached Log A but Witness B lagged; lease retained ...`, or
    `Primary activation unconfirmed. Lease retained.` from a publication, where
    the `COMMIT` is written, or
    `COMMIT not confirmed for this pointer. Lease retained.` from a takeover
  - `RevokedTokenError` (401, or 403 `invalidToken`),
    `Vercel PROMOTE rejected (status)`, or a ledger or primary adapter error
    part way through.
- A takeover returned `blocked_pending_primary_activation`.

The lease has an `expires_at`. Nothing reads it. **Waiting does not free it.**

The default poll is 10 tries 250 ms apart, so a slow but healthy Vercel job can
also raise "did not settle".

## Safe to do

No protected workflow for this exists yet, so keep lease recovery, publishing and
rollback frozen and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

**Block first, before you investigate.**

1. At once, deny playback, printing, media access and new grants for whatever
   this publication or rollback affects. If you cannot tell what is affected,
   fail closed for that whole scope.
2. Keep incoming withdrawals, deletion requests, refunds and disputes durably in
   the isolated service. Do not acknowledge one as durable until it is stored.
3. If you suspect ledger damage, freeze every ledger writer too.
4. Nothing in this repository can do this blocking, and no protected workflow
   does it yet. Escalate at once and name the scope to block.

Then, with no live credentials:

5. Find the holder process. A slow healthy publication looks like a stuck one. If
   it is working, wait. If it is hung, stop it and confirm it is gone.
6. If you are authorised to read the Vercel console, note the production
   deployment and the last promote or rollback with its status. Only read. Do not
   promote, roll back or change anything there.
7. Send the error text, its time, the holder's state and what you saw with your
   escalation.

Reading the real lease and ledger needs live credentials. The planned route is
the read-only operator CLI in PR #10. It is not available yet. See
[inspecting the ledger](README.md#inspecting-the-ledger).

### What a protected inspection must show

This is a requirement on a tool that does not exist yet. A failed witness read
fails the run with a non-zero exit. It shows validated fields, never a raw lock
body.

1. The lease from the real store, by `coordinator.readLease()`: `holder_id`,
   `token_id` and, from `intent`: `op_id`, `intent_id`, `action`,
   `prev_deployment_id`, `target_deployment_id`, `prev_last_alias_request`,
   `expected_epoch`. A `null` from a fresh in-memory store proves nothing.
2. A `reconstruct()` from a fresh reader that succeeds. A signed ledger also
   needs a full `audit()` from a fresh reader, because `reconstruct()` can
   start at the last signed checkpoint. If either fails, go to
   [witness fork or gap](witness-fork-or-gap.md). The takeover does not run an
   audit or compare with your last record.
3. The evidence for `intent.op_id`:
   `(await ledger.getDecision(intent.op_id))?.record.decision`, the proposal from
   `findProposalForOp`, the sequenced decision from
   `findSequencedDecisionForOp`, whether its `seq` is at or below
   `witnessedSeq`, and whether `(await ledger.reconstruct()).pendingLogACommits`
   holds the `op_id`.
4. The settlement, by `getSettlementInfo(projectId, token)` (a GET) with the
   current authorized identity. A request **matches** the intent when it is newer
   than `prev_last_alias_request` and has the same type, from and to. It is
   **settled** only when it also has a terminal status (`succeeded`, `failed` or
   `skipped`) and production agrees: the target after `succeeded`, the previous
   deployment after `failed` or `skipped`. The code checks production only for
   `succeeded`.

If these disagree, or delivery cannot be established, keep the locks and escalate
for human verification. Do not resend, change production by hand or release on
elapsed time, a missing request, a provider rejection or a storage error.

### Find your row

No workflow can act on any row yet. Today each one also means: keep frozen and
escalate.

| You find | Meaning | What must happen |
| --- | --- | --- |
| Matching request still pending | The job is running | Wait, read again. Elapsed time settles nothing. |
| `COMMIT` decision, primary not activated | Published in the ledger only | [Complete it](#a-commit-the-primary-has-not-activated) before any rollback or release. |
| `COMMIT` witnessed, primary activated, production on the target | Published. Only the release was lost | If the release is good, no takeover, which would roll it back: only the [release](#manual-release-last-resort). If it is bad, do not release, because a finished release cannot be rolled back: keep the lease for [emergency rollback](emergency-rollback.md). |
| A rollback that succeeded but kept its lease | Only the release was lost | No second takeover: it sends the rollback again. Only the [release](#manual-release-last-resort). |
| Matching promote succeeded, no `COMMIT` | An unpublished shell is live | The takeover in [emergency rollback](emergency-rollback.md). If the publication failed with `Stale epoch`, do not run it: the takeover fails too. |
| Matching promote failed or was skipped, production still on `prev_deployment_id`, no `COMMIT` | Nothing changed in production | Seal and verify the `ABORT`, then the [release](#manual-release-last-resort). |
| Matching rollback failed or was skipped | The takeover did not roll back | The [emergency rollback](emergency-rollback.md) takeover again, once production is confirmed unchanged. |
| No matching request: never accepted, repeated 409, rejected, crash before the call, or a reversion inside the publication | The intent cannot be settled. **No code can clear this** | Keep the locks. Human verification. No resend and no release. |

`recoverOrEmergencyRollback` is the only function that takes over a lease, and it
always ends in a production rollback unless a gate stops it.

### A COMMIT the primary has not activated

No protected workflow exists for this, so keep the lease held, keep publishing
and rollback frozen and escalate. A `COMMIT` must go forward. This is what the
operation must do, with the holder confirmed gone and both mutation locks held:

1. If `(await ledger.reconstruct()).pendingLogACommits` holds `intent.op_id`,
   pass the
   [checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile)
   (and, for a signed ledger, a full `audit()`). Then call
   `reconcilePendingDecisions(intent.expected_epoch)`.
2. Read back. Go on only when the `op_id` is no longer pending and
   `findSequencedDecisionForOp(intent.op_id)` shows the `COMMIT` at or below
   `witnessedSeq`.
3. Take the values from `ledger.getProposalPayload(intent.op_id)`. Do not use
   `reconstruct().editions`: it can still hold the previous pointer.
4. Activate the pointer and consume the approval in the primary. Do this also
   when `withdrawnEditions` has the edition. Keep every withdrawal block on it,
   and check that it still does not play. If you cannot activate without lifting a
   block, keep the lease and escalate. Once the primary confirms activation, a
   withdrawal alone does not stop a later takeover.
5. Verify that the primary shows that pointer active and the approval consumed.
   Keep the lease until it does. If the primary refuses, or the pointer is
   missing or unconfirmed, freeze and escalate.

This repository has no primary adapter that can do steps 4 and 5.

## Manual release (last resort)

No function checks the conditions for a release and no protected workflow runs
one, so do not release the lease by hand. Keep it held, keep publishing frozen
and escalate. What follows is the requirement on a release operation that does
not exist yet. It needs the owner's go-ahead, and the go-ahead alone is not
enough.

Both mutation locks (the external lease and the primary's lock on the same
intent) stay held until the last step.

1. Affected playback, printing, media access and new grants stay blocked.
2. The old holder is fenced. Its process is confirmed gone. The Lead or the
   owner has deleted its Vercel token (the lease names its `token_id`)
   [by hand](README.md#revoking-a-secret-by-hand), and the old token is proven
   refused. If that cannot be shown, the old holder is not fenced.
3. The exact prior intent has
   [positively settled](#what-a-protected-inspection-must-show) and Vercel shows
   no promote or rollback running. If not, stop here and escalate.
4. Before any write: a fresh `reconstruct()` succeeds, a full `audit()` of a
   signed ledger passes, and both
   [checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile)
   pass. After a write, a shortened log can pass the first check.
5. Read the mutex, the proposal, the sequenced decision and its witness coverage.
   Then:
   - For a `COMMIT`,
     [complete it](#a-commit-the-primary-has-not-activated) first. No rollback and
     no release before that.
   - For a `PROMOTE` intent with no decision, seal an `ABORT` with
     `ledger.abortGrant`, so a late writer cannot commit. Pass
     `op_id: intent.op_id`, the larger of the ledger epoch and
     `intent.expected_epoch` as `epoch`, and `ref_seq` (the proposal's `seq`) if
     a proposal exists, else `ref_intent_id: intent.intent_id`.
   - If an orphaned or pending decision remains, or `witnessedSeq < logASeq`,
     call `reconcilePendingDecisions((await ledger.reconstruct()).epoch)`. It
     sequences and witnesses an `ABORT` left half written.
6. Read back. No decision is orphaned or pending, and
   `findSequencedDecisionForOp(intent.op_id)` shows the expected decision and
   reference at or below `witnessedSeq`. A call that returned is not proof. (A
   `ROLLBACK` intent may have no decision of its own.)
7. Production matches the ledger. Keep the new deployment only with the witnessed
   and activated `COMMIT`. Otherwise production must be on `prev_deployment_id`
   (for a `ROLLBACK` intent, on the rollback target). If it is not, nobody changes
   it by hand. It takes a rollback through the serialized coordinator: a
   replacement lease, a witnessed epoch change, a compatible target with signed
   authorization, pointers first, then the shell, and positive settlement. See
   [emergency rollback](emergency-rollback.md). If that cannot run, escalate.
8. Read all of the above again. Only then release, conditionally on the `etag`
   that `readLease()` returned, with a released marker as the runtime writes it.
   Never delete the object. The storage calls exist, but they check none of these
   conditions.

A later publication needs a **new** `opId` and `intentId`. Reusing an aborted
`opId` promotes the shell and only then fails, with the lease held again.

A `PreconditionFailedError` has several possible causes. From `abortGrant`:
`ABORT proposal mismatch`, a different decision already stored, `Stale epoch`,
`Conflicting operation retry`, or repeated lost races for the next sequence
number. A decision that matches yours does not fail: it resumes. From the
release: the lease is not the one that was read, or the storage condition failed.
In each case stop, read everything again from the start, and change nothing until
you know why.

## The reconcile lock

`locks/wal-reconcile.json` is a second lock. It has a holder, a generation and an
expiry five minutes ahead.

**Sign:** `reconcilePendingDecisions` throws `ReconcileBusyError`
(`Reconciliation in progress` or `Reconciliation lease expired`).

- `Reconciliation in progress`: another run holds it. Wait. After it expires, the
  next reconcile takes it over.
- `Reconciliation lease expired`: a run outlived its lock. It may have written
  part of its work, so read the state again.
- `Malformed reconciliation lock`: keep frozen and escalate.

Never delete or edit this lock. Reconciling writes, so it belongs in the
protected operation, after the
[checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile). None
exists yet: keep frozen and escalate.

## Never safe

- Deleting or editing the shell lease or the reconcile lock by hand. A live holder
  never re-reads the lease, a second publisher can start, and takeover loses its
  only way in.
- Releasing the lease on elapsed time, a missing request, a provider rejection, a
  storage error or a dead process.
- Releasing after a reconcile or an `ABORT` that nobody read back.
- Rolling back before the decision is sealed and verified.
- Undoing or releasing over a `COMMIT` that the primary has not activated. A
  withdrawal or a missing lease does not change this.
- Running `recoverOrEmergencyRollback` only to clear a lease.
- Promoting or rolling back from the Vercel console, CLI or API. It replaces the
  last alias request, and the leased intent can then never settle.
- Starting a takeover while Witness B is flaky or slow, or with a token that
  may be revoked mid-run. The takeover rewrites the lease before it sends the
  rollback. A failure in between can leave a lease that names a rollback that
  was never sent.
- Treating three minutes, a missing 409 or a dead process as proof that Vercel
  settled.
- Running any recovery step from your own machine with live credentials.

## Confirm recovery

The protected operation must read all of these back:

- `readLease()` returns `null`.
- Production is on the deployment you intended, with a terminal job status.
- `reconstruct()` succeeds with no orphaned or pending decisions, and
  `witnessedSeq` equals `logASeq`. For a signed ledger, a full `audit()` from a
  fresh reader also passes.
- The publication has a witnessed `ABORT`, or a witnessed `COMMIT` that the
  primary activated, with the approval consumed.
- The primary database pointer matches the live shell.
- Every withdrawal, deletion, refund and dispute received meanwhile is recorded,
  witnessed and finalized in the primary. Outstanding deletion and cancellation
  work is checked.

Only then reopen. Blocks that a withdrawal, deletion, refund or dispute requires
stay.

Code: `src/coordinator/vercel.ts`, `src/ledger/lease.ts`. Spec: §§2.1 and 2.2.
