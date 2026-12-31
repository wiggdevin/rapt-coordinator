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

**No protected operation does all of this yet**
([superseding the receipt](#superseding-the-receipt)). Checked on 2026-12-31
against `rapt-private` `main` `0355e40`, PR 9 `b829cdf` (deletion fence), PR 4
`e4ea318` (database rules), PR 5 `3eccc4e` (mailer) and PR 14 `6cf395f`
(corrected receipt email). **On this page every PR number is a `rapt-private`
pull request.** None of the four had merged when checked.

## How you notice

Act on any one of these.

| You see | It means |
| --- | --- |
| `scanForOrphans` (PR 9) or `sweepMediaOrphans` (PR 5) lists a deleted order in `cleaned` (confirm after merge) | Media was found for it and removed. Open an incident even if the receipt reads `FINAL`. |
| `scanForOrphans` lists it in `failed` | The scan could not finish that order. Treat the media as still there. |
| A `deletion_receipt.reopen` audit row (confirm after merge: PR 4) | A copy was registered on an issued receipt, maybe by a worker. Check the row's `receipt_was` and the receipt's revisions. If the receipt was ever `FINAL`, stay on this page: it should now read `PROVISIONAL`. If it never was, use [a deletion that cannot finish](deletion-cannot-finish.md). |
| On `main`: `Orphaned internal objects/versions/multiparts found for X; refusing FINAL receipt`, and the receipt already says `FINAL` | Files are in our storage now. |
| A vendor, a team member or the customer says a copy still exists | Someone may hold a copy. |

**Save a scan result at once.** Do not count on a later scan to list the same
order again. The result has order IDs, not file names. Keep them in protected
storage and do not log them. If a run ends in an error, treat its result as
incomplete and escalate.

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
   and keep it private. Order IDs, receipt IDs (treat them like order IDs), storage
   keys and vendor asset IDs stay in protected storage. Never put them in this
   repository, a pull request or chat. **Never save the found file as
   evidence.** That makes one more copy.
3. **Get the copy deleted, with proof** dated after it was found.

   First make sure it is this order's copy (its prefix, asset ID or print job),
   not one that belongs to a newer order. If you cannot tell, do not delete or
   register anything. Keep access cut off and escalate.

   | Where it is | What to do |
   | --- | --- |
   | Our storage, under any key | Escalate. No protected operation removes it today, and a console is not the way to change production. Once PR 9 has merged, ask the Lead to have its orphan scan run (confirm after merge), then check that this copy is gone. |
   | AI vendor | Ask in writing and keep the written confirmation. |
   | Print vendor | Have a person ask and keep the written proof ([vendor cleanup](deletion-cannot-finish.md#vendor-cleanup)). Do not wait for the software to do it. Automatic expiry is not proof. |
   | A downloaded print file, on any device | Delete every copy. Record who did it, when, and on which device. |
   | Any other copy, such as one in a ticket, email or log | Delete it and record that. The receipt has no line for such a place, so tell the owner. |

   With PR 4, get proof dated after the copy is
   [registered](#superseding-the-receipt). Do not hold up the deletion for that:
   ask or check again afterwards. Record every date exactly as it was given.
4. **Find the cause.** Until it is known, other receipts may be wrong too.
   - In our storage: give the Lead the copy's creation time and any step taken
     by hand to unblock this order's deletion. Check the order's upload, job and
     deletion times against the limits in `docs/deletion/fence.md` (PR 9).
   - Outside: find which confirmation did not cover this copy, why the copy was
     never registered, or why its line said `not_applicable`.

## Superseding the receipt

The old `FINAL` revision stays unchanged, and a new `PROVISIONAL` revision
supersedes it. Only a protected operation may write that, and none is written
yet.

- **A copy at one of the receipt's three outside locations**, once PR 4 has
  merged, its database is live and it holds this order's receipt (confirm after
  merge): the operation registers the copy under that location, with the
  vendor's asset ID or a device label as its reference. Then check that the
  receipt reads `PROVISIONAL` and that the old `FINAL` is in the revisions.
- **Every other case, including a copy in our storage or a place the receipt
  has no line for:** leave the `FINAL` receipt as it is, write in the incident
  record that it is wrong, and escalate. Do not edit the receipt.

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
`finalizedAt` and a new verification time.

For a copy in our storage, no protected operation issues a corrected `FINAL`
yet. Keep the incident open and escalate.

## Telling the customer

The customer may have been told that everything was gone. Whether to tell them
now, how, and whether the law requires it is for the owner. Send nothing before
the owner decides.

- Check whether a `FINAL` email is still queued. If it is, have it held.
- `main` has no corrected receipt. Do not send one another way.
- PR 14 adds a corrected receipt (confirm after merge). It is off. Turning
  `allowCorrectedReceipts` on is the owner's decision. Nothing sends it yet.
- With PR 14, every revision sent after a `FINAL` must carry `revision` and
  `correctsRevision`. Check both before anything is sent.
- The customer may already have been erased, so there may be no address
  (confirm after merge: PR 4).

## Never safe

- Reopening the order. A repurchase gets a new order ID.
- Editing or deleting a receipt, a revision or an audit row by hand.
- Running `confirmExternalDeletion` or `finalizeSweepAndIssueReceipt` by hand
  for this order, for any reason, including to clean up or to issue the
  corrected `FINAL`.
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
- Later orphan scans stay empty. Ask the Lead to have them run.

Until both revisions are written, the incident stays open. Tell the owner.

Spec: §4.
