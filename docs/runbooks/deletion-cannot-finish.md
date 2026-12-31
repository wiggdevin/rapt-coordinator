# A deletion that cannot finish

Customer media deletion is `RaceFreeDeletionFence` in `rapt-private`
(`src/deletion/fence.ts`). The print vendor's copy is `requestDeletion` here. On
`rapt-private` `main` the fence has only in-memory stores, and no worker, API or
CLI calls it.

`DELETING` is final. The receipt is `PROVISIONAL` until every outside digital
copy (AI vendor, downloaded print composite, print vendor) is confirmed deleted,
and only then `FINAL`.

## How you notice

No list, metric or alert shows stuck deletions. You see an error, or a receipt
that stays `PROVISIONAL`.

| Error | Cause |
| --- | --- |
| A store error from `initiateDeletion`, order `DELETING` with `durableDeleteRecorded: false` | `DELETE_ORDER` is not confirmed. It may or may not be in the ledger. |
| `Order X still draining N promotions` | A copy is in flight, or its worker died holding the slot. |
| `Deletion horizon not yet elapsed for X; ... before T` | An upload grant may still be valid. `T` is in epoch milliseconds. |
| `Deletion verification failed: N objects/versions/multiparts remain` | Storage did not empty. |
| `No deletion receipt for X` | The receipt was never saved. |
| `Orphaned internal objects/versions/multiparts found for X; refusing FINAL receipt` | Something landed after the sweep. |
| `missing_dispatcher` from a `print.vendor-deletion` job | No deletion ticket can be opened with the print vendor. |

## Safe to do

No protected workflow for this exists yet, so keep finalization and receipt
confirmation frozen and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

1. **Block first.** Deny playback, printing, media access and new grants for the
   order at once, revoke artwork access, and keep the deletion request durably.
   Do not acknowledge it as recorded until it is saved. Neither repository can do
   all of this for a live order: the fence stops only new upload grants and
   promotions, and nothing calls it yet. Escalate at once.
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
- The full wait has passed: maximum token lifetime plus maximum job runtime plus
  maximum upload duration, or the recorded horizon if that is longer.
- Both prefixes were swept twice, and objects, versions, multipart uploads and
  temporary copies are verified empty.
- Recurring orphan scans are running.
- Independent proof is on file for every external digital copy.

If any of this cannot be shown, leave the receipt `PROVISIONAL` and escalate.

The code does not enforce the list. `finalizeSweepAndIssueReceipt` records the
delete if needed, checks the slot count, the recorded horizon and both prefixes,
and believes what it is told about the outside copies.
`confirmExternalDeletion` needs only an existing receipt and two empty prefixes
before it can write `FINAL`.

The horizon is recorded when deletion starts, from the `maxGrantHorizonMs` of the
fence that starts it (default 5 minutes). Every fence must use the same value as
the code that issues upload grants. A shorter one can issue `FINAL` while an
upload grant still works.

### By symptom

These are also requirements on that operation:

- **Not confirmed:** check the ledger is healthy
  ([witness fork or gap](witness-fork-or-gap.md)), then call
  `initiateDeletion(orderId)` again. It does not raise the generation twice. The
  store's ledger write must reuse the same `op_id` and payload.
  `recordRestriction` can return `witnessed: false` without an error, and that
  does not count as confirmed. Keep the block meanwhile.
- **Draining:** wait. A dead worker does not prove that its storage request
  stopped. `releasePromotionSlot` lowers a shared count without naming a copy, so
  never call it for that reason. Escalate a slot that stays held.
- **Horizon:** wait until `T`. That alone does not satisfy the list above.
- **Verification failed:** fix the bucket cause (permissions, versions,
  multipart uploads), then verify again.
- **`DELETED` with no receipt:** run `finalizeSweepAndIssueReceipt` again. If no
  outside copy is `outstanding`, that writes `FINAL`, so the list above must hold
  first.
- Every run of `finalizeSweepAndIssueReceipt` must pass the true state of all
  three outside copies. It **overwrites** an existing receipt with what it is
  given.
- **Orphans:** if any revision of the receipt was `FINAL`, or you cannot
  establish its history, freeze confirmation, escalate at once and follow
  [a copy found after a `FINAL` receipt](copy-found-after-final.md). Otherwise
  call `deleteAllUnderPrefix` on `finalPrefixFor(orderId)` and
  `stagingPrefixFor(orderId)`, find how the object got there, then confirm
  again.
- **`missing_dispatcher`:** have a person open the ticket with the vendor, keep
  the ticket ID and leave `print_vendor` `outstanding`.
