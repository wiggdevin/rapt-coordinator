# January contract 1.1.0

## Next minor version

`ExternalShellLease` gains an optional `dispatch` journal for the project, intent
context, phase, epoch witness, refusal codes and settlement. Coordinated publications
and rollbacks use it. Caller-managed and legacy leases may omit it. Readers
reject unknown journal keys and phases. Each addition
requires a new minor contract version. Deploy all readers before the first writer.

## Changes in 1.1.0

The provisional Prodigi schemas now retain optional quote `items[].unitCost`,
order `shipments`, `created`, nullable `lastUpdated`, order-level `issues`
and list `hasMore`. These additions follow the print adapter and its tests.
The sandbox quote includes a unit price. The lifecycle capture records the
date keys and an empty shipment list. Populated shipments, date values,
order warnings, pagination and quote-only warnings still need live checks.

The 1.1.0 Prodigi schemas preserve 1.0.0 schema access with one exception.
The top-level `issues` field on the `CreatedWithIssues` quote branch converts
a missing or null list to `[]`. This makes `options[1].shape.issues` a
transform, so array schema methods such as `.min(1)` and the `.element`
property are unavailable there. Preserving them would require changing Zod
internals. Parsed callers still receive an array.

The parser keeps each well-formed new field and treats malformed or
oversized additions as absent or `undefined`, preserving replies accepted by 1.0.0.
An absent `hasMore` does not prove the last page, and an absent `issues` list
does not prove there were no warnings.
Shipments and quote items are limited to 256 entries per list. An unreadable
entry keeps its position as an empty object. Timestamps, shipment IDs,
carrier names and tracking numbers allow up to 512 characters each.
Tracking URLs allow up to 8,192 characters.

A `CreatedWithIssues` quote response needs a warning at the top level or on
at least one quote. A missing or null top-level list becomes an empty array
so existing callers can still iterate it. Warnings remain on their own quotes.
Callers must check `quotes[].issues` as well as the top-level `issues`.
Do not sum item prices unless every item has one. Use `costSummary.items`.
Check the selected option before ordering. A unit price in a different
currency from the summary is omitted. The summaries must still agree on
currency. The adapter additionally requires USD and checks the totals.

The parser keeps `Cancelled`, `Processing` and `Shipped` shipment statuses.
An unknown status leaves the rest of that shipment intact. A shipment with
`status: "Shipped"` and an unreadable `cancelled` value stays a shipped shipment.
Carrier and tracking data can be absent or null. Treat tracking URLs as
untrusted input. The adapter filters cancelled shipments, checks URLs and
validates the effective event
time from `lastUpdated` or `created`. A page with `hasMore` set to true cannot prove
a unique order match.

## Stability boundary

Import `CONTRACT_VERSION` from `@rapt/coordinator/contract`. The stability
promise covers that subpath's **runtime schemas and exported TypeScript types**
for the following core records, including the fields and enums they use.

- `LogAEntry`, `DecisionMutex`, `WitnessHead`, `WitnessRecord`
- `ApprovalEnvelope`, `ExternalShellLease`, `DeletionReceipt`
- `BundleEnvelope`, `PlayEntitlementResponse`
- `PrintJob`, `PrintEvent`, `PrintAddress`

**Breaking changes require a new major version.** This includes rejecting
previously valid records, widening output types incompatibly, changing units
or changing protocol semantics. Standalone helpers outside these records and
the root `.` export (including adapters) are outside this promise.

## Provisional schemas

Import new provider wire schemas and their types from
`@rapt/coordinator/contract/provisional`. They remain **unverified-live
(provisional)** and outside semver until staging confirms them and a release
explicitly promotes them. The legacy `VercelAliasRequestSchema` stays on
`./contract` to read persisted shell intents.

The flat manifest schemas and their types are available only from
`./contract/provisional`.

- `EditionStatusSchema` and `EditionStatus`
- `EditionPointerSchema` and `EditionPointer`
- `SignedEdgeManifestSchema` and `SignedEdgeManifest`

Each flat manifest key must match its entry's `edition_id`.
The publisher does not emit this flat format today.
The publisher in `rapt-private` owns the edge manifest
wire format, which uses a signed head and content-addressed shards. That wire
format will enter the core in a later minor version.

## Core validation

Use UTC timestamps ending in Z. Only print event occurrence and delivery
deadline also accept offsets. Send uppercase country codes and HTTPS URLs
without raw whitespace or control characters. Use nonempty payload keys at
every depth.
A denied entitlement carries neither a bundle URL nor a media token.
A supplied token must contain a non-whitespace character.

