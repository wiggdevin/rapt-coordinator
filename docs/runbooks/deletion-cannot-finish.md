# A deletion that cannot finish

Customer media deletion is `RaceFreeDeletionFence` in `rapt-private`
(`src/deletion/fence.ts`). The print vendor's copy is `requestDeletion` here. No
protected workflow runs the fence yet.

`DELETING` is final. The exported fence saves its first receipt during
finalization. The separate in-memory deletion store creates a `PROVISIONAL`
revision at initiation and records incidents. No protected production operation
exists. Where this page does not say which, it means the fence.

With the fence, a missing receipt is not proof that no deletion started.
`finalizeSweepAndIssueReceipt` saves the first one. That receipt is
`PROVISIONAL` while any outside digital copy (AI vendor, downloaded print
composite, print vendor) is `outstanding`, and `FINAL` once none is, which can
be on the first run.

## How you notice

You see an error, a receipt that stays `PROVISIONAL`, or an order that stays
`DELETING` with no receipt. Do not wait for an alert.

| Error | Cause |
| --- | --- |
| A store error from `initiateDeletion`, order `DELETING` with `durableDeleteRecorded: false` | `DELETE_ORDER` is not confirmed. It may or may not be in the ledger. |
| `Order X still draining N promotions` | A copy has not drained. |
| `Deletion horizon not yet elapsed for X; ... before T` | An upload grant may still be valid. `T` is in epoch milliseconds. |
| `Deletion verification failed: N objects/versions/multiparts remain` | Storage did not empty. |
| `No deletion receipt for X` | The receipt was never saved. |
| `Orphaned internal objects/versions/multiparts found for X; refusing FINAL receipt` | Objects are still under the order's prefixes. |
| `missing_dispatcher` from a `print.vendor-deletion` job | No deletion ticket can be opened with the print vendor. |

## Safe to do

No protected workflow for this exists yet, so keep finalization and receipt
confirmation frozen and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

1. **Block first.** Deny playback, printing, media access and new grants for the
   order at once, revoke artwork access, and keep the deletion request durably.
   Do not acknowledge it as recorded until it is saved. Do not assume that
   anything does these for you. Check each one, and escalate at once.