- **`PROVISIONAL`:** if any revision was `FINAL`, or you cannot establish the
  history, do not confirm: follow
  [a copy found after a `FINAL` receipt](copy-found-after-final.md) instead.
  Otherwise chase each outstanding copy and get written proof.
  - Print vendor: `requestDeletion` only ever answers `outstanding`. Automatic
    expiry at the vendor is not proof.
  - Downloaded composite: delete within 7 days of shipment.
  - AI vendor: written confirmation.

  Then call `confirmExternalDeletion(orderId, which)`, one call at a time. Two
  at once can lose a confirmation. The call that clears the last outstanding copy
  writes `FINAL`, so the list above must hold before it.

### Vendor cleanup

`print.cancel` and `print.vendor-deletion` jobs do the vendor side. A running
print job adds them by itself when the private order store reports `cleanup`.
That does not cover an order with no print job left to run.

The missing link is the primary deletion transaction. It must durably schedule
both jobs, with `{ orderId, generation, vendor, type }`, for every generation for
which a submit was ever queued, including one with no saved vendor ID. Nothing
does that yet, so escalate.

- Use the **submitted** generation, not the newer one that deletion set.
- `enqueue` returns `false` when the job already exists: dead, done or still
  waiting.
- A cancel for an on-hold or unknown-status order can wait 21 days with no alert,
  so have a person ask the vendor to cancel it.
- A completed cancel can hold a refusal. Escalate it.
- Cardly cancellation and deletion are manual.
- For a dead job, see [redrive](print-vendor-outage.md#queue-redrive).

### The database rules

**Confirm after merge: `rapt-private` PR 4.** It adds tables and rules only. A
Postgres `DurableDeletionStore` must still be written. Once the fence uses it:

- The database refuses illegal steps with `SQLSTATE 23514` and a constraint name,
  such as `orders_promotions_drained`, `orders_horizon_elapsed` or
  `orders_internal_copies_deleted`. The sweep runs before the state changes, so a
  refusal can leave the media gone and the order still `DELETING`.
- For `orders_internal_copies_deleted`: the fence does not mark copies, so a
  verified way to register and delete them is missing. Leave the order
  `DELETING` and escalate.
- The protected inspection must list orders with `deletion_state = 'DELETING'`,
  receipts with status `PROVISIONAL`, and `DELETED` orders with no row in
  `deletion_receipts`.

## Never safe

- Running `finalizeSweepAndIssueReceipt` to "check" an order. On an `ACTIVE`
  order it starts deletion, which cannot be undone.
- Issuing `FINAL`, by either call, before everything in
  [before any FINAL](#before-any-final) holds.
- Setting an order back to `ACTIVE`. `DELETE_ORDER` may already be in the ledger.
  A repurchase gets a new order ID.
- Marking a copy `confirmed` or `not_applicable` without proof. `FINAL` tells the
  customer that every digital copy is gone.
- Shortening or editing the horizon to get past the check.
- Calling `releasePromotionSlot` by hand, even when the worker is dead. Its copy
  can land after the receipt.
- Setting `deleted_at` on `registered_media_copies` by hand. It cannot be undone
  and proves nothing about the copy.
- Setting `DELETING` by hand. With no horizon the order can never finish.
- Restoring or extending artwork or media access for a deleting order.
- Running any of this from an operator machine with live credentials.
- Trusting a receipt because it passes the schema. `DeletionReceiptSchema` checks
  that the status matches the external copy fields and the times. It cannot show
  that a copy is gone.

## Confirm recovery

- Everything in [before any FINAL](#before-any-final) held before the receipt
  became `FINAL`. The ledger proof comes first: `reconstruct()` shows
  `deletedOrders.has(orderId)` and `witnessedSeq === logASeq`, and the primary
  shows the delete finalized. The set also holds entries the witness never got.
  (Nothing connects the fence to the ledger yet.)
- The order is `DELETED` and the receipt is `FINAL` with `finalizedAt`.
- Every outside copy is `confirmed` or `not_applicable`, with proof on file. The
  fence stores none.
- `listPrefix`, `listVersions` and `listMultipartUploads` are empty for both
  prefixes, and no temporary copy remains.
- Vendor cancellation and deletion have a known outcome for every generation
  ever queued, and every refusal is escalated.
- Recurring orphan scans keep covering **both** prefixes. One later check is not
  enough, because a late copy lands in the final prefix. No scanner exists yet,
  so escalate.

Spec: §4.
