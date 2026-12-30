# January contract 1.0.0

Import `CONTRACT_VERSION` and the Zod schemas from `@rapt/coordinator/contract`.
The root export also includes the adapters. The first stable version locks the
application records and adds provider projections for the [December probes](../probes/README.md).
**A breaking change requires a new major version.** This includes stricter
validation of previously accepted payloads, removing fields and changing units
or protocol semantics. Keep the package and contract versions in sync.

## Storage

Use R2 conditional creation for the decision mutex and conditional replacement
for leases. A 412 means the precondition failed. B2 returned 501 for both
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
keys must be present and can be null. The legacy mirror has no authoritative
role. Unknown fields are discarded. An alias request needs a numeric timestamp,
operation, source and destination deployments and job status. The older
`VercelAliasRequestSchema` remains permissive for persisted lease baselines.

Require a newer request than the baseline, matching operation and deployments,
a successful terminal status and the intended production ID before advancing.
A ready deployment by itself proves nothing about a particular mutation.
`VercelInvalidTokenSchema` projects the observed HTTP status plus error object.
Keep generic forbidden responses distinct.

## Printing

Prodigi v4.0 wire responses are separate from the normalized print jobs and
events. Preserve the same order ID on `AlreadyExists`. Read action availability
as strings. Require `Cancelled` in both the outcome and stage for confirmed
cancellation. Preserve decimal money strings, check currency before conversion
and inspect issues even on HTTP 200. A quote with the US sales-tax warning is
still a quote. Classify the 404 JSON body or mark the observed 500 as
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
| `charge.refunded` | [Charge](https://docs.stripe.com/api/charges/object?api-version=2025-03-31.basil) | Inspect cumulative refunded minor units to handle partial refunds. |
| `charge.dispute.created`, `charge.dispute.closed` | [Dispute](https://docs.stripe.com/api/disputes/object?api-version=2025-03-31.basil) | Use the related charge and status to determine the outcome. |
| `refund.created` | [Refund](https://docs.stripe.com/api/refunds/object?api-version=2025-03-31.basil) | Creation can precede success. Avoid counting the charge notification twice. |

## unverified-live

- Vercel non-null `lastAliasRequest` and `lastRollbackTarget`, timestamps,
  job states and correlation, alias field value types, promote/rollback POSTs,
  conflict, timeout, stale-job and HTTP 401 behavior. The capture shows
  an invalid token, not a completed revocation drill.
- Stripe envelope and all five event/object pairs above, webhook delivery and
  signature verification. Fixtures are synthetic.
- B2 record protocol, fork detection and recovery under failure. Only storage
  primitives were exercised. The probe key could delete versions.
- Prodigi nonempty lists, unavailable actions, nonempty order issues, plain
  `Created` quotes, callbacks, shipment, deletion and production fulfillment.
  See the [evidence limits](../probes/README.md).

## Release consumption

A matching version tag on a commit reachable from main builds the ESM JavaScript
and declarations. The release includes `rapt-coordinator-1.0.0.tgz` and
`SHA256SUMS`. For 1.0.0 pin
`https://github.com/wiggdevin/rapt-coordinator/releases/download/v1.0.0/rapt-coordinator-1.0.0.tgz`.
Check the downloaded bytes with `sha256sum --check SHA256SUMS`. Commit the
exact URL and npm-generated lockfile integrity in the consumer. Run
`npm ci --ignore-scripts` with that lockfile. Never replace an asset for an
existing version. A URL alone does not enforce immutability.
