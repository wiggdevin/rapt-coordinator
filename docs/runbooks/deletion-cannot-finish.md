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
| `Cannot request Prodigi deletion for X: deletionDispatcher not configured ...` | No ticket can be opened. Here `X` is the vendor order ID. |

## Safe to do

Read the order and its receipt first.

**Build the fence with the same `maxGrantHorizonMs` as the code that issues
upload grants** (default 5 minutes). A shorter one can issue `FINAL` while an
upload grant still works.

- **Not confirmed:** check the ledger is healthy
  ([witness fork or gap](witness-fork-or-gap.md)), then call
  `initiateDeletion(orderId)` again. It is safe either way and does not raise the
  generation twice.
- **Draining:** wait. Only when the worker is proven dead, call the store's
  `releasePromotionSlot(orderId)`, once per leaked slot.
- **Horizon:** wait until `T`, then run `finalizeSweepAndIssueReceipt` again.
- **Verification failed:** fix the bucket cause (permissions, versions,
  multipart uploads) and run it again.
- **`DELETED` with no receipt:** run `finalizeSweepAndIssueReceipt` again.
- Whenever you run `finalizeSweepAndIssueReceipt`, pass the true state of all
  three outside copies. It **overwrites** an existing receipt with what you pass.
- **Orphans:** call `deleteAllUnderPrefix` on `finalPrefixFor(orderId)` and
  `stagingPrefixFor(orderId)`, find how the object got there, then confirm again.
- **No dispatcher** (PR 6 code `missing_dispatcher`, confirm after merge): open
  the ticket with the vendor by hand and leave `print_vendor` `outstanding`. On
  `main` the result drops the ticket ID, so your dispatcher must save it.
- **`PROVISIONAL`:** chase each outstanding copy and get written proof.
  - Print vendor: `requestDeletion` only ever answers `outstanding`. Automatic
    expiry at the vendor is not proof.
  - Downloaded composite: delete within 7 days of shipment.
  - AI vendor: written confirmation.

  Then call `confirmExternalDeletion(orderId, which)`, one call at a time.
  Two at once can lose a confirmation.

**Confirm after merge: PR 6.** `print.cancel` and `print.vendor-deletion` jobs do
the vendor side. **Nothing creates them on deletion.** Your deletion code must
`enqueue` both types, with `{ orderId, generation, vendor, type }`, for every
generation that may have been submitted. Use the **submitted** generation, not
the newer one that deletion set. `false` means the job already exists: dead, done
or still waiting. A cancel for an on-hold order can wait 21 days with no alert,
so cancel it with the vendor by hand. A completed cancel can hold a refusal. For
a dead job, see [print vendor outage](print-vendor-outage.md).

**Confirm after merge: `rapt-private` PR 4.** It adds tables and rules only. A
Postgres `DurableDeletionStore` must still be written. Once the fence uses it:

- The database refuses illegal steps with `SQLSTATE 23514` and a constraint name,
  such as `orders_promotions_drained`, `orders_horizon_elapsed` or
  `orders_internal_copies_deleted`. The sweep runs before the state changes, so a
  refusal can leave the media gone and the order still `DELETING`.
- For `orders_internal_copies_deleted`: the fence does not mark copies. Check
  that all three listings are empty for both prefixes, then, with the owner's
  go-ahead, set `deleted_at` on the order's `internal` rows in
  `registered_media_copies` (it cannot be undone) and finalize again.
- Look for stuck work in orders with `deletion_state = 'DELETING'`, receipts with
  status `PROVISIONAL`, and `DELETED` orders with no row in `deletion_receipts`.

## Never safe

- Running `finalizeSweepAndIssueReceipt` to "check" an order. On an `ACTIVE`
  order it starts deletion, which cannot be undone.
- Setting an order back to `ACTIVE`. `DELETE_ORDER` may already be in the ledger.
  A repurchase gets a new order ID.
- Marking a copy `confirmed` or `not_applicable` without proof. `FINAL` tells the
  customer that every digital copy is gone.
- Shortening or editing the horizon to get past the check.
- Releasing a slot while the worker may be alive. Its copy can land after the
  receipt.
- Setting `DELETING` by hand. With no horizon the order can never finish.
- Trusting a receipt because it passes the schema. On `main`,
  `DeletionReceiptSchema` here accepts `FINAL` with a copy still outstanding.
  (Fixed in PR 5: confirm after merge.)

## Confirm recovery

- The order is `DELETED` and the receipt is `FINAL` with `finalizedAt`.
- Every outside copy is `confirmed` or `not_applicable`, with proof on file. The
  code stores none.
- `listPrefix`, `listVersions` and `listMultipartUploads` are empty for both
  prefixes.
- `reconstruct()` shows `deletedOrders.has(orderId)` and
  `witnessedSeq === logASeq`. The set also holds entries the witness never got.
  (Nothing connects the fence to the ledger yet.)
- A day later, list objects, versions and multipart uploads under **both**
  prefixes again. A late copy lands in the final prefix. Nothing does this for
  you.

Spec: §4.
