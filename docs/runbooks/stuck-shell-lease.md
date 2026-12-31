# Stuck shell lease

`locks/shell-mutation.json` stops two processes from changing the production
shell at once. It is released only after a known outcome. While it is stuck,
nothing can be published.

## How you notice

- A new publication fails with `PreconditionFailedError` before it changes
  anything in Vercel. (Message `Shell lease held`: confirm after merge: PR 4.)
- An earlier publication threw:
  - `SettlementFreezeError`: `... reached 3-min stale threshold ... Locks retained.`,
    `... did not settle within N polls. Locks retained.`,
    `... repeatedly returned 409. Locks retained.`,
    `Reversion rollback failed (...). Lease retained.`,
    `Post-PROPOSE reversion rollback failed (...). Lease retained.`,
    `COMMIT ... reached Log A but Witness B lagged; lease retained ...`, or
    (confirm after merge: PR 4) `Primary activation unconfirmed. Lease retained.`
    from a publication, where the `COMMIT` is written, or
    `COMMIT not confirmed for this pointer. Lease retained.` from a takeover
  - `RevokedTokenError` (401, or 403 `invalidToken`),
    `Vercel PROMOTE rejected (status)`, or a ledger or primary adapter error
    part way through.
- A takeover returned `blocked_pending_primary_activation`.

The lease has an `expires_at`. Nothing reads it. **Waiting does not free it.**

The default poll is 10 tries 250 ms apart, so a slow but healthy Vercel job can
also raise "did not settle".

## Safe to do

Reading the real lease needs PR 4's stores (**confirm after merge: PR 4**). A
`null` from a fresh in-memory store proves nothing. If you cannot read the real
lease, do not promote or roll back from the console or CLI.

1. Find the holder process. A slow healthy publication looks like a stuck one. If
   it is working, wait. If it is hung, stop it and confirm it is gone.
2. Read the lease with `coordinator.readLease()`. Note `holder_id`, `token_id`
   and, from `intent`: `op_id`, `intent_id`, `action`, `prev_deployment_id`,
   `target_deployment_id`, `prev_last_alias_request`, `expected_epoch`.
3. Run `reconstruct()`. If it fails, go to
   [witness fork or gap](witness-fork-or-gap.md) first. Recovery does not check
   this for you.
4. Read the decision with `ledger.getDecision(intent.op_id)`.
5. Ask Vercel what happened: `getSettlementInfo(projectId, token)` (a GET), or
   the console. A request **matches** the intent when it is newer than
   `prev_last_alias_request` and has the same type, from and to.
6. Find your row:

