# A copy found after a `FINAL` receipt

A `FINAL` deletion receipt says that every digital copy of the order's media is
gone. If a copy then turns up, the receipt is wrong. Treat that as an incident,
not as a retry.

- Use this page if any revision of the receipt was `FINAL`, or if you cannot
  establish its history. If no revision was ever `FINAL`, use
  [a deletion that cannot finish](deletion-cannot-finish.md) instead.
- The receipt covers digital files only. A printed card that turns up is not
  this incident.

The Lead's rule for this case:

- The order stays closed and never reopens.
- An append-only incident record is made.
- A new `PROVISIONAL` revision supersedes the `FINAL` one and names it. A `FINAL`
  revision is never edited or deleted.
- After a new verification, a corrected `FINAL` follows. Like any `FINAL`, it
  needs the time our storage was verified, every outside copy confirmed, and a
  finalization time no earlier than its issue time.
- The highest revision number is the current receipt.
- Whether a corrected receipt is emailed is the owner's decision. It is off by
  default, and the operator is to be alerted.

**Today no protected operation does all of this**
([superseding the receipt](#superseding-the-receipt)). The exported fence saves
its first receipt during finalization. Its receipts have no revision number. The
separate in-memory deletion store creates a `PROVISIONAL` revision at initiation
and records incidents. No protected production operation exists. Checked on
2026-12-31 against `rapt-private` `main` `ec48dfa`, which has `rapt-private`
PR 14 (corrected receipt email). `rapt-private` PRs 4, 5 and 9 closed without
merging.

## How you notice

Act on any one of these.

| You see | It means |
| --- | --- |
| On `main`: `Orphaned internal objects/versions/multiparts found for X; refusing FINAL receipt`, and the receipt already says `FINAL` | Files are in our storage now. |
| A vendor, a team member or the customer says a copy still exists | Someone may hold a copy. |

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
2. **Start the incident record.** It is append-only: add entries, and never
   change or remove one. Write down:
   - when the copy was found, how and by whom
   - where it is: our storage, the AI vendor, a downloaded print file, the print
     vendor, or somewhere else
   - before anything is deleted: its storage key, vendor asset ID or device
     label, and when it was made
   - the receipt's ID, the affected `FINAL` revision (its number, where there is
     one), status, `finalizedAt` and three copy lines as they read now, and
     whether the customer was emailed it
   - each action from here on, with its time

   No durable place holds this record yet. The in-memory store's incidents hold
   only a revision number, a time, copy IDs and a file count, and a restart
   loses them. Ask the Lead where the record goes and keep it private. Order
   IDs, receipt IDs (treat them like order IDs), storage keys and vendor asset
   IDs stay in protected storage. Never put them in this repository, a pull
   request or chat. **Never save the found file as evidence.** That makes one
   more copy.
3. **Get the copy deleted, with proof** dated after it was found.

   First make sure it is this order's copy (its prefix, asset ID or print job),
   not one that belongs to a newer order. If you cannot tell, do not delete or
   register anything. Keep access cut off and escalate.

   | Where it is | What to do |
   | --- | --- |
   | Our storage, under any key | Escalate. No protected operation removes it today, and a console is not the way to change production. |
   | AI vendor | Ask in writing and keep the written confirmation. |
   | Print vendor | Have a person ask and keep the written proof ([vendor cleanup](deletion-cannot-finish.md#vendor-cleanup)). Do not wait for the software to do it. Automatic expiry is not proof. |
   | A downloaded print file, on any device | Delete every copy. Record who did it, when, and on which device. |
   | Any other copy, such as one in a ticket, email or log | Delete it and record that. The receipt has no line for such a place, so tell the owner. |

   Record every date exactly as it was given.
4. **Find the cause.** Until it is known, other receipts may be wrong too.
   - In our storage: give the Lead the copy's creation time and any step taken
     by hand to unblock this order's deletion. Check the order's upload, job and
     deletion times against the limits in `src/deletion/horizon.ts`
     (`rapt-private`).
   - Outside: find which confirmation did not cover this copy, why the copy was
     never registered, or why its line said `not_applicable`.

## Superseding the receipt

The old `FINAL` revision stays unchanged, and a new `PROVISIONAL` revision
supersedes it. Only a protected operation may write that, and today there is
none. Write in the incident record which `FINAL` revision it supersedes, or is
to supersede.

- **Wherever the copy is:** leave the `FINAL` receipt as it is, write in the
  incident record that it is wrong, and escalate. Do not edit the receipt.

### The corrected `FINAL`

All of this comes first:

- Everything in
  [before any FINAL](deletion-cannot-finish.md#before-any-final) holds again.
- The copy is gone, with proof dated after it was found.
- Our storage was listed again after that and is empty: objects, versions,
  multipart uploads and temporary files.
- The cause is known and fixed.

No protected operation issues a corrected `FINAL` yet. Keep the incident open
and escalate.

## Telling the customer

The customer may have been told that everything was gone. Whether to tell them
now, how, and whether the law requires it is for the owner. Send nothing before
the owner decides.

- Check whether a `FINAL` email is still queued. If it is, have it held.
- Before anything is sent, check yourself what was already sent for this receipt.
  Do not rely on the software to stop a second send.
- `main` can render a corrected receipt. It is off. Turning
  `allowCorrectedReceipts` on is the owner's decision. Main contains a working
  Resend sender and webhook handler. No production mail host exists yet. Do not
  send a correction another way.
- Every revision sent after a `FINAL` must carry `revision`,
  `correctsRevision` and `correctionOpenedAt`, which is when the superseding
  `PROVISIONAL` revision was recorded. Take them from the revision history,
  never from the latest record alone. If the history is unclear, send nothing
  and escalate. A corrected `FINAL` must be verified and finalized no earlier
  than `correctionOpenedAt`.

## Never safe

- Reopening the order. A repurchase gets a new order ID.
- Editing or deleting a receipt, a revision or an audit row by hand.
- Running `confirmExternalDeletion` or `finalizeSweepAndIssueReceipt` by hand
  for this order, for any reason, including to clean up or to issue the
  corrected `FINAL`.
- Taking a receipt that still reads `FINAL` as proof that nothing is wrong.
- Counting a confirmation given before the copy was found, or marking a line
  `confirmed` or `not_applicable` without new proof.
- Copying the found media anywhere.
- Sending a revision that follows a `FINAL` one without `correctsRevision` and
  `correctionOpenedAt`.
- Writing to the customer without the owner's decision.

## Confirm recovery

The incident stays open until all of this is true:

- The copy is gone, with proof dated after it was found.
- Our storage was listed empty after that.
- The cause is known and fixed.
- A superseding `PROVISIONAL` revision names the `FINAL` one it corrects.
- The highest revision is the corrected `FINAL`.
- Every earlier revision is unchanged.
- The append-only incident record exists and names the affected revision.
- The owner's decision about the customer is recorded.
- Later orphan scans stay empty. No protected workflow runs these scans yet, so
  escalate.

If any of these cannot be established, keep the incident open and tell the
owner.

Spec: §4.