Use safe integer counters and SHA-256 hex hashes. Restricting entries carry
inline payloads. Proposals reference hashed blobs. Both decisions require a
mutex hash on Log A. Reference an earlier proposal, or an intent instead
for a pre-proposal abort. Final receipts require a finalization time and no
outstanding external copies. Provisional receipts require at least one
outstanding copy and no finalization time.

Every approval requires `issued_at`, `expires_at` and a distinct approver.
Expiry must follow issuance by at most four hours, inclusive. The parser
checks the interval from the two timestamps alone. The coordinator uses
its injected clock to check expiration at use time.

## Storage

Use R2 conditional creation for the decision mutex and conditional replacement
for leases. A 412 means the precondition failed. R2 conditional DELETE was
**enforced when probed, not documented by Cloudflare**. Preserve the
[stale/current ETag check](../probes/r2-conditional-delete.json) in staging. B2 returned 501 for both
headers. Write a plain `WitnessRecordSchema` object per positive sequence with
`epoch`, `seq`, `head_hash` (the Log A entry SHA-256) and UTC `updated_at`.

List all versions, including all pages, and check each record against its key
and Log A. Compare epoch, sequence and hash across retries. Timestamps can tie.
A plain GET hides older versions. Reject forks, gaps, unreadable versions and
unexpected deletions. Derive `WitnessHeadSchema` from the highest contiguous
verified sequence. The existing head shape still accepts a genesis sequence of
zero. Schema validation alone cannot prove continuity or durability.

## Publication

