# Witness fork or gap: the ledger refuses to proceed

The ledger is Log A (every entry, hash-chained) plus Witness B (an independent
record of the head). `reconstruct()` checks one against the other. Do not take
a passing `reconstruct()` as proof that nothing was lost: compare with your last
record of the witness head ([before you reconcile](#before-you-reconcile)).
Customers should see "temporarily unavailable", never "withdrawn" and never a
guess.

## How you notice

A problem can show as a thrown error from a publication, a takeover, a
baseline checkpoint or a ledger write, or as `witnessed: false`. Also run the
checks under "Always check" below, with or without an error. A publication, a
takeover and a baseline checkpoint all write, so never run one to test the
ledger. If a publication fails with a ledger error, check whether the new shell
is live and whether the lease is held
([stuck shell lease](stuck-shell-lease.md)).

`RecoveryFailClosedError` and its subclasses report only the first problem found:

| Message | What it means |
| --- | --- |
| `S3 unavailable`, `Witness B unreachable` | Availability. Not damage by itself. |
| `S3 authorization failed` | A key or a permission. Not damage by itself. From a read-only inspection of a signed ledger, treat it as possible damage. |
| `Log A truncated behind Witness B`, `Log A tail truncated`, `Missing Log A prefix`, `Log A checkpoint missing` | Entries are missing. The most dangerous case. |
| `Witness B head_hash mismatch at seq N` | Log A or Witness B was rewritten, or an entry was lost. |
| `Witness B fork`, `Witness B gap`, `Witness B delete marker`, `Witness B version disappeared`, `Missing or hidden Witness B version`, `Invalid Witness B record`, `Witness B regressed behind verified head`, `Witness B anchor missing`, `Witness B checkpoint missing` | Witness B is damaged. |
| `Sequence gap in Log A`, `Listed object missing or changed`, `Invalid Log A checkpoint suffix`, `Checkpoint operation mismatch` | An entry or another object is missing or changed. |
| `Hash-chain fork at seq N`, `Corrupt entry_hash`, `Invalid Log A entry or digest`, `Epoch regression at seq N` | An entry was changed. |
| `Missing replayable payload blob`, `Corrupt payload blob digest`, `Missing payload metadata`, `Invalid proposal payload` | A payload is missing or changed. |
| `Invalid baseline checkpoint` | Without signed checkpoints: a checkpoint does not fit the witness, for example an empty or older Witness B. On a signed ledger: a reader built without the signed-checkpoint settings. Check those settings before you call it damage. |
| `Invalid signed checkpoint` | On a signed ledger: an empty or older Witness B, a missing checkpoint segment, a changed one of the newest checkpoint, or a wrong ledger ID or public key. Stop publishing, check the settings and escalate. |
| `Full audit required after ...` | On a signed ledger, stop every ledger writer, the checkpoint job included. Keep every withdrawal and deletion, and escalate. Never delete `audit/fence.json`. |
| `Atomic decision mutex mismatch for ...` | A `decisions/` object is missing, changed or disagrees with the log, or the reader has wrong or missing checkpoint settings. Check the ledger ID and public key against their records. Write nothing and escalate. |
| `Decision signing key required`, `Decision key mismatch` | The checkpoint signing key, which also signs decisions, is missing or does not match the public key. Check the settings. Write nothing and escalate. |
| `Duplicate PROPOSE for op_id ... at seq N`, `Duplicate sequenced decision for op_id ...`, `ABORT ... ref_seq mismatch ...`, `COMMIT ... invalid proposal association ...` | The log itself is invalid. Write nothing and escalate. |
| `Payload authentication failed` | Wrong or missing payload key or key label, or a `RAPT_ENVIRONMENT` different from the writer's. |
| `Ledger reconstruction failed` | Any other failure inside `reconstruct()`. |

Related signals:

- `recordRestriction` or `commitGrant` returns `witnessed: false`: the call could
  not confirm a witness record. It is not proof that the record did not arrive.
  The Log A entry exists.
- After `StorageAuthError` from either call, read Log A before anything is
  retried.
- For every restriction that returned `witnessed: false`, follow step 7 of
  "Safe to do".
- An `onCacheEvent` event of kind `decision-proof` means that a `decisions/`
  object was not accepted. Do not take empty `orphanedDecisions` as proof that
  there is none. Escalate.
- On a signed ledger, treat a storage error followed by
  `Full audit required after ...` as damage. Stop every ledger writer.
- A `COMMIT` that returns `witnessed: false` is already decided. See
  [a COMMIT the primary has not activated](stuck-shell-lease.md#a-commit-the-primary-has-not-activated).

**Always check:**

- Before any write, compare the witness head with your last record of it. If it
  is empty or older, or you have no record, write nothing and escalate.
- Keep every incoming request, whatever the ledger answers.
- On a signed ledger, require a full `audit()` from a fresh reader. Do not take
  a successful `reconstruct()` or write as proof.

Treat a fork as permanent: write nothing and escalate.

Outages and lock contention are also subclasses of `RecoveryFailClosedError`, so
sort by `err.name`. The calls named here are made by a protected operation, never
by hand:

| `err.name` | Meaning and next step |
| --- | --- |
| `RecoveryFailClosedError` | Treat as damage. One message with this name, `Witness B unreachable`, reports a witness read that failed and is not damage by itself. Either way, write nothing and escalate. |
| `StorageUnavailableError` | A store could not be reached. Not damage by itself. An inspection that hit it has failed. A write that threw it may still be recorded: read Log A before any repeat. For a restriction that returned `witnessed: false`, follow step 7 of "Safe to do". |
| `StorageAuthError` | See [storage credential rotation](storage-credential-rotation.md). From a read-only inspection of a signed ledger, treat it as possible damage: see step 6 of "Safe to do". |
| `ReconcileBusyError` | A reconciler holds the lock, or this run stopped part way and may have done part of the work. Wait, then inspect again. |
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
   processes: only a stopped process counts as frozen. The intake in step 2
   stays up and writes nothing to the ledger.
4. **Note what you know:** the first error name and message, the time, and your
   last record of the witness head from before the incident. Change nothing in
   either store.
5. **Evidence and inspection.** A protected operation that does not exist yet
   must:
   - inspect as in [inspecting the ledger](README.md#inspecting-the-ledger). A
     failed witness read fails the inspection. On a damaged witness `getHead()`
     throws: record the error name.
   - check the ledger ID and public key of a signed ledger against their
     records, then run `reconstruct()` with them and the production cipher. A
     ledger built without a cipher throws `Payload cipher required`.
   - copy to private storage, with list and get only: `log/`, `decisions/`,
     `payloads/`, every version of every `witness/` object, `checkpoints/`,
     `checkpoint-segments/`, `checkpoint-index/`, `pending/`, `audit/` and
     `locks/`.
   - after the copy, run a full `audit()` from a fresh reader.
6. **Then, by result.** Today each of these ends frozen and escalated.
   - **Witness unreachable or key refused:** not damage by itself. The block
     stays. Inspect again once access is back. Treat a refused key while
     inspecting a signed ledger as possible damage: keep writers stopped, copy
     the evidence and escalate. Do not rotate or revoke a key on that sign
     alone.
   - **It succeeds, but `witnessedSeq < logASeq` or there are orphaned or pending
     decisions:** the protected operation may call
     `reconcilePendingDecisions(state.epoch)` only after every check in
     [before you reconcile](#before-you-reconcile).
   - **Any other error:** write nothing. Escalate to the owner. No repair tool
     exists. Any repair is the owner's decision and needs a protected
     operation.
7. **Record the kept restrictions, only once the history is shown intact**, as
   [before you reconcile](#before-you-reconcile) requires. The protected
   operation calls `recordRestriction` for each one until it returns
   `witnessed: true`, with the current verified epoch. Each request keeps one
   `op_id`, `op_type` and payload from its first attempt on. The operation then
   verifies the primary finalization separately.

## Before you reconcile

Reconciling writes. So do the takeover, the manual lease release and
`writeBaselineCheckpoint`. Treat every such write as permanent. A baseline
checkpoint is not an inspection. Before a protected operation does any of these:

- the blocks are in place, incoming requests are being kept, and other ledger
  writers are stopped;
- the inspection passed: every witness read succeeded and `reconstruct()`
  succeeded. On a signed ledger, a full `audit()` from a fresh reader succeeded
  too;
- both checks below pass.

A run of the operator CLI is not this inspection and does not clear anyone to
reconcile or write ([inspecting the ledger](README.md#inspecting-the-ledger)).

If any of this fails, or you cannot tell, write nothing, keep the blocks and
escalate.

1. **Your recorded history is still there.** Compare with your last record from
   before the incident. The witness head must not be older than it, and Log A
   must still have that `head_hash` at that sequence
   (`log/seq-<sequence, 12 digits>.json`, field `entry_hash`). An empty or older
   head, or no record, fails this check. Do not take a passing `audit()` as
   proof after `Witness B regressed`: keep writers stopped. This check still has
   to pass.
2. **The entries after the record are accounted for.** An older matching head
   establishes only the recorded prefix. If erasure is suspected,
   the latest verified height is unknown, or the tail after your record cannot
   be accounted for, do not append or reconcile.

After a leaked or misused storage key there is a third check:

3. **Everything new is yours.** Confirm that you made every Log A entry and
   `decisions/` object since your last record. If you cannot confirm it, keep
   writers stopped and escalate.

Reconciling does not finalize the primary. Verify the primary finalization of
each restriction afterwards. A `COMMIT` that a reconcile drives forward still
owes
[primary activation](stuck-shell-lease.md#a-commit-the-primary-has-not-activated).
If another reconciler holds the lock, it throws `ReconcileBusyError`: see
[the reconcile lock](stuck-shell-lease.md#the-reconcile-lock).

## Never safe

- **Writing to a ledger that reports truncation or a gap, even an urgent
  withdrawal or deletion.** Block it where it is served and keep the request. Do
  not work around a refused write in any way. Count a write that reports
  `witnessed: false` as appended. Reconcile, takeover and publishing all write.
- **Appending or reconciling because an old record still matches.** While
  Witness B is down, or once a signed ledger is fenced, do not write. Keep the
  block and the durable retry record, and write only once the intact history is
  established.
- Taking a later successful `reconstruct()` or write as a pass after a failed
  witness read or a suspected erasure.
- Resetting, emptying or repointing Witness B, or pointing either store at
  another bucket or prefix.
- Writing to Witness B by any call of your own. Treat a record written to
  Witness B as permanent.
- Editing or deleting anything under `log/`, `decisions/`, `payloads/`,
  `checkpoints/`, `checkpoint-segments/`, `checkpoint-index/`, `pending/` or
  `audit/`. Never delete `audit/fence.json`. A `decisions/` object is the mutex,
  not a stale lock. Never recompute hashes.
- Restoring an old copy of Log A or of Witness B.
- Deleting a B2 version, or uploading a "correct" one.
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
   for. Success alone is not proof.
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