2. **Get the vendor cleanup scheduled.** Do not wait for finalization. See
   [vendor cleanup](#vendor-cleanup).
3. Only then investigate. Reading the order and its receipt needs a protected
   inspection, which does not exist yet.

### Before any FINAL

A protected deletion operation does not exist yet. It must show all of this:

- The order is `DELETING` or `DELETED`, its generation was raised, and no new
  token is issued.
- `DELETE_ORDER` is in the ledger with `witnessed: true`, and the primary shows it
  finalized.
- Cancellation was attempted for every AI and print job.
- Positive evidence that every registered promotion and accepted storage copy has
  drained.
- The full wait has passed: the maximum token lifetime, job runtime, upload
  time, clock difference and delay in saving `DELETING`, added together, or the
  recorded horizon if that is longer.
- The order's `orders/`, `staging/` and `tmp/` prefixes were swept twice, and
  objects, versions, multipart uploads and temporary copies are verified empty.
- Recurring orphan scans are running.
- Independent proof is on file for every external digital copy.

If any of this cannot be shown, leave the receipt `PROVISIONAL` and escalate.

`finalizeSweepAndIssueReceipt` and `confirmExternalDeletion` are not checks:
both write, and either can write `FINAL`. Make neither call until you hold
proof of every item above.

Every fence must use the same `maxGrantHorizonMs` as the code that issues
upload grants. Check this before a deletion starts. Today a fence with no
value set uses 5 minutes.

### By symptom

These are also requirements on that operation:

- **Not confirmed:** check the ledger is healthy
  ([witness fork or gap](witness-fork-or-gap.md)), then call
  `initiateDeletion(orderId)` again. It does not raise the generation twice. The
  store's ledger write must reuse the same `op_id` and payload. Count it as
  confirmed only when `recordRestriction` returns `witnessed: true`. Keep the
  block meanwhile.
- **Draining:** wait. Do not take a dead worker as proof that its storage
  request stopped, and never call `releasePromotionSlot` for that reason.
  Escalate a slot that stays held.
- **Horizon:** wait until `T`. That alone does not satisfy the list above.
- **Verification failed:** fix the bucket cause (permissions, versions,
  multipart uploads), then verify again.
- **`DELETED` with no receipt:** a missing receipt does not show that none was
  ever `FINAL`. If one was, or you cannot establish the history, do not run
  `finalizeSweepAndIssueReceipt`: escalate and follow
  [a copy found after a `FINAL` receipt](copy-found-after-final.md). Otherwise
  the list above must hold first. Then run it.
- Never run `finalizeSweepAndIssueReceipt` for an order whose receipt was ever
  `FINAL`, or whose receipt history you cannot establish. A receipt that reads
  `PROVISIONAL` now does not show that it never was `FINAL`.
- Before every run of it, save a copy of any existing receipt, and pass for each
  of the three outside copies only what you have proved.
- **Orphans:** if any revision of the receipt was `FINAL`, or you cannot
  establish its history, freeze confirmation, escalate at once and follow
  [a copy found after a `FINAL` receipt](copy-found-after-final.md). Otherwise
  call `deleteAllUnderPrefix` on `finalPrefixFor(orderId)`,
  `stagingPrefixFor(orderId)` and `temporaryPrefixFor(orderId)`, find how the
  object got there, then confirm again.
- **`missing_dispatcher`:** have a person open the ticket with the vendor, keep
  the ticket ID and leave `print_vendor` `outstanding`.
- **`PROVISIONAL`:** if any revision was `FINAL`, or you cannot establish the
  history, do not confirm: follow
  [a copy found after a `FINAL` receipt](copy-found-after-final.md) instead.
  Otherwise chase each outstanding copy and get written proof.
  - Print vendor: today `requestDeletion` only answers `outstanding`. Automatic
    expiry at the vendor is not proof.
  - Downloaded composite: delete within 7 days of shipment.
  - AI vendor: written confirmation.

  Then, with the list above holding, call
  `confirmExternalDeletion(orderId, which)` for one copy. Read the receipt back
  before the next call.

### Vendor cleanup

`print.cancel` and `print.vendor-deletion` jobs do the vendor side. Check that
both jobs exist for every submitted generation.

The primary deletion transaction must durably schedule both jobs, with
`{ orderId, generation, vendor, type }`, for every generation for which a submit
was ever queued, including one with no saved vendor ID. No protected workflow
does that yet, so escalate.

- Use the **submitted** generation, not the newer one that deletion set.
- `enqueue` returns `false` when the job already exists: dead, done or still
  waiting.
- For an on-hold or unknown-status order, have a person ask the vendor to cancel
  it. Do not wait for the cancel job or for an alert.
- Do not take a completed cancel job as proof of cancellation. Check its result
  and escalate a refusal.
- Cardly cancellation and deletion are manual.
- For a dead job, see [redrive](print-vendor-outage.md#queue-redrive).

### The database

The protected inspection must list orders with `deletion_state = 'DELETING'`,
receipts with status `PROVISIONAL`, and `DELETED` orders with no row in
`deletion_receipts`.

## Never safe

- Running `finalizeSweepAndIssueReceipt` to "check" an order. It is not a read,
  and what it does cannot be undone.
- Issuing `FINAL`, by either call, before everything in
  [before any FINAL](#before-any-final) holds.
- Setting an order back to `ACTIVE`. `DELETE_ORDER` may already be in the ledger.
  A repurchase gets a new order ID.
- Marking a copy `confirmed` or `not_applicable` without proof. `FINAL` tells the
  customer that every digital copy is gone.
- Shortening or editing the horizon.
- Calling `releasePromotionSlot` by hand, even when the worker is dead.
- Setting `DELETING` by hand.
- Restoring or extending artwork or media access for a deleting order.
- Running any of this from an operator machine with live credentials.
- Trusting a receipt without checking the proof for each copy yourself.

## Confirm recovery

- Everything in [before any FINAL](#before-any-final) held before the receipt
  became `FINAL`. The ledger proof comes first: `reconstruct()` shows
  `deletedOrders.has(orderId)` and `witnessedSeq === logASeq`, and the primary
  shows the delete finalized. Do not take `deletedOrders` alone as proof. A
  ledger with signed checkpoints also needs a full `audit()` from a fresh
  reader.
- The order is `DELETED` and the receipt is `FINAL` with `finalizedAt`.
- Every outside copy is `confirmed` or `not_applicable`, with proof on file.
  Keep that proof yourself.
- `listPrefix`, `listVersions` and `listMultipartUploads` are empty for the
  `orders/`, `staging/` and `tmp/` prefixes, and no temporary copy remains.
- Vendor cancellation and deletion have a known outcome for every generation
  ever queued, and every refusal is escalated.
- Recurring orphan scans keep covering **all three** prefixes. One later check
  is not enough. No protected workflow runs these scans yet, so escalate.

Spec: §4.
