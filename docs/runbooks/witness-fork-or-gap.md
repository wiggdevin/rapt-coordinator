# Witness fork or gap: the ledger refuses to proceed

The ledger is Log A (every entry, hash-chained) plus Witness B (an independent
record of the head). When Witness B is ahead of Log A, or names a different
hash, `reconstruct()` throws. A signed ledger can miss this below its last
signed checkpoint. When Witness B is behind, it does not throw, unless B is
older than a checkpoint, or than a head that the same signed instance has
already seen. Customers should see "temporarily unavailable", never
"withdrawn" and never a guess.

## How you notice

Nothing checks the ledger on a schedule. `reconstruct()` runs only during a
publication and a takeover. A baseline checkpoint runs its own check of the
whole history, and then writes. A ledger write also checks the log against the
witness before it appends, when the witness answers in time. On a signed ledger
it may check only from the last verified point, and once the ledger is fenced a
restriction is appended without asking the witness.

A publication is not an early warning. It promotes the shell before it first
reads the ledger, so on a damaged ledger it can fail with the new shell live and
the lease held. A write that succeeds does not prove that nothing was lost: see
"Not detected" below.

`RecoveryFailClosedError` and its subclasses report only the first problem found:

| Message | What it means |
| --- | --- |
| `S3 unavailable`, `Witness B unreachable` | Availability. Not damage by itself. |
| `S3 authorization failed` | A key or a permission. Not damage by itself. A read-only inspection of a damaged signed ledger can show only this, so treat it as possible damage. |
| `Log A truncated behind Witness B`, `Log A tail truncated`, `Missing Log A prefix`, `Log A checkpoint missing` | Entries are missing. The most dangerous case. |
| `Witness B head_hash mismatch at seq N` | Log A or Witness B was rewritten, or a write took the place of a lost entry. |
| `Witness B fork`, `Witness B gap`, `Witness B delete marker`, `Witness B version disappeared`, `Missing or hidden Witness B version`, `Invalid Witness B record`, `Witness B regressed behind verified head`, `Witness B anchor missing`, `Witness B checkpoint missing` | Witness B is damaged. |
| `Sequence gap in Log A`, `Listed object missing or changed`, `Invalid Log A checkpoint suffix`, `Checkpoint operation mismatch` | An entry or another object is missing or changed. |
| `Hash-chain fork at seq N`, `Corrupt entry_hash`, `Invalid Log A entry or digest`, `Epoch regression at seq N` | An entry was changed. |
| `Missing replayable payload blob`, `Corrupt payload blob digest`, `Missing payload metadata`, `Invalid proposal payload` | A payload is missing or changed. |
| `Invalid baseline checkpoint` | Without signed checkpoints: a checkpoint does not fit the witness, for example an empty or older Witness B. On a signed ledger: a reader built without the signed-checkpoint settings. The environment loader refuses to start that way in `staging` and `production`. |
| `Invalid signed checkpoint` | On a signed ledger: an empty or older Witness B, a missing or changed checkpoint segment, or a wrong ledger ID or public key. It sets the audit fence. |
| `Full audit required after ...` | On a signed ledger: `audit/fence.json` is set. Grants stop, and a restriction returns `witnessed: false`. A clean full `audit()` that can delete on R2 clears it. So does the same check inside `writeBaselineCheckpoint`, even if a later step of that call fails. A read-only inspection cannot pass while it is set. Never delete the object. |
| `Atomic decision mutex mismatch for ...`, `Invalid decision record`, `Decision key mismatch` | A `decisions/` object is missing, changed or disagrees with the log. |
| `Duplicate PROPOSE for op_id ... at seq N`, `Duplicate sequenced decision for op_id ...`, `ABORT ... ref_seq mismatch ...`, `COMMIT ... invalid proposal association ...` | Writers raced and the log itself is now invalid. No function removes an entry. |
| `Payload authentication failed` | Wrong or missing payload key or key label, or a `RAPT_ENVIRONMENT` different from the writer's. |
| `Ledger reconstruction failed` | Any other failure inside `reconstruct()`. |

