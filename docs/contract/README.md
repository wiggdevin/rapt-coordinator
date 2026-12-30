# January contract 1.0.0

## Stability boundary

Import `CONTRACT_VERSION` from `@rapt/coordinator/contract`. The 1.0.0
promise covers that subpath's **runtime schemas and exported TypeScript types**
for the following core records, including the fields and enums they use.

- `LogAEntry`, `DecisionMutex`, `WitnessHead`, `WitnessRecord`
- `ApprovalEnvelope`, `ExternalShellLease`, `DeletionReceipt`
- `SignedEdgeManifest`, `PlayEntitlementResponse`
- `PrintJob`, `PrintEvent`, `PrintAddress`

**Breaking changes require a new major version.** This includes rejecting
previously valid records, widening output types incompatibly, changing units
or changing protocol semantics. Standalone helpers outside these records and
the root `.` export (including adapters) are outside this promise.

Import new provider wire schemas and their types from
`@rapt/coordinator/contract/provisional`. They remain **unverified-live
(provisional)** and outside semver until staging confirms them and a release
explicitly promotes them. The legacy `VercelAliasRequestSchema` stays on
`./contract` to read persisted shell intents.

## Core validation

Use UTC timestamps ending in Z. Only print event occurrence and delivery
deadline also accept offsets. Send HTTPS URLs and uppercase country codes.
Use safe integer counters and SHA-256 hex hashes. Restricting entries carry
inline payloads. Proposals reference hashed blobs. Both decisions require a
mutex hash on Log A. Reference an earlier proposal, or an intent instead
for a pre-proposal abort. Final receipts require a finalization time and no
outstanding external copies. Provisional receipts require at least one
outstanding copy and no finalization time.

New approvals must include `issued_at`, a distinct approver and an expiry
within four hours of issuance. The existing coordinator also accepts legacy
approvals without `issued_at`. In that case parsing limits remaining lifetime
to four hours from ingestion. Original lifetime cannot be established.
The coordinator checks expiration at use time.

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
query parameter. Their presence cannot verify that it was sent. Ignore the
legacy mirror for settlement. A first promotion can have a null source.
A null production target cannot establish success. Unknown fields are discarded. An alias request needs a numeric timestamp,
operation, source and destination deployments and job status. The older
`VercelAliasRequestSchema` remains permissive for persisted lease baselines.

Require a newer request than the baseline, matching operation and deployments,
a successful terminal status and the intended production ID before advancing.
A ready deployment by itself proves nothing about a particular mutation.
`VercelInvalidTokenSchema` accepts 401 and the observed 403 with invalidToken.
Keep generic forbidden responses distinct.

## Printing

Prodigi v4.0 wire responses are separate from the normalized print jobs and
events. **Prodigi callbacks carry no signature.** Authenticate the callback
token and reconcile the order with the provider before trusting a transition.
The existing adapter's HMAC assumption is outside this contract.

Keep the order ID on `CreatedWithIssues` to avoid billing twice. Preserve it on `AlreadyExists`. Read action availability
as strings. Require `Cancelled` in both the outcome and stage for confirmed
cancellation. Preserve decimal money strings, check currency before conversion
and inspect issues even on HTTP 200. A quote with the US sales-tax warning is
usable only if a quote is present. Require a single expected currency.
Use `prodigiMinorUnits(amount, exponent)` for exact bigint conversion. It
rejects fractional minor units instead of rounding. Classify the 404 JSON body or mark the observed 500 as
`nonJson: true` without logging the raw body.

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
- Prodigi order `CreatedWithIssues`, merchant reference type, populated order
  lists, null or populated issues, details beyond `NotStarted`, unavailable
  actions, unsuccessful cancellation outcomes, plain `Created` quotes,
  empty quote lists, null branding, currency variants, HTTP 400/401/403/429
  and JSON 5xx errors, unsigned callback delivery and reconciliation, shipment,
  deletion and production fulfillment. See [capture limits](../probes/README.md).

## Release consumption

A matching version tag on a commit reachable from main builds the ESM JavaScript
and declarations. The release includes `rapt-coordinator-1.0.0.tgz` and
`SHA256SUMS`. Pin the exact asset URL from the versioned GitHub Release.
Check the downloaded bytes with `sha256sum --check SHA256SUMS`. Commit the
exact URL and npm-generated lockfile integrity in the consumer. Run
`npm ci --ignore-scripts` with that lockfile. Never replace an asset for an
existing version. A URL alone does not enforce immutability.