| You find | Meaning | Do |
| --- | --- | --- |
| Matching request still pending | The job is running | Wait, read again. |
| `COMMIT` decision, primary not activated | Published in the ledger only | [Activate it](#a-commit-the-primary-has-not-activated) before anything else. |
| `COMMIT` witnessed, primary activated, production on the target | Published. Only the release was lost | A takeover would roll back a good release. Use the manual release. |
| A rollback that succeeded but kept its lease | Only the release was lost | Manual release. A second takeover sends the rollback again. |
| Matching promote succeeded, no `COMMIT` | An unpublished shell is live | [Emergency rollback](emergency-rollback.md). If the publication failed with `Stale epoch`, roll back by hand and use the manual release instead. |
| Matching promote failed or was skipped, production still on `prev_deployment_id`, no `COMMIT` | Nothing changed | Manual release. |
| Matching rollback failed or was skipped | The takeover did not roll back | [Emergency rollback](emergency-rollback.md) again. |
| No matching request: never accepted, repeated 409, rejected, crash before the call, or a reversion inside the publication | **No code can clear this** | Freeze. Verify production by hand in the Vercel console. Then the manual release. |

`recoverOrEmergencyRollback` is the only function that takes over a lease, and it
always ends in a production rollback unless a gate stops it.

### A COMMIT the primary has not activated

1. If `reconstruct().pendingLogACommits` holds `intent.op_id`, pass the
   [checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile),
   then call `reconcilePendingDecisions(intent.expected_epoch)` until it does
   not.
2. Take the values from `ledger.getProposalPayload(intent.op_id)`. Do not use
   `reconstruct().editions`: it can still hold the previous pointer.
3. If `withdrawnEditions` has that edition: on `main`, do not activate it. Stop
   and escalate. **Confirm after merge: PR 4.** Its design says a `COMMIT` is
   irrevocable: still activate the pointer and consume the approval, keep the
   primary's block on the edition, and check it still does not play. If you
   cannot activate without lifting the block, keep the lease and escalate. If the
   takeover then throws `COMMIT not confirmed for this pointer`, it will every
   time: use the [manual release](#manual-release-last-resort).
4. Otherwise activate the pointer and consume the approval in the primary.
5. Keep the lease until this is done.

## Manual release (last resort)

No function or test covers this. It needs the owner's go-ahead. All of these must
be true:

- The holder process is confirmed gone.
- The owner has revoked the holder's Vercel token (the lease names its
  `token_id`), so a late call from the holder is refused.
- Vercel shows no promote or rollback running.
- `reconstruct()` succeeds **and** both
  [checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile)
  pass. Check them now: step 1 below already writes, and once it has, a
  shortened log passes the first check.
- The ledger has no `COMMIT` for `intent.op_id`, or it has a witnessed one **and**
  the primary shows that pointer active and the approval consumed. The spec
  forbids release otherwise.
- Production matches the ledger. Keep the new deployment only with the witnessed
  and activated `COMMIT`. Otherwise production must be on
  `prev_deployment_id` (for a `ROLLBACK` intent, on the rollback target). If you
  must roll back by hand, revert the primary pointers first, then the shell.

Then:

1. For a `PROMOTE` intent with no decision, seal an `ABORT` so a late writer
   cannot commit:

   ```ts
   const state = await ledger.reconstruct();
   const proposal = await ledger.findProposalForOp(intent.op_id);
   await ledger.abortGrant({
     epoch: Math.max(state.epoch, intent.expected_epoch),
     op_id: intent.op_id,
     ...(proposal ? { ref_seq: proposal.seq } : { ref_intent_id: intent.intent_id }),
   });
   ```

2. If an orphaned or pending decision remains, or `witnessedSeq < logASeq`, call
   `reconcilePendingDecisions((await ledger.reconstruct()).epoch)`. It sequences
   and witnesses an `ABORT` left half written.
3. Release with the `etag` that `readLease()` returned. On `main`:

   ```ts
   await leaseStore.deleteIfMatch("locks/shell-mutation.json", etag);
   ```

   **Confirm after merge: PR 4.** Write a released marker instead, as the runtime
   does. The runtime key should not be able to delete.

   ```ts
   import { randomUUID } from "node:crypto";

   await leaseStore.putIfMatch(
     "locks/shell-mutation.json",
     JSON.stringify({ state: "released", generation: lease.lease_generation, nonce: randomUUID() }),
     etag,
   );
   ```

4. Publish again with a **new** `opId` and `intentId`. Reusing the old `opId`
   promotes the shell and only then fails, with the lease held again.

A `PreconditionFailedError` from step 3 means someone else changed the lease.
From step 1 it means a decision already exists. Either way, start again from
step 1 of "Safe to do".

## The reconcile lock

`locks/wal-reconcile.json` is a second lock that can stick.
**Sign:** `reconcilePendingDecisions` returns two empty lists while
`reconstruct()` still shows orphaned or pending decisions.

Pass the
[checks before you reconcile](witness-fork-or-gap.md#before-you-reconcile) first.

- `main`: the lock has no owner or expiry. Only when you have confirmed that no
  reconciler or writer is alive, delete it (`deleteIfMatch` with its `etag`),
  reconcile again, and check `orphanedDecisions` is empty.
- **Confirm after merge: PR 4.** It expires after five minutes and the next
  reconcile takes it over. `ReconcileBusyError` means wait.

## Never safe

- Deleting or editing the shell lease outside the manual release. A live holder
  never re-reads it, a second publisher can start, and takeover loses its only
  way in.
- Running `recoverOrEmergencyRollback` only to clear a lease.
- Promoting or rolling back from the Vercel console or CLI while the lease is
  held, except as part of the manual release. It replaces the last alias request,
  and the leased intent can then never settle.
- Starting a takeover while Witness B is flaky, or with a token that may be
  revoked mid-run. The takeover rewrites the lease before it sends the rollback.
  A failure in between leaves a rollback that Vercel never received.
- Treating three minutes, a missing 409 or a dead process as proof that Vercel
  settled.

## Confirm recovery

- `readLease()` returns `null`.
- Production is on the deployment you intended, with a terminal job status.
- `reconstruct()` succeeds with no orphaned or pending decisions.
- The primary database pointer matches the live shell.

Code: `src/coordinator/vercel.ts`. Spec: §§2.1 and 2.2.
