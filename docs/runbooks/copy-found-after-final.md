# A copy found after a `FINAL` receipt

A `FINAL` deletion receipt says that every digital copy of the order's media is
gone. If a copy then turns up, the receipt is wrong. Treat that as an incident,
not as a retry.

- If the receipt has never been `FINAL`, use
  [a deletion that cannot finish](deletion-cannot-finish.md) instead. A receipt
  that went back to `PROVISIONAL` because of this copy stays on this page.
- The receipt covers digital files only. A printed card that turns up is not
  this incident.

The Lead's rule for this case:

- The order stays closed.
- An incident is recorded.
- A new `PROVISIONAL` revision supersedes the `FINAL` one. A `FINAL` revision is
  never edited.
- A corrected `FINAL` follows, after a new verification.
- Whether a corrected receipt is emailed automatically is the owner's decision.
  It is to be off by default.

**The code cannot do all of this yet**
([superseding the receipt](#superseding-the-receipt)). Checked on 2026-12-31
against `rapt-private` `main` `0355e40`, PR 9 `b829cdf` (deletion fence), PR 4
`e4ea318` (database rules), PR 5 `3eccc4e` (mailer) and PR 14 `6cf395f`
(corrected receipt email). **On this page every PR number is a `rapt-private`
pull request.** None of the four had merged when checked. The fence on `main`
has only in-memory stores, and nothing calls it.

## How you notice

No alert or list shows this, and nothing schedules a check.

| You see | It means |
| --- | --- |
| `scanForOrphans` (PR 9) or `sweepMediaOrphans` (PR 5) lists a deleted order in `cleaned` (confirm after merge) | Media was found for it and removed. A `FINAL` receipt stays `FINAL`. |
| `scanForOrphans` lists it in `failed` | The scan could not finish that order. Treat the media as still there. |
| A `deletion_receipt.reopen` audit row (confirm after merge: PR 4) | A copy was registered after `FINAL`, maybe by a worker. The receipt is `PROVISIONAL` again. |
| On `main`: `Orphaned internal objects/versions/multiparts found for X; refusing FINAL receipt`, and the receipt already says `FINAL` | Files are in our storage now. The receipt did not change. |
| A vendor, a team member or the customer says a copy still exists | Someone may hold a copy. |

**Save a scan result at once.** The scan removes what it finds and leaves a
`FINAL` receipt as it was, so the next scan can come back empty. It returns
order IDs, not file names. Keep them in protected storage and do not log them.
PR 5's scan has no `failed` list: one error ends the whole run, and the IDs it
had already cleaned are lost.

## Safe to do

No protected workflow exists for any step here that touches live data. Escalate
at once to the Lead and the owner, and keep finalization and receipt
confirmation frozen. See
[who runs live operations](README.md#who-runs-live-operations).

1. **[Block first](README.md#rules-for-every-incident), then cut off the copy.**
   If anyone can still open it, through a link, a shared folder or a vendor
   account, end that access. The order stays closed to new upload grants and
   promotions. Never reopen it. If a `FINAL` email may still be queued,
   escalate now to have it held ([telling the customer](#telling-the-customer)).
2. **Start the incident record.** Write down:
   - when the copy was found, how and by whom
   - where it is: our storage, the AI vendor, a downloaded print file, the print
     vendor, or somewhere else
   - before anything is deleted: its storage key, vendor asset ID or device
     label, and when it was made
   - the receipt's ID, status, `finalizedAt` and three copy lines as they read
     now, and whether the customer was emailed it
   - each action from here on, with its time

   Neither repository has a place for this record. Ask the Lead where it goes
   and keep it private. Order IDs, receipt IDs (they contain the order ID), storage
   keys and vendor asset IDs stay in protected storage. Never put them in this
   repository, a pull request or chat. **Never save the found file as
   evidence.** That makes one more copy.
3. **Get the copy deleted, with proof** dated after it was found.

   First make sure it is this order's copy (its prefix, asset ID or print job),
   not one that belongs to a newer order. If you cannot tell, do not delete or
   register anything. Keep access cut off and escalate.

   | Where it is | What to do |
   | --- | --- |
   | Our storage, under any key | Escalate. No protected operation removes it today, and a console is not the way to change production. Once PR 9 has merged and something runs it, its orphan scan removes what is under the order's `orders/`, `staging/` or `tmp/` prefix. |
   | AI vendor | Ask in writing and keep the written confirmation. |
   | Print vendor | Have a person ask and keep the written proof. `requestDeletion` only ever answers `outstanding`, and a [cleanup job](deletion-cannot-finish.md#vendor-cleanup) that already exists is not queued again. Automatic expiry is not proof. |
   | A downloaded print file, on any device | Delete every copy. Record who did it, when, and on which device. |
   | Any other copy, such as one in a ticket, email or log | Delete it and record that. The receipt has no line for such a place, so tell the owner. |

   With PR 4, proof counts only if it is dated after the copy was
   [registered](#superseding-the-receipt). Do not hold up the deletion for that:
   ask or check again afterwards. Never change a date.
4. **Find the cause.** Until it is known, other receipts may be wrong too.
   - In our storage: one of the limits behind the deletion horizon may not have
     held. They are token lifetime, job runtime, upload transfer time and
     transaction delay (`docs/deletion/fence.md` in PR 9). Check also for
     `releaseAbandonedCopy` on a process that was still running, and for a copy
     that storage finished after its reply was lost.
   - Outside: find which confirmation did not cover this copy, why the copy was
     never registered, or why its line said `not_applicable`.

## Superseding the receipt

| The copy is | `main` today | With PR 9 (fence) | With PR 4 (database rules) |
| --- | --- | --- | --- |
| In our storage | Nothing supersedes the receipt | The scan removes the files. The receipt stays `FINAL` | An internal copy cannot be registered once deletion has started. Nothing reopens the receipt |
| Outside | Nothing records a found copy | `updateExternalCopy` leaves a `FINAL` receipt unchanged | Registering it in `registered_media_copies` sets that line to `outstanding` and the receipt to `PROVISIONAL`, adds a row to `deletion_receipt_revisions`, and writes `deletion_receipt.reopen` to the audit log |

- **A copy at one of the receipt's three outside locations**, once PR 4 has
  merged, its database is live and it holds this order's receipt (confirm after
  merge): a protected operation, not written yet, registers the copy under that
  location, with the vendor's asset ID or a device label as its reference. The
  old `FINAL` stays in the revisions. Then check that the receipt reads
  `PROVISIONAL`. With no receipt row there, registering reopens nothing.
- **Every other case, including a place the receipt has no line for:** the
  `FINAL` receipt stays as it is. The incident record is then the only thing that
  says it is wrong. Escalate that, and do not edit the receipt.

### The corrected `FINAL`

All of this comes first:

- Everything in
  [before any FINAL](deletion-cannot-finish.md#before-any-final) holds again.
- The copy is gone, with proof dated after it was found (with PR 4, after it was
  registered).
- Our storage was listed again after that and is empty: objects, versions and
  multipart uploads, and temporary files with PR 9.
- The cause is known and fixed.

With PR 4, a protected operation (not written yet) would then, in one
transaction, add a `copy_deletion_confirmations` row for each newly registered
copy, set its line to `confirmed`, and set the receipt to `FINAL` with a new
`finalizedAt` and a new verification time. The database refuses a confirmation
older than the registration.

PR 9 has no call that verifies a `FINAL` order again and records the result. So
for a copy in our storage there is no way to issue a corrected `FINAL` yet.

## Telling the customer

The customer may have been told that everything was gone. Whether to tell them
now, how, and whether the law requires it is for the owner. Send nothing before
the owner decides.

- A `FINAL` email that is still queued may go out anyway: reopening a receipt
  cancels nothing.
- On `main` there is no corrected receipt. The template cannot say which receipt
  it corrects, and its idempotency key is only the receipt ID and the status. So
  a second `FINAL` has the same key as the first: PR 4's outbox refuses a second
  row with it, and PR 5's mailer does not send a key twice. Do not invent a key
  to get around this.
- PR 14 adds a corrected receipt with its own key (confirm after merge). It is
  off: it renders only if the send config sets `allowCorrectedReceipts: true`,
  and turning that on is the owner's decision. Nothing sends it yet.
- With PR 14, every revision sent after a `FINAL` must carry `revision` and
  `correctsRevision`. Without `correctsRevision` it goes out as an ordinary
  receipt, even while corrections are off, or is refused for reusing a key.
- PR 4's notes have the customer erased once the receipt email has ended. The
  database then refuses any email for them, so there may be no address.

## Never safe

- Reopening the order. A repurchase gets a new order ID.
- Editing or deleting a receipt, a revision or an audit row by hand.
- Calling `confirmExternalDeletion` while the receipt says `FINAL`. On `main` it
  rewrites that line of the `FINAL` receipt.
- Running `finalizeSweepAndIssueReceipt` to clean up. On `main` it
  **overwrites** the `FINAL` receipt under the same ID. With PR 9 it returns the
  old receipt and removes nothing.
- Taking an empty second scan, or a receipt that still reads `FINAL`, as proof
  that nothing is wrong.
- Counting a confirmation given before the copy was found, or marking a line
  `confirmed` or `not_applicable` without new proof.
- Copying the found media anywhere.
- Sending a revision that follows a `FINAL` one without `correctsRevision`.
- Writing to the customer without the owner's decision.

## Confirm recovery

The incident stays open until all of this is true:

- The copy is gone, with proof dated after it was found (with PR 4, after it was
  registered).
- Our storage was listed empty after that.
- The cause is known and fixed.
- A `PROVISIONAL` revision and then a corrected `FINAL` follow the old `FINAL`,
  which is unchanged in the history.
- The owner's decision about the customer is recorded.
- Later orphan scans stay empty. Nothing runs them yet.

Where the code cannot write the revisions, the incident cannot be closed. Keep
it open and say so to the owner.

Spec: §4.
