# Witness fork or gap: the ledger refuses to proceed

The ledger is Log A (every entry, hash-chained) plus Witness B (an independent
record of the head). When Witness B is ahead of Log A, or names a different
hash, `reconstruct()` throws. When Witness B is behind, it does not. Customers
should see "temporarily unavailable", never "withdrawn" and never a guess.

## How you notice

Nothing checks the ledger on a schedule. On `main`, `reconstruct()` runs only
during a publication and a baseline checkpoint.

A successful publication is not a check. It writes before it reconstructs, so
after a one-entry truncation it can write over the lost entry and report
`LIVE_VERIFIED`.

`RecoveryFailClosedError` reports only the first problem it finds:

| Message | What it means |
| --- | --- |
| `Witness B unreachable: ...` | Availability or credentials. Not damage by itself. |
| `Log A truncated behind Witness B: witness seq N > Log A seq M` | Entries are missing from the end. The most dangerous case. |
| `Witness B head_hash mismatch at seq N` | Log A or Witness B was rewritten. |
| `Sequence gap in Log A: ...`, `Missing Log A entry object: ...` | An entry is missing. |
| `Hash-chain fork at seq N`, `Corrupt entry_hash at seq N`, `Epoch regression at seq N: ...` | An entry was changed. |
| `Missing replayable payload blob: ...`, `Corrupt payload blob digest for ...`, `PROPOSE ... missing payload metadata` | A payload is missing or changed. |
| `Atomic decision mutex mismatch for ...` | A `decisions/` object is missing or disagrees with the log. |
| `Duplicate PROPOSE for op_id ... at seq N`, `Duplicate sequenced decision for op_id ...`, `ABORT ... ref_seq mismatch ...`, `COMMIT ... invalid proposal association ...` | Writers raced and the log itself is now invalid. No function removes an entry. |
| `Invalid encrypted payload envelope` | A payload cannot be read. |

Treat these raw errors the same way: `SyntaxError`, `ZodError`, `TypeError`
(usually no cipher) and `Unsupported state or unable to authenticate data`
(usually a wrong key).

Related signals:

- `PreconditionFailedError: Witness B sequence regression: N < M`: a writer is
  behind the witness, usually because Log A lost entries. Stop writers.
- `recordRestriction` or `commitGrant` returns `witnessed: false`: the witness
  did not record it. The Log A entry exists. On `main`, `recordRestriction` also
  returns this when only the primary hook's finalize step failed. (PR 4 throws
  `PrimaryHookError` instead: confirm after merge: PR 4.)
- **Confirm after merge: PR 4.** A restriction is also written while Witness B is
  unavailable, without the primary hook's finalize step. Once B is back, call
  `recordRestriction` again with the same `op_id` and payload until it returns
  `witnessed: true`. A reconcile alone does not finalize the primary.

**Not detected:** an empty or reset Witness B. `reconstruct()` succeeds and
silently ignores every committed change. Restrictions still apply. Compare the
witness head with your last record of it.

**Confirm after merge: PR 4.** Messages change (`Witness B fork`,
`Witness B gap`, `Witness B delete marker`, `Log A tail truncated`,
`Invalid Log A entry or digest`, `Ledger reconstruction failed` and others).
Outages and lock contention are also subclasses of `RecoveryFailClosedError`, so
sort by `err.name`:

| `err.name` | Do |
| --- | --- |
| `RecoveryFailClosedError` | Damage. Write nothing and escalate. |
| `StorageUnavailableError` | Wait and retry. A withdrawal that threw this may not be recorded: check Log A. If only Witness B is down, `recordRestriction` does not throw: it returns `witnessed: false`. |
| `StorageAuthError` | See [storage credential rotation](storage-credential-rotation.md). |
| `ReconcileBusyError` | Another reconciler is running. Wait. |
| `PayloadDecryptionError` | Wrong or missing payload key or key label, or a `RAPT_ENVIRONMENT` different from the writer's. |
| `PrimaryHookError` | The primary hook failed. If it failed on finalize, the restriction is already written and witnessed. |
| `ConditionalRequestConflictError` | Not damage. Repeat the call with the same `op_id` and arguments. From a publication or takeover, read the lease first. |
| `StorageSizeError` | A request over 16 MiB was not sent. Not damage. |

A fork is permanent: two different versions at one sequence, whichever is newer.

## Safe to do

1. Stop every writer: publisher, reconciler, takeover, checkpoint job, and
   anything that records withdrawals or deletions.
