# Load and concurrency harness

A synthetic customer day against the real `TwoPhaseLedger`, `SerializedShellCoordinator` and
`ProdigiFulfillmentAdapter` from `src/`. A pool of simulated Plane C workers runs customer
journeys concurrently over an in-memory object store that interleaves callers between their
reads and their conditional writes. At the end, and at sample points during the run, the
harness checks the ledger against an independent model of what callers were told.

**Every run here is simulated and in memory.** It tests ledger invariants under concurrency. It
does not prove the launch load target, and no number it produces should be quoted as if it did.

## What this run does not cover

| Definition-of-done load criterion | What the harness does instead |
|---|---|
| 1,500 orders/hour peak arrival curve | An unpaced task pool. No timed arrivals, no completion windows. |
| 100,000 scans/day | None. The 136 `reconstruct()` calls on the default seed are entitlement checks, not scan traffic: no edge, cache or CDN request. |
| Edge playback p95 under 200 ms | Edge playback is never exercised. Latencies here are in-memory operation times. |
| No connection exhaustion | No database, connection pool or connection limit. |
| No dropped webhooks | No Stripe or print-event webhooks are sent or reconciled. Only the fake vendor's requests, timeouts and idempotency. |
| Queue drain | No queue, backlog, redelivery or drain measurement. |

These need a separate timed staging workload.

Everything is synthetic: ids are counters, credential hashes are `sha256` of a label, the
print recipient is the shared fixture. There are no secrets and no personal data.

## Files

| File | What it is |
|---|---|
| `harness.ts` | The engine. `runLoad(config, stores)` returns a plain JSON `LoadReport`; `stores` is a `StoreFactory`, in memory by default. No vitest imports. |
| `load-1k.test.ts` | The 1,000-customer day, a multi-seed soak, a determinism check, error classification, takeover activation and the opt-in burst. |
| `findings.test.ts` | Six regression tests for defects the harness found. They run the same way in both modes. |
| `metrics.ts` | Writes the numbers-only file the staging gate reads. |

## Run it

| Command | What runs |
|---|---|
| `npm test` | Everything, including the 1,000-customer day (about 50 s) and the soak (about 25 s). |
| `npx vitest run tests/load` | Only this folder. |
| `LOAD_BURST=1 npx vitest run tests/load/load-1k -t burst` | The 5x and 10x bursts. This takes hours. |

| Variable | Default | Meaning |
|---|---|---|
| `LOAD_CUSTOMERS` | `1000` | Customers in the main day. |
| `LOAD_SEED` | `20270214` | Seed for the main day and the burst. |
| `LOAD_P95_BUDGET_MS` | unset | When set, the 1,000-customer day also asserts this p95 budget per customer-facing op class. |
| `LOAD_BURST` | unset | `1` enables the burst runs. This is a scale gate, not a skipped failure. |
| `LOAD_BURST_CUSTOMERS` | `5000,10000` | Burst sizes, comma separated. |
| `CHAOS_EVIDENCE_DIR` | unset | When set, reports are written there as `load-1k.json`, `load-soak.json`, `load-burst-<n>.json`, `load-findings.json`. |
| `RAPT_LIVE_STAGING` | unset | The staging gate sets `1`. These tests assert the same things either way. |
| `RAPT_LOAD_METRICS_FILE` | unset | When set, the 1,000-customer day writes the staging gate's numbers there. |

## Staging gate metrics

The keys and limits are defined by the "Harness contract" section of
`docs/ops/STAGING-DRILLS.md`. Some need a definition:

| Key | What is measured |
|---|---|
| `synthetic_orders_per_hour` | Simulated customers completed divided by the harness's wall-clock time, reconciles included. It is not a peak rate, an arrival rate or a capacity claim, and passing a limit with it does not prove the launch load target. |
| `duplicate_vendor_orders` | Distinct `vendorExactlyOnce` messages. |

`duplicate_vendor_orders`, `lost_acknowledged_writes` and `withdrawal_resurrections` count
distinct messages, not incidents: one fault can count several times. Their limit is zero, so this
cannot turn a failure into a pass.

The tests use only in-memory fakes and make no cloud writes; `RAPT_STORE_PREFIX` has nothing
to act on.

A run's choices come from its seed. The `fingerprint` covers counts, contention, ledger totals
and `ackDigest`, a digest of the recorded history (not strictly the order callers were told).
The ledger's witness deadlines run on real time, so a slow machine can change it. It leaves out
times and the random bytes of the AES-GCM payloads.

## What one customer does

| Step | Real code exercised |
|---|---|
| Print order | `quote` then `submit` with an idempotency key. The fake vendor sometimes returns 503, and sometimes accepts the order and then fails the response. After a failed submit the caller looks the order up and returns it if found. Only if nothing is found does it retry with the same key. Some orders are submitted twice concurrently. |
| Entitlement | `CREDENTIAL_MAPPED` as a two-phase grant. Some are submitted by two or three concurrent callers with the same op id. `BATCH_MINTED` every 50 customers. |
| Check | A sample of customers run `reconstruct()` and resolve their own scan. |
| Later | Some copies get `WITHDRAW_COPY`, some orders `DELETE_ORDER`. Of the withdrawn copies: some get a `REINSTATE_COPY` that is aborted, some a legitimate reinstatement, some a stale one (proposed, withdrawn again, then committed), some a reinstatement whose COMMIT and ABORT race. |