Related signals:

- `recordRestriction` or `commitGrant` returns `witnessed: false`: the call could
  not confirm a witness record. It is not proof that the record did not arrive.
  The Log A entry exists. An unavailable witness causes this, and so does one
  too slow for a restriction's one-second limit. A refused key does not: it
  throws `StorageAuthError`, sometimes after the Log A entry was written. A
  signed ledger that is fenced after a failed check also returns it for a
  restriction, even with a refused Witness B key, because it does not read
  Witness B then.
- A restriction is also written while Witness B is unavailable or a signed
  ledger is fenced, without the primary hook's finalize step. A reconcile alone
  does not finalize the primary. See step 7 of "Safe to do".
- A signed instance that finds damage but cannot save `audit/fence.json` throws
  the storage error, not the damage error. Its later calls retry the save and
  refuse grants with `Full audit required after ...`. Until a save works, other
  instances are not fenced. Treat it as damage.
- A `COMMIT` that returns `witnessed: false` is already decided. See
  [a COMMIT the primary has not activated](stuck-shell-lease.md#a-commit-the-primary-has-not-activated).

**Not detected:**

- An empty or reset Witness B. Without a baseline checkpoint, a fresh
  `reconstruct()` succeeds. Restrictions in Log A still apply, but no commit
  does: each shows in `pendingLogACommits`. With one, a fresh `reconstruct()` or
  grant throws and sets the audit fence, but a fresh process's withdrawal that
  runs before that returns `witnessed: true`. While no fence is set, the next
  write that succeeds copies the log into the empty witness, and the reset
  disappears. Compare the witness head with your last record of it.
- Entries lost from the end of Log A that never reached Witness B, such as one
  that returned `witnessed: false`. `reconstruct()` can succeed, and the next
  write takes the lost sequence number. A withdrawal can be lost this way, so
  keep every request.
- On a signed ledger, damage below the last signed checkpoint. `reconstruct()`
  and writes can succeed. Only a full `audit()` finds it.

A fork is permanent: two different versions at one sequence, whichever is newer.

Outages and lock contention are also subclasses of `RecoveryFailClosedError`, so
sort by `err.name`. The calls named here are made by a protected operation, never
by hand:

| `err.name` | Meaning and next step |
| --- | --- |
| `RecoveryFailClosedError` | Treat as damage. One message with this name, `Witness B unreachable`, reports a witness read that failed and is not damage by itself. Either way, write nothing and escalate. |
| `StorageUnavailableError` | A store could not be reached. Not damage by itself. An inspection that hit it has failed. A write that threw it may still be recorded: read Log A before any repeat. If only Witness B is down, `recordRestriction` does not throw: it returns `witnessed: false`. |
| `StorageAuthError` | See [storage credential rotation](storage-credential-rotation.md). A read-only inspection of a signed ledger may throw it for damage: see step 6 of "Safe to do". |
| `ReconcileBusyError` | A reconciler holds the lock, or this one ran past its five minutes and may have done part of the work. Wait, then inspect again. |
| `PayloadDecryptionError` | Wrong or missing payload key or key label, or a different `RAPT_ENVIRONMENT`. Do not change the key. Escalate ([the ledger keys](README.md#the-ledger-keys)). |
| `PrimaryHookError` | `Failed to mark restriction pending`: nothing was written to Log A. `Failed to finalize witnessed restriction`: it is written and witnessed, but the primary is not final. Keep the block either way. |
| `ConditionalRequestConflictError` | Not damage by itself. For a ledger write, read the state, then repeat with the same `op_id` and arguments. From a publication or takeover, do not repeat it: read the lease and go to [stuck shell lease](stuck-shell-lease.md). |
| `StorageSizeError` | A request over 16 MiB was not sent. Not damage. |
| Any other name | Write nothing and escalate. |

## Safe to do

No protected workflow for this exists yet, so keep ledger repair frozen and
escalate. See [who runs live operations](README.md#who-runs-live-operations).

1. **Block first.** Immediately deny affected playback, printing, media access
   and new grants. If you cannot tell which cards or orders are affected, block
   the whole scope. Nothing in this repository serves or blocks playback or
   media. For printing, see
   [the print queue](print-vendor-outage.md#queue-during-the-outage). If the
   service cannot block, say so and escalate at once.
2. **Keep what comes in.** Keep every incoming withdrawal, deletion request,
   refund and dispute durably in the isolated service, outside the damaged
   ledger. Never call a restriction durable until it is saved. If the service
   cannot keep them, say so and escalate at once.
3. **Freeze ledger writers:** publisher, reconciler, takeover, checkpoint job, and
   any process that writes withdrawals or deletions to the ledger. Stop the
   processes. An audit fence does not do this: it still lets restrictions
   append. The intake in step 2 stays up and writes nothing to the ledger.
4. **Note what you know:** the first error name and message, the time, and your
   last record of the witness head from before the incident. Change nothing in
   either store.
5. **Evidence and inspection.** A protected operation that does not exist yet
   must:
   - inspect as in [inspecting the ledger](README.md#inspecting-the-ledger). A
     failed witness read fails the inspection. On a damaged witness `getHead()`
     throws: record the error name.
   - run `reconstruct()` with the production cipher. A ledger built without one
     throws `Payload cipher required`.
   - copy to private storage, with list and get only: `log/`, `decisions/`,
     `payloads/`, every version of every `witness/` object, `checkpoints/`,
     `checkpoint-segments/`, `checkpoint-index/`, `pending/`, `audit/` and
     `locks/`.
   - after the copy, run a full `audit()` from a fresh reader.
6. **Then, by result.** Today each of these ends frozen and escalated.
   - **Witness unreachable or key refused:** not damage by itself. The block
     stays. Inspect again once access is back. A refused key while inspecting a
     signed ledger may be damage instead: keep writers stopped, copy the
     evidence and escalate. Do not rotate or revoke a key on that sign alone.
   - **It succeeds, but `witnessedSeq < logASeq` or there are orphaned or pending
     decisions:** the protected operation may call
     `reconcilePendingDecisions(state.epoch)` only after every check in
     [before you reconcile](#before-you-reconcile).
   - **Any other error:** write nothing. Escalate to the owner. No function
     repairs, restores or truncates the ledger. The one repair the code can
     verify is putting back a byte-identical original object. The owner decides
     that, and it needs a protected operation too.
7. **Record the kept restrictions, only once the history is shown intact**, as
   [before you reconcile](#before-you-reconcile) requires. The protected
   operation calls `recordRestriction` for each one until it returns
   `witnessed: true`, with the current verified epoch. Each request keeps one
   `op_id`, `op_type` and payload from its first attempt on. The operation then
   verifies the primary finalization separately.

## Before you reconcile

Reconciling writes. It can make a loss permanent. The takeover, the manual
lease release and `writeBaselineCheckpoint` write too. A baseline checkpoint is
not an inspection: after its own full pass it lifts the audit fence, can
reconcile, and commits. It compares nothing with your record. Before a
protected operation does any of these:

- the blocks are in place, incoming requests are being kept, and other ledger
  writers are stopped;
- the inspection passed: every witness read succeeded and `reconstruct()`
  succeeded. On a signed ledger, a full `audit()` from a fresh reader succeeded
  too;
- both checks below pass.

A run of the operator CLI is not this inspection and does not clear anyone to
reconcile or write ([why](README.md#inspecting-the-ledger)).

If any of this fails, or you cannot tell, write nothing, keep the blocks and
escalate.

1. **It is not an erasure in disguise.** A reset witness plus a shortened log can
   also reconstruct cleanly. Compare with your last record from before the
   incident. The witness head must not be older than it, and Log A must still
   have that `head_hash` at that sequence
   (`log/seq-<sequence, 12 digits>.json`, field `entry_hash`). An empty or older
   head, or no record, fails this check. A fresh process remembers no earlier
   head: after `Witness B regressed`, its `audit()` can pass, and lift the
   fence, when Witness B did lose records.
2. **The entries after the record are accounted for.** An older matching head
   establishes only the recorded prefix. If erasure is suspected, the latest
   verified height is unknown, or the tail after your record cannot be accounted
   for, do not append or reconcile.

After a leaked or misused storage key there is a third check:

3. **Everything new is yours.** Confirm that you made every Log A entry and
   `decisions/` object since your last record. The checks above cannot tell. If
   you cannot confirm it, keep writers stopped and escalate.

Reconcile sequences orphaned decisions and witnesses the whole tail, including a
restriction or proposal at the very end. It does not finalize the primary. A
`COMMIT` that it drives forward still owes
[primary activation](stuck-shell-lease.md#a-commit-the-primary-has-not-activated).
If another reconciler holds the lock, it throws `ReconcileBusyError`: see
[the reconcile lock](stuck-shell-lease.md#the-reconcile-lock).

## Never safe

- **Writing to a ledger that reports truncation or a gap, even an urgent
  withdrawal or deletion.** Block it where it is served and keep the request. Do
  not work around a refused write with another process or during a witness
  outage. A write that reports `witnessed: false` still appended. Reconcile,
  takeover and publishing all write.
- **Appending or reconciling because an old record still matches.** While Witness
  B is down, or once a signed ledger is fenced, a fresh process does not see how
  long the log was. Its restriction is accepted with `witnessed: false` and can
  take a lost sequence number. The ledger then fails with
  `Witness B head_hash mismatch`. Keep the block and the durable retry record,
  and write only once the intact history is established.
- Taking a later successful `reconstruct()` or write as a pass after a failed
  witness read or a suspected erasure.
- Resetting, emptying or repointing Witness B, or pointing either store at
  another bucket or prefix. An empty store can pass the checks and forget
  withdrawals or commits.
- Calling `witnessEntry` or `commitHead` to clear an error. Neither repairs
  damage, and a record written to Witness B cannot safely be taken back.
- Editing or deleting anything under `log/`, `decisions/`, `payloads/`,
  `checkpoints/`, `checkpoint-segments/`, `checkpoint-index/`, `pending/` or
  `audit/`. A `decisions/` object is the mutex, not a stale lock. Recomputing
  hashes only moves the error. Deleting `audit/fence.json` hides the failure and
  repairs nothing.
- Restoring an old Log A copy together with an equally old witness copy. The pair
  agrees with itself and plays cards withdrawn since.
- Deleting a B2 version, or uploading a "correct" one. A delete leaves a marker
  or hides a fork. An upload with different bytes is another fork.
- Running a repair from your own machine, your own script or a provider console.

## Confirm recovery

A protected operation must show all of these, from a fresh process. It does not
exist yet, so keep the blocks and escalate.

1. Every witness read succeeds and `reconstruct()` succeeds. On a signed ledger,
   a full `audit()` from a fresh reader succeeds too.
2. `pendingLogACommits` and `orphanedDecisions` are empty, and
   `witnessedSeq === logASeq`.
3. `logASeq` is at least the sequence you recorded, the entry at that sequence
   still has the `head_hash` you recorded, and every entry after it is accounted
   for. Success alone is not proof: a later write can hide a lost entry.
4. Every withdrawal and deletion made before or during the incident, including
   each one you kept, is in `withdrawnEditions`, `withdrawnCopies` or
   `deletedOrders`. Every refund and dispute hold is still in place. Compare them
   one by one in protected storage, not by set size.
5. The primary finalization of each pending restriction is verified. Every
   `COMMIT` from the incident is activated in the primary and its approval
   consumed, with the withdrawal blocks kept.
6. Outstanding deletion and cancellation work is done, or tracked with an owner.

Ledger writes for the kept restrictions start only after the history passes
[before you reconcile](#before-you-reconcile). Publishing restarts, and the
blocks are lifted, only after all six pass. A block that a withdrawal, deletion,
refund or dispute requires stays.

Code: `src/ledger/wal.ts`, `src/ledger/protocol.ts`, `src/ledger/witness.ts`.
Spec: §§2 and 3. PR 7 has drills for these cases (confirm after merge: PR 7).