2. Record the witness head (`witnessB.getHead()`: `epoch`, `seq`, `head_hash`),
   and find your last record from before the incident. (With PR 4, `getHead()`
   throws on a damaged witness. Record the error and list every version under
   `witness/` with the provider's read-only tools: confirm after merge: PR 4.)
3. Run `reconstruct()` **with the production cipher**. On `main`, a ledger built
   without a cipher assumes plaintext and can return a wrong state with no
   error. (PR 4 requires a cipher. Confirm after merge: PR 4.)
4. Copy `log/`, `decisions/` and `payloads/` somewhere private, using list and
   get only. This is your evidence. With PR 4, also copy every version of every
   `witness/` object, and `checkpoints/` (confirm after merge: PR 4).
5. Then, by result:
   - **Unreachable:** restore access and run `reconstruct()` again.
   - **It succeeds, but `witnessedSeq < logASeq` or there are orphaned or
     pending decisions:** pass both checks below, then call
     `reconcilePendingDecisions(state.epoch)` with every writer stopped.
   - **Any other error:** write nothing. Escalate to the owner. There is no
     repair, restore or truncate function. The one repair the code can verify is
     putting back a byte-identical original object, and the owner decides that.
6. If something must be withdrawn right now, block it where it is served (primary
   database or edge) and write the ledger entry after recovery. Nothing on `main`
   does that blocking for you.

## Before you reconcile

Reconciling writes. It can make a loss permanent, so check these first. The
takeover and the manual lease release write too.

1. **It is not an erasure in disguise.** A reset witness plus a shortened log
   also reconstructs cleanly. Compare with your last record from before the
   incident. Go on only if the witness head is not older than it and Log A still
   has that `head_hash` at that sequence
   (`log/seq-<sequence, 12 digits>.json`, field `entry_hash`). An empty or older
   head, or no record: write nothing and escalate.
2. **On `main`, no half-written abort over a proposal.** Look at each value in
   `state.orphanedDecisions`. If one is an `ABORT` with `ref_intent_id` and
   `findProposalForOp(op_id)` returns a proposal, do not reconcile. It would
   make the ledger unreadable for good. Escalate. (PR 4 handles this case:
   confirm after merge: PR 4.)
3. **After a leaked or misused storage key, everything new is yours.** Confirm
   that you made every Log A entry and `decisions/` object since your last
   record. The checks above cannot tell. If you cannot confirm it, keep writers
   stopped and escalate.

On `main`, reconcile leaves a restriction or proposal at the very end
unwitnessed until a later write. (PR 4 witnesses those too: confirm after merge:
PR 4.) If reconcile returns two empty lists and orphans remain, see
[the reconcile lock](stuck-shell-lease.md#the-reconcile-lock).

## Never safe

- **Writing to a ledger that reports truncation or a gap, even an urgent
  withdrawal or deletion.** On `main` a later write can reuse a lost sequence
  number. The witness accepts it, the error disappears, and so does the lost
  withdrawal. A write that reports `witnessed: false` still appended. Reconcile,
  takeover and publishing all write.
- **Confirm after merge: PR 4.** It refuses appends to a truncation it can see,
  but not always: while Witness B is down, a fresh process can write a
  restriction into the lost slot, and the ledger then fails with
  `Witness B head_hash mismatch` when B returns. Before any write during a
  witness outage, check that Log A still has your last recorded `head_hash` at
  that sequence. If it does not, or you have no record, write nothing and block
  it where it is served.
- Resetting, emptying or repointing Witness B, or pointing either store at
  another bucket or prefix. An empty store passes the checks and forgets
  withdrawals or commits.
- Calling `witnessEntry` or `commitHead` to clear an error. On `main` the witness
  accepts a different hash at the same sequence.
- Editing or deleting anything under `log/`, `decisions/` or `payloads/`. A
  `decisions/` object is the mutex, not a stale lock. Recomputing hashes only
  moves the error.
- Restoring an old Log A copy together with an equally old witness copy. The pair
  agrees with itself and plays cards withdrawn since.
- **Confirm after merge: PR 4.** Deleting a B2 version, or uploading a "correct"
  one. A delete leaves a marker or hides a fork. An upload with different bytes
  is another fork.

## Confirm recovery

All of these, from a fresh process:

1. `reconstruct()` succeeds.
2. `pendingLogACommits` and `orphanedDecisions` are empty, and
   `witnessedSeq === logASeq`. On `main` the only allowed gap is a restriction or
   proposal at the very end. Restart writers once 1, 3 and 4 pass, and check
   equality again after the next write that returns `witnessed: true`.
3. `logASeq` is at least the sequence you recorded, and the entry at that
   sequence still has the `head_hash` you recorded. Success alone is not proof: a
   later write can hide a truncation.
4. Every withdrawal and deletion made before the incident is still in
   `withdrawnEditions`, `withdrawnCopies` or `deletedOrders`.

Code: `src/ledger/wal.ts`. Spec: §§2 and 3. PR 7 (unmerged) has tests that
reproduce the defects behind the warnings above.