Alongside: edition publications through `executeForwardPublication` with the scripted Vercel
fake, some with a `WITHDRAW_EDITION` of the same edition scheduled beside them, which may only
start after the publication ends; an edition may also be withdrawn later with customers already
holding copies; Witness B faults at `witnessFaultRate`; the
lease is recovered with `recoverOrEmergencyRollback`. If that reports a commit the primary has
not activated, the harness activates only from a sequenced, witnessed COMMIT, never from the
proposal payload alone. Approvals are issued at the simulated time, for four hours.

## Invariants

| Report key | Meaning | How it is checked |
|---|---|---|
| `duplicateWalCommits` | No op id has two COMMITs, two sequenced decisions, or two PROPOSEs. | Raw-bucket audit, at every sample point and at the end. |
| `orphanedDecisions` | After the final reconcile, every `decisions/<op>.json` has its sequenced entry and it is covered by Witness B. | Raw-bucket audit and `reconstruct()`. |
| `withdrawalResurrections` | Nothing a caller was told is blocked can play. | The model records every acknowledged restriction. Playback is resolved against `reconstruct()` at sample points, entitlement checks, the end, and on a recovery host after the primary is destroyed. The live and restored primaries are checked by membership of their restriction sets. |
| `chainAndWitness` | Hash chain intact, decision mutexes agree, final Witness B head is the Log A head, a recovery host reaches the same access state. | Raw-bucket audit and a digest of the access state. |
| `vendorExactlyOnce` | Exactly one vendor print order per client order id, despite retries and duplicate submits. | The fake vendor's own order book. |
| `acknowledgedWritesPresent` | Every acknowledged grant is in the reconstructed state, every acknowledged decision is the one Log A sequenced, and every copy that should play does. | Model against `reconstruct()`. |
| `ackConsistency` | All callers of one op id were told the same decision. | Caller acknowledgements. |
| `restrictionsFinalized` | Every acknowledged restriction was witnessed and finalized on the primary, and nothing is still `PENDING_DURABLE`. | Acknowledged sequence numbers against the primary's finalized ones, before the primary is destroyed. |
| `callerRecoverable` | No caller wrapper gave up. Some failures, such as a checkpoint that uses up its attempts, only raise a counter. | Counted by the bounded caller wrappers. |

A grant is only acknowledged once its COMMIT is sequenced and covered by Witness B. A
restriction follows architecture section 3: `PENDING_DURABLE`, then Log A, then Witness B, then
finalize and acknowledge. It blocks playback from the first step, but the caller is told it
succeeded only after the last. When `recordRestriction` returns unwitnessed, the harness retries
the witness and calls `finalizeRestriction` itself.

During the run, a copy only counts at a sample point if its expected state did not change
while the ledger was being read. That keeps the mid-run checks free of false alarms without
weakening them: a copy that is blocked stays in the check for the whole of an aborted or stale
reinstatement.

## Reading the report

| Section | Notes |
|---|---|
| `label`, `stores` | Says the run is simulated, and which store factory backed it. |
| `latencyMs` | In-memory wall clock per op class, with the configured concurrency sharing one event loop. Useful for regressions, not as a provider latency. `grant` p99 and max include waiting behind the reconciler. |
| `roundTrips` | Calls into the store, witness and vendor APIs per operation. Calls can overlap, and nested work counts toward its parent. |
| `projection` | **A projection, not a measurement**: p95 call counts times `roundTripMs` (20 ms by default), as if every call ran one after another. |
| `scaling` | Median calls and ms per op class around Log A lengths 250, 500, 1000, 2000, 4000, ... |
| `reconcileRuns` | The first 40 measured reconciliation attempts: Log A length, calls, ms. |
| `contention` | Counters. Injected witness faults count arming attempts and leave out forced takeover faults. Orphan drives count requests. `unrecoverable` must be 0. |
| `violations` | Up to 100 messages. Empty means every invariant held. |

Budgeted (customer-facing) op classes: `print_submit`, `restriction`, `grant`,
`entitlement_check`, `publication`. Reported but not budgeted: `reconcile`, `checkpoint`,
`sample_check`, `takeover`.

The report prints the numbers of its own run. None are recorded here.

## Reconciler

`reconcileMode: "quiesced"` keeps the harness's own reconciler runs away from its commits. A run
with `"concurrent"` still fails: callers use up their retries against the single reconcile lock.

## Limits

- The stores are in memory and each call is atomic. Real R2/B2 latency, throttling, list
  pagination (1,000 keys per page), eventual consistency of listings and partial network
  failures are not modelled. Listing is one round trip here whatever the bucket size.
- One Node process, one event loop. "Concurrency" is interleaved async callers, not separate
  machines; there is no clock skew and no process death mid-operation (the chaos drills cover
  crashes). The quiesced reconciler gate is in-process and would not exist across real workers.
- Faults are injected on Witness B and the fake print vendor only. Log A faults belong to the
  chaos drills.
- The print vendor and Vercel are fakes. Exactly-once print ordering is proved against a fake
  that honours `Idempotency-Key`, not against Prodigi.
- Millisecond figures are elapsed wall time in one process, not I/O. The projection is call
  counts multiplied by an assumed 20 ms.
- Entitlement checks call `reconstruct()` directly. Production plays go through the edge
  manifest, which this harness does not exercise.

Staging still has to prove: real p95 against R2/B2 at a 1,000-order day and at the 5x and 10x
burst sizes, with multiple worker processes; reconciler and takeover behaviour with real
workers running; print idempotency against the Prodigi sandbox; and that the run holds these same invariants with the remaining workarounds
switched off (`reconcileMode: "concurrent"`, `takeoverWitnessFaults: true`).
