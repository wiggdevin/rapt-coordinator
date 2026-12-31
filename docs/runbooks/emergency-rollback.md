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
  compatible, obtain a new valid authorization. Before the call,
  check the signature and the list.
- It must have served production before. Going back further than the previous
  production deployment needs a Vercel Pro or Enterprise plan.
- Establish the complete set of active editions from verified ledger and primary
  evidence, including changes made during reconciliation.
  Use both sources, never one alone.
- Before the call, check every part of the compatibility envelope of each
  active edition, and compare versions by SemVer 2.0.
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
  For an idle takeover, verify the [dispatch evidence](#compatibility-retry)
  instead. If neither can be established, keep the lease and escalate.
- For a `COMMIT`,
  [complete it](stuck-shell-lease.md#a-commit-the-primary-has-not-activated)
  first. For an absent decision on a `PROMOTE`, seal and verify the `ABORT`. A
  successful `ROLLBACK` recovered to the same target needs no new `ABORT` or
  epoch increment.
- If the ledger epoch is above `intent.expected_epoch`, stop unless the
  [compatibility retry](#compatibility-retry) below applies. For a publication
  that failed with `Stale epoch`, see [afterwards](#afterwards).
- The target passed [choose the target](#choose-the-target).
- You know whether the primary database is up.

The call is `coordinator.recoverOrEmergencyRollback`:

| Argument | Requirement |
| --- | --- |
| `newHolderId`, `newTokenId`, `newToken` | The new holder and its new token, injected in the protected environment. |
| `rollbackTargetDeploymentId`, `rollbackTargetShellVersion` | The chosen target. |
| `targetAuthorization` | Required to change a held rollback target or renew a signed choice, including after settlement. See [compatibility retry](#compatibility-retry). |
| `activeEditionMinShellVersions` | Every active edition, each with its minimum shell version. |
| `primaryDbRecovered`, `primary` | Primary down: `false`, no `primary`, and a ledger built **without** `primaryHook`. Primary up: `true` and a real adapter. |
| `primaryPointerActivatedAndApprovalConsumed` | Only what a real adapter has confirmed. |
| `pollIntervalMs`, `retryBackoffMs` | Pass 5000 for each. This value is untested against Vercel. |

Do not cancel a run in progress. It can take long. Do not take a successful run
as a check of the whole ledger. A signed ledger still needs a full `audit()`.


| Result | Meaning and next step |
| --- | --- |
| `status: "rolled_back"` | Done. [Confirm](#confirm-recovery). |
| `status: "blocked_pending_primary_activation"` | A `COMMIT` exists and the primary has not confirmed it. Nothing was rolled back. The lease now carries the new holder and token. [Complete the COMMIT](stuck-shell-lease.md#a-commit-the-primary-has-not-activated). Then choose the target again from a new edition set. A rollback after that is a separate authorized run. |
| `IncompatibleShellError` | The shell is unchanged and the lease is still held. The epoch may have risen and the holder may have changed. Read both again. Choose a newer compatible target with valid signed authorization and repeat all takeover checks. Follow [compatibility retry](#compatibility-retry) for the recorded intent and phase. If no target fits, keep frozen and escalate. Never withdraw an edition to roll back. |
| `did not settle` or `stale threshold` **before** the rollback was sent | The old request has not settled. That does not prove it was never sent. Keep the lease and escalate: [stuck shell lease](stuck-shell-lease.md). |
| `COMMIT not confirmed for this pointer. Lease retained.` | The run stopped before any rollback. The `COMMIT`'s witness, approval or pointer could not be confirmed. Do not put it down to a withdrawal. If `pendingLogACommits` holds the `op_id`, Witness B must be restored and the `COMMIT` witnessed before another run. Otherwise it is an evidence failure: freeze and escalate. |
| Another error with the original `PROMOTE` intent still held | This run sent no rollback. Find the cause before another run. For `Stale epoch`, see [afterwards](#afterwards). |
| An error with a `ROLLBACK` intent outside the [idle phases](#compatibility-retry) | **Do not run again on the error.** It does not say whether Vercel got the request. Read the lease again and query settlement for a [matching](stuck-shell-lease.md#what-a-protected-inspection-must-show) `rollback` to your target. The last request may still be the old `promote`. If the rollback succeeded and the live target is still compatible, only the [release](stuck-shell-lease.md#manual-release-last-resort) is left. For an incompatible live target or a failed or skipped rollback with unchanged production, see [compatibility retry](#compatibility-retry). Pending, absent or disagreeing: keep the lease and escalate for human verification. |
| `Vercel rollback did not succeed (outcome=failed ...)` or `skipped` | Confirm production is unchanged and fix the cause. Follow [compatibility retry](#compatibility-retry) before another run. |

#### Compatibility retry

Keep the lease. Repeat the [takeover checks](#lease-held-the-takeover) with
the current holder, all active editions and a compatible authorized target.
Never withdraw an edition to make a target fit. If the original intent is
still held and the epoch has not risen, apply the normal takeover checks.
For a witnessed `EPOCH_INCREMENT`, verify its operation ID
`epoch-inc-<epoch>-<intent_id>` using the new epoch and the **original**
leased intent ID from the takeover record. Confirm the epoch value and witness sequence. Freeze and escalate
on any uncertainty.

- **Original intent, ledger ahead of `intent.expected_epoch`.** Only proceed
  after `IncompatibleShellError` for that exact witnessed increment. Confirm
  the original intent has no dispatch journal, production is unchanged, and
  the run stopped before pointer reversion and dispatch. Choose the compatible
  target for a fresh takeover.
- **Held `ROLLBACK` with `dispatch.context.kind` equal to `takeover`.** Match
  `dispatch.context.epoch_op_id` and `dispatch.epoch_seq` to that increment.
  The ledger must still be at `intent.expected_epoch`. For an idle replacement
  at `EPOCH_WITNESSED` or at `REJECTED` with only recorded 401, 403 or 409
  refusals, confirm production and the last alias request match the stored
  baseline. Pointer reversion may already have run. It is idempotent at this
  epoch.
- **Rollback sent or delivery uncertain.** Require positive settlement of the
  recorded request, including after a [dispatch interruption](stuck-shell-lease.md#interrupted-dispatch).
  After `failed` or `skipped`, production must still be on the previous
  deployment. After `succeeded`, it must be on the recorded target. Keep the
  lease if a reinstatement makes that target incompatible. A replacement after
  settlement starts a new takeover with a new witnessed epoch.

Leases with `dispatch.context.kind` equal to `emergency` never allow target
replacement. For other idle or settled rollbacks, changing the deployment
requires a signed `targetAuthorization`. Sign purpose `takeover-target`, project, held intent ID,
`intent.expected_epoch`, **next** lease generation, confirmed live source,
replacement deployment and shell version, primary availability, expiry and
nonce. The source after success is the old target. The protected
`verifyTakeoverTargetAuthorization` verifier must validate all fields.
Renew the signature for every new send attempt under a new generation of a
`retarget-` intent, even for the same deployment. Keep the recorded version
for an unchanged target. Omit the argument for a release after success,
an unchanged original choice or a held promotion. Inspect again after a lost claim.

The coordinator checks active minimums before reverting pointers and before
each send, including after a 409. A [reinstatement](stuck-shell-lease.md#reinstatement)
during pointer reversion can stop dispatch at `EPOCH_WITNESSED`. Read the
lease again and choose a compatible target under the same rules. With the
primary down, keep publishing frozen until [pointer reconciliation](#afterwards).
Omit `targetAuthorization` while pointers await reconciliation. A call with
that argument leaves the pending marker in place and reports no active lease.

### No lease held

**A missing lease never establishes that a publication is safe to undo.**

1. Find the publication intent and operation ID in the publisher's records.
2. Inspect the actual decision and witness evidence.
3. An existing `COMMIT` must go forward: activation and approval consumption,
   with every withdrawal block kept. If this cannot be proved or completed, freeze
   publishing and rollback. A missing or unconfirmed pointer is an evidence
   failure.
4. After that, a rollback is a separate authorized mutation through the
   serialized coordinator.

There is no supported way to do step 4 yet. Keep the blocks on, keep
production and publishing frozen and escalate. Do not roll back from the Vercel
console, CLI or API.

### Afterwards

- A takeover raises the ledger epoch. An idle retry reuses it. Issue new approvals. **Never publish with
  an older one.**
- **If a publication fails with `Stale epoch`,** check which deployment is live
  and do not run the takeover on its lease. Keep production and publishing
  frozen and escalate.
- If the ledger epoch is above `intent.expected_epoch`, keep frozen and
  escalate unless the prior takeover qualifies for a
  [compatibility retry](#compatibility-retry). This exception never applies
  to a publication that failed with `Stale epoch`.
- After a rollback, Vercel stops assigning production domains automatically until
  a deployment is promoted. The next publication promotes one.
- If the takeover ran with the primary down, keep publishing and pointers
  frozen until the primary is back and the pointers are reverted and verified.
  No protected workflow does that yet: escalate. Do not take a missing lease as
  clearance.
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
