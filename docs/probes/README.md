# Provider observations, 2026-12-30 UTC

The Lead captured these five scrubbed summaries on the Studio. They retain
field names, selected non-sensitive values and counts. They omit raw bodies,
account and request identifiers, credentials, project names and customer data.
No provider calls are needed to run the [contract tests](../../tests/contract/).

| Capture | Method and result |
| --- | --- |
| [Conditional writes](s3-conditional-writes.json) | Staging S3-compatible PUTs with new, matching and stale preconditions, readback and 12 competing creates. R2 returned 200 or 412 and exactly one winner. B2 returned 501 for conditional PUTs. The failed expectations record a real capability difference. |
| [Conditional deletion](r2-conditional-delete.json) | R2 conditional DELETE was enforced when probed, not documented by Cloudflare. A stale ETag returned 412 and left the object readable. The current ETag returned 204 and a subsequent read returned 404. |
| [Version semantics](b2-version-semantics.json) | Repeated and concurrent plain B2 PUTs followed by version lists, version-specific GET and plain GET. Newest came first and plain reads returned newest. Twelve writes had nine distinct timestamps. Cleanup removed all 22 probe versions. |
| [Provider reads and validation](vercel-prodigi-stripe-readonly.json) | Live site project GET with and without rollback info, plus invalid-token GET. Both rollback fields were null with rollback info. Prodigi sandbox product, list, quote, missing order and malformed order probes captured success and error shapes. Stripe test-mode account, endpoint and recent event reads found no applicable payload. |
| [Sandbox order](prodigi-sandbox-order-lifecycle.json) | Prodigi v4.0 create, replay with the same idempotency key, get, available actions and cancel. Replay returned the same order. No production order was placed. |

The shared Stripe sandbox forwarded to another product, so the probe avoided
generating events. The Vercel project had no promote or rollback history.
Tests reconstruct minimal projections, filling required identifiers with
placeholders in memory. Alias value types were not captured. Stripe fixtures are synthetic.
See the [unverified-live list](../contract/README.md#unverified-live) before
using these observations for release decisions. These captures do not certify
any end-to-end recovery, isolation, deletion or physical-device drill.