Parse the [Vercel project](https://vercel.com/docs/rest-api/projects/find-a-project-by-id-or-name)
with `VercelProjectSchema` after requesting `rollbackInfo=true`. Both rollback
keys must be present and can be null. Both keys also appeared without the
query parameter. Their presence cannot verify that it was sent. The parser
requires the legacy `lastRollbackTarget` key and replaces its value with
`null`. A first promotion can have a null source. A null production target
cannot establish success. Unknown fields are discarded.
An alias request needs a numeric timestamp,
operation, source and destination deployments and job status. The older
`VercelAliasRequestSchema` remains permissive for persisted lease baselines.

Require a newer request than the baseline, matching operation and deployments,
a successful terminal status and the intended production ID before advancing.
A ready deployment by itself proves nothing about a particular mutation.
`VercelInvalidTokenSchema` accepts 401 and the observed 403 with invalidToken.
Keep generic forbidden responses distinct.

An authorized emergency retry can reconcile a single unwitnessed epoch
increment only after a prior lease. At generation zero, pause rollback even
for that single increment. At any generation, pause rollback for
any other entry, or two or more entries, awaiting a witness.

Only the [protected ledger repair workflow](../runbooks/README.md#who-runs-live-operations)
in GitHub Actions may perform this repair. Until that workflow exists, keep
rollback frozen and escalate. The workflow must first pass the checks in
[Before you reconcile](../runbooks/witness-fork-or-gap.md#before-you-reconcile).
It then calls `ledger.reconcilePendingDecisions(state.epoch)` using
the epoch from `await ledger.reconstruct()`. Reconstruct again and confirm that
Log A and Witness B agree and no decisions or commits remain pending. Verify
the current baseline and obtain fresh authorization before retrying.

## Printing

Prodigi v4.0 wire responses are separate from the normalized print jobs and
events. **Prodigi callbacks carry no signature.** Authenticate the callback
token and reconcile the order with the provider before trusting a transition.
The adapter authenticates a callback URL token and fetches the current order.

The [Prodigi v4 reference](https://www.prodigi.com/print-api/docs/v4/)
uses lower camel case in its outcome tables and PascalCase in its examples.
The provisional schemas accept both observed or documented spellings and preserve the supplied case.
The [order lifecycle capture](../probes/prodigi-sandbox-order-lifecycle.json)
and [quote and error capture](../probes/vercel-prodigi-stripe-readonly.json)
show which forms the sandbox actually returned.

| Operation | Reference and sandbox evidence | Consumer rule |
| --- | --- | --- |
| Create or retrieve | The create table lists `onHold`. The pause section says a held order returns only its ID. The adapter in PR #6 also handles `OnHold`. The sandbox returned `Created`, `AlreadyExists` and `Ok`. | Permit missing status only on held orders. Keep the ID on hold, replay or warning. A paused order can return 404 until it enters fulfillment. |
| Quote | The reference's `Created` example includes only items and shipping in the summary. Its `Ok` example and the sandbox's `CreatedWithIssues` include branding, tax and total. | Accept absent branding, total tax and total cost. Validate a single currency across all supplied summary costs. Missing totals do not establish zero tax. |
| Cancel | The table uses `cancelled`, `failedToCancel` and `actionNotAvailable`. The reference example and sandbox show `Cancelled` in outcome and stage. | Require both cancellation fields to agree before treating cancellation as complete. Check current order state when ambiguous. |
| Errors | The general table distinguishes `entityNotFound` and `endpointDoesNotExist` on 404. The sandbox returned `EntityNotFound`. The adapter in PR #6 also distinguishes `EndpointDoesNotExist`. | Only the entity outcome indicates a missing order. Treat an unknown endpoint as an integration error. |

Inspect issues even on HTTP 200. A quote with a tax warning needs at least
one usable option before purchase. Use `prodigiMinorUnits(amount, exponent)`
for exact bigint conversion. It rejects fractional minor units. Mark the
observed non-JSON 500 as `nonJson: true` without logging its raw body.

## Stripe snapshot webhooks

Pin the endpoint to `STRIPE_API_VERSION` (`2025-03-31.basil`). Verify the raw
signature before parsing with `StripeEventSchema`. Check mode, deduplicate
events and reconcile against the expected order, currency and amount before
acting. Accept only the pinned [event envelope](https://docs.stripe.com/api/events/object?api-version=2025-03-31.basil)
and these [event types](https://docs.stripe.com/api/events/types?api-version=2025-03-31.basil).

| Event | Object | Decision |
| --- | --- | --- |
| `checkout.session.completed` | [Checkout Session](https://docs.stripe.com/api/checkout/sessions/object?api-version=2025-03-31.basil) | Check payment status separately because a completed session can be unpaid. |
| `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` | Checkout Session | Reconcile delayed payment settlement before fulfillment. |
| `charge.refunded` | [Charge](https://docs.stripe.com/api/charges/object?api-version=2025-03-31.basil) | Inspect cumulative refunded minor units to handle partial refunds. |
| `charge.dispute.created`, `charge.dispute.closed` | [Dispute](https://docs.stripe.com/api/disputes/object?api-version=2025-03-31.basil) | Use the related charge and status to determine the outcome. |
| `refund.created` | [Refund](https://docs.stripe.com/api/refunds/object?api-version=2025-03-31.basil) | Creation can precede success. Avoid counting the charge notification twice. |

## unverified-live

- Vercel non-null alias requests and rollback mirrors, null source on first
  promote, null production target, timestamps, status values and correlation,
  alias value types, promotion, rollback, conflict, timeout, stale jobs,
  HTTP 401 and real token revocation. Only an invalid-token 403 was captured.
- Stripe snapshot envelope, all seven event/object pairs above, delivery,
  signature verification and `prevented` dispute status. The pinned reference
  omits `prevented`. The provisional parser accepts it for compatibility.
- B2 per-sequence protocol, fork detection, recovery and deletion protection.
  The probe identity could delete versions. Repeat R2 conditional DELETE
  checks because the observed behavior lacks a documented guarantee.
- Prodigi held orders, order `CreatedWithIssues`, lower camel case outcomes,
  merchant reference type, populated order lists, null or populated issues,
  details beyond `NotStarted`, unavailable
  actions, unsuccessful cancellation outcomes, `Created` and `Ok` quotes,
  empty quote lists, null or omitted branding, omitted totals, currency variants,
  endpoint 404s, HTTP 400/401/403/405/409/415/429 and JSON 5xx errors,
  unsigned callback delivery and reconciliation, shipment, deletion and
  production fulfillment. See [capture limits](../probes/README.md).

## Release consumption

A matching version tag on a commit reachable from main builds the ESM JavaScript
and declarations. The release includes `rapt-coordinator-1.1.0.tgz` and
`SHA256SUMS`. Pin the exact asset URL from the versioned GitHub Release.
Check the downloaded bytes with `sha256sum --check SHA256SUMS`. Commit the
exact URL and npm-generated lockfile integrity in the consumer. Run
`npm ci --ignore-scripts` with that lockfile. Never replace an asset for an
existing version. A URL alone does not enforce immutability.

## Package exports

The root includes every export from `./contract`. Its section lists the additional names.
Classes appear once under runtime exports.

### `./contract`

Runtime

- `ApprovalEnvelopeSchema`, `BundleEnvelopeSchema`, `CONTRACT_VERSION`
- `DecisionMutexSchema`, `DecisionValueSchema`, `DeletionReceiptSchema`
- `ExternalCopyStatusSchema`, `ExternalShellLeaseSchema`, `GrantingOpTypeSchema`
- `LogAEntrySchema`, `LogEntryKindSchema`, `NonEmptyString`
- `PlayEntitlementResponseSchema`, `PrintAddressSchema`, `PrintEventSchema`
- `PrintFulfillmentModeSchema`, `PrintJobSchema`, `RestrictingOpTypeSchema`
- `Sha256Hex`, `ShellMutationIntentSchema`, `VercelAliasRequestSchema`
- `WitnessHeadSchema`, `WitnessRecordSchema`

Type-only

- `ApprovalEnvelope`, `BundleEnvelope`, `DecisionMutex`
- `DecisionValue`, `DeletionReceipt`, `ExternalCopyStatus`
- `ExternalShellLease`, `GrantingOpType`, `LogAEntry`
- `LogEntryKind`, `PlayEntitlementResponse`, `PrintAddress`
- `PrintEvent`, `PrintFulfillmentMode`, `PrintJob`
- `RestrictingOpType`, `ShellMutationIntent`, `VercelAliasRequest`
- `WitnessHead`, `WitnessRecord`

### `./contract/provisional`

Runtime

- `EditionPointerSchema`, `EditionStatusSchema`, `ProdigiActionsSchema`
- `ProdigiCancelResponseSchema`, `ProdigiErrorSchema`, `ProdigiMoneySchema`
- `ProdigiOrderResponseSchema`, `ProdigiOrdersListSchema`, `ProdigiQuoteResponseSchema`
- `STRIPE_API_VERSION`, `SignedEdgeManifestSchema`, `StripeChargeSchema`
- `StripeCheckoutSessionSchema`, `StripeDisputeSchema`, `StripeEventSchema`
- `StripeRefundSchema`, `VercelInvalidTokenSchema`, `VercelProjectSchema`
- `VercelSettlementRequestSchema`, `prodigiMinorUnits`

Type-only

- `EditionPointer`, `EditionStatus`, `ProdigiActions`
- `ProdigiCancelResponse`, `ProdigiError`, `ProdigiMoney`
- `ProdigiOrderResponse`, `ProdigiOrdersList`, `ProdigiQuoteResponse`
- `SignedEdgeManifest`, `StripeCharge`, `StripeCheckoutSession`
- `StripeDispute`, `StripeEvent`, `StripeRefund`
- `VercelInvalidToken`, `VercelProject`, `VercelSettlementRequest`

### `.`

Runtime

- `AesGcmPayloadCipher`, `ConditionalRequestConflictError`, `HttpVercelApiClient`
- `InMemoryObjectStore`, `InMemoryWitnessStore`, `IncompatibleShellError`
- `LedgerIntegrityError`, `MAX_OBJECT_BYTES`
- `PRODIGI_SKU_US_BLANK_ENVELOPE`, `PayloadDecryptionError`
- `PreconditionFailedError`, `PrimaryHookError`, `ProdigiFulfillmentAdapter`
- `PublicationRejectedError`, `ReconcileBusyError`, `RecoveryFailClosedError`
- `RevokedTokenError`, `SHELL_LEASE_KEY`, `SerializedShellCoordinator`
- `SettlementFreezeError`, `StorageAuthError`, `StorageResponseError`
- `StorageSizeError`, `StorageUnavailableError`, `SupersededByEpochError`, `TwoPhaseLedger`
- `UnsupportedConditionalError`, `UnwitnessedPrefixError`, `VERCEL_STALE_JOB_MS`, `WitnessBusyError`, `WitnessForkError`
- `WitnessReadError`, `WitnessRegressionError`
- `canonicalJson`, `checkSize`, `compareSemver`
- `decisionKey`, `defaultProdigiSku`, `prepareProdigi`
- `prodigiStatus`, `sha256Hex`, `usdCents`

Type-only

- `CacheEvent`, `CheckpointKeys`, `ConditionalObjectStore`, `PayloadCipher`
- `PayloadContext`, `PrimaryDurableHook`, `PrimaryPublicationAdapter`
- `PrintCancelResult`, `PrintFulfillmentAdapter`, `PrintOrderResult`
- `PrintQuote`, `PrintVendorDeletionResult`, `ProdigiAdapterConfig`
- `ProdigiDeletionDispatch`, `ReconstructedEdition`, `ReconstructedLedgerState`
- `SerializedBaselineSnapshot`, `SettlementResult`, `Shipment`
- `StoredObject`, `VercelApiClient`, `VercelProjectSettlementInfo`
- `WitnessStore`
