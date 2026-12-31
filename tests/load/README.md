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
| Edge playback p95 under 200 ms | Edge playback is never exercised. `LOAD_P95_BUDGET_MS` is an in-memory operation budget. |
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
| `findings.test.ts` | Defects in `src/` found by the harness, each registered with `unresolved()`: today's behaviour is asserted by default, the required guarantee when `RAPT_LIVE_STAGING=1`. |
| `metrics.ts` | Writes the numbers-only file the staging gate reads. |

## Run it

| Command | What runs |
|---|---|
| `npm test` | Everything, including the 1,000-customer day (about 50 s) and the soak (about 25 s). |
| `npx vitest run tests/load` | Only this folder. |
| `LOAD_BURST=1 npx vitest run tests/load/load-1k -t burst` | The 5x and 10x bursts. Read "Scaling" first: this takes hours. |

| Variable | Default | Meaning |
|---|---|---|
| `LOAD_CUSTOMERS` | `1000` | Customers in the main day. |
| `LOAD_SEED` | `20270214` | Seed for the main day and the burst. |
| `LOAD_P95_BUDGET_MS` | `5000` | In-memory p95 budget, asserted per customer-facing op class. |
| `LOAD_BURST` | unset | `1` enables the burst runs. This is a scale gate, not a skipped failure. |
| `LOAD_BURST_CUSTOMERS` | `5000,10000` | Burst sizes, comma separated. |
| `CHAOS_EVIDENCE_DIR` | unset | When set, reports are written there as `load-1k.json`, `load-soak.json`, `load-burst-<n>.json`, `load-findings.json`. |
| `RAPT_LIVE_STAGING` | unset | `1` makes each unresolved finding run as its guarantee, which fails until `src/` is fixed. |
| `RAPT_LOAD_METRICS_FILE` | unset | When set, the 1,000-customer day writes the staging gate's numbers there. |

## Staging gate metrics

The keys and limits are defined by the "Harness contract" section of
`docs/ops/STAGING-DRILLS.md`. Two of them need a definition:

| Key | What is measured |
|---|---|
| `synthetic_orders_per_hour` | Simulated customers completed divided by the harness's wall-clock time, reconciles included. It is not a peak rate, an arrival rate or a capacity claim, and passing a limit with it does not prove the launch load target. |
| `duplicate_vendor_orders` | Violations of `vendorExactlyOnce`: orders that did not end with exactly one vendor print order. |

The tests use only in-memory fakes and make no cloud writes; `RAPT_STORE_PREFIX` has nothing
to act on.

A run is repeatable from its seed: the same seed and config give the same `fingerprint`. It
covers the counts, contention, ledger totals and `ackDigest`, a digest of every acknowledged
operation in the order callers were told. It leaves out wall-clock time and the random bytes of
the AES-GCM payloads. Millisecond values vary between runs.

## What one customer does

| Step | Real code exercised |
|---|---|
| Print order | `quote` then `submit` with an idempotency key. The fake vendor sometimes returns 503, and sometimes accepts the order and then fails the response; the caller looks the order up and retries with the same key. Some orders are submitted twice concurrently. |
| Entitlement | `CREDENTIAL_MAPPED` as a two-phase grant. Some are submitted by two or three concurrent callers with the same op id. `BATCH_MINTED` every 50 customers. |
| Check | A sample of customers run `reconstruct()` and resolve their own scan. |
| Later | Some copies get `WITHDRAW_COPY`, some orders `DELETE_ORDER`. Of the withdrawn copies: some get a `REINSTATE_COPY` that is aborted, some a legitimate reinstatement, some a stale one (proposed, withdrawn again, then committed), some a reinstatement whose COMMIT and ABORT race. |

Alongside: edition publications through `executeForwardPublication` with the scripted Vercel
fake, a third of them racing a `WITHDRAW_EDITION` of the same edition; some editions withdrawn
later with customers already holding copies; Witness B faults at `witnessFaultRate`; the
reconciler and Baseline Checkpoints on a schedule; a publication that dies holding the shell
lease is recovered with `recoverOrEmergencyRollback`. If that reports a commit the primary has
not activated, the harness activates only from a sequenced, witnessed COMMIT, never from the
proposal payload alone. Approvals are issued at the simulated time, for four hours.

## Invariants

| Report key | Meaning | How it is checked |
|---|---|---|
| `duplicateWalCommits` | No op id has two COMMITs, two sequenced decisions, or two PROPOSEs. | Raw-bucket audit, at every sample point and at the end. |
| `orphanedDecisions` | After the final reconcile, every `decisions/<op>.json` has its sequenced entry and it is covered by Witness B. | Raw-bucket audit and `reconstruct()`. |
| `withdrawalResurrections` | Nothing a caller was told is blocked can play. | The model records every acknowledged restriction. Checked with `reconstruct()` + `resolvePlay` at sample points under live traffic, at entitlement checks, at the end, on the live primary, and again after destroying the primary and restoring it on a recovery host from a copy of the ledger. |
| `chainAndWitness` | Hash chain intact, decision mutexes agree, final Witness B head is the Log A head, a recovery host reconstructs the same state. | Raw-bucket audit and state digest. |
| `vendorExactlyOnce` | Exactly one vendor print order per client order id, despite retries and duplicate submits. | The fake vendor's own order book. |
| `acknowledgedWritesPresent` | Every acknowledged grant is in the reconstructed state, every acknowledged decision is the one Log A sequenced, and every copy that should play does. | Model against `reconstruct()`. |
| `ackConsistency` | All callers of one op id were told the same decision. | Caller acknowledgements. |
| `restrictionsFinalized` | Every acknowledged restriction was witnessed and finalized on the primary, and nothing is still `PENDING_DURABLE`. | Acknowledged sequence numbers against the primary's finalized ones, before the primary is destroyed. |
| `callerRecoverable` | No caller ended in a state it could not get out of through the public API. | Counted by the caller wrappers. |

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
| `roundTrips` | Object-store, witness and vendor calls per operation, attributed exactly even under concurrency. This is the number that carries over to production. |
| `projection` | **A projection, not a measurement**: p95 round trips times `roundTripMs` (20 ms by default), since `src` issues them one after another. |
| `scaling` | Median round trips and ms per op class around Log A lengths 250, 500, 1000, 2000, 4000, ... |
| `reconcileRuns` | Every reconciler run: Log A length, round trips, ms. |
| `contention` | Store 412s, exhausted append budgets, caller retries, injected witness faults, orphans a caller had to drive, and `unrecoverable` (must be 0). |
| `violations` | Up to 100 messages. Empty means every invariant held. |

Budgeted (customer-facing) op classes: `print_submit`, `restriction`, `grant`,
`entitlement_check`, `publication`. Reported but not budgeted: `reconcile`, `checkpoint`,
`sample_check`, `takeover`.

## Scaling: what was measured

Round trips per operation grow linearly with the Log A length, so a day costs the square of
its size. Measured on the default seed (1,000-customer day, and a 2,000-customer run for the
4,000 row):

| Log A length | Restriction | Grant (propose + commit) | Entitlement check (`reconstruct`) | Reconciler run |
|---|---|---|---|---|
| 250 | 4 | 525 | 472 | |
| 500 | 4 | 1,035 | 976 | 82,173 (at 588) |
| 1,000 | 4 | 2,041 | 1,862 | 315,761 (at 1,156) |
| 2,000 | 4 | 4,075 | 3,871 | 1,265,595 (at 2,315) |
| 4,000 | 4 | 8,114 | 7,574 | 3,887,061 (at 4,078) |

A grant is about two round trips per log entry (`findProposalForOp` runs in both phases and
reads every entry). The reconciler is about 0.23 times the square of the log length, because
it calls `findSequencedDecisionForOp` once per decision. A 1,000-customer day ends near 2,300
entries; projected at 20 ms per round trip, the p95 grant is about two minutes and one
reconciler run is hours. The 10x burst ends near 23,000 entries. Baseline Checkpoints do not
help: they shorten the replay, not the reads.

Wall clock in this harness: 1,000 customers about 47 s, 2,000 customers about 260 s. Expect
5,000 to take the better part of an hour and 10,000 several hours, which is why the burst is
opt-in.

## Findings and what the harness does about them

Each has a reproduction in `findings.test.ts`.

| Id | State on main | Harness |
|---|---|---|
| F1 | Fixed. Two concurrent `proposeGrant` calls for one op id no longer wedge `reconstruct()`. | Workaround removed: `singleFlightPropose` is off by default. |
| F2 | The duplicate COMMIT/ABORT is fixed. A run with `reconcileMode: "concurrent"` still fails: callers exhaust their retry budget against the single reconcile lock (`ReconcileBusyError`, and the 5 minute lease expiring), and a few reconciles refuse with "Orphaned decision proposal mismatch". The last one looks like a read-order race in `readLedger` (log entries and witness are read before decisions), but that is not proven. | Workaround stays: `reconcileMode: "quiesced"`. |
| F3 | Fixed. The ledger now requires an explicit payload cipher. | Nothing to work around. |
| F4 | Open. A takeover that loses the Witness B write for its `EPOCH_INCREMENT` leaves a lease no later takeover can clear. | Workaround stays: takeovers run with witness faults suppressed and ledger writers paused. `takeoverWitnessFaults: true` leaves faults on; `findings.test.ts` runs that workload. |

Not defects, but a caller has to know them:

| Behaviour | What the harness does |
|---|---|
| `PreconditionFailedError` covers both retryable sequence contention and semantic conflicts, with no typed distinction. | The store wrappers record which call raised the 412, and `classifyLedgerError` uses that, not the message. Only append contention is retried blindly. |
| `commitGrant` refuses a proposal that Witness B does not hold yet. | A proposal recovered after a failed `proposeGrant` is witnessed before it is committed. |
| `proposeGrant` and `abortGrant` throw after their entry is durable if Witness B fails or is already ahead. | After any failure the caller looks for the proposal or the decision and continues from it. |
| A failed `commitGrant` may have written the decision mutex. It cannot be retried. | The caller reads the mutex, waits for the sequenced entry, and runs the reconciler if it never appears. |
| Witness B rejects a head lower than its own. Under concurrency that is routine. | Treated as "already covered". |
| Two submissions of one restriction append two RESTRICT entries. | Accepted: restrictions are idempotent and the later one wins against a reinstatement. |
| A publication that hits a Witness B fault keeps the lease, and the only recovery `src` offers is an emergency rollback with an epoch increment. | Done as the runbook says; the edition is then treated as neither live nor rejected. |

## Limits

- The stores are in memory and each call is atomic. Real R2/B2 latency, throttling, list
  pagination (1,000 keys per page), eventual consistency of listings and partial network
  failures are not modelled. Listing is one round trip here whatever the bucket size.
- One Node process, one event loop. "Concurrency" is interleaved async callers, not separate
  machines; there is no clock skew and no process death mid-operation (the chaos drills cover
  crashes). The gate that works around F2 is in-process and would not exist across real workers.
- Faults are injected on Witness B and the fake print vendor only. Log A faults belong to the
  chaos drills.
- The print vendor and Vercel are fakes. Exactly-once print ordering is proved against a fake
  that honours `Idempotency-Key`, not against Prodigi.
- Millisecond figures are CPU time for JSON and schema parsing, not I/O. The projection is
  arithmetic on measured round-trip counts with an assumed 20 ms.
- Entitlement checks call `reconstruct()` directly. Production plays go through the edge
  manifest, which this harness does not exercise.

Staging still has to prove: real p95 against R2/B2 at a 1,000-order day and at the 5x and 10x
burst sizes, with multiple worker processes; reconciler and takeover behaviour with real
workers running; print idempotency against the Prodigi sandbox; and that the run holds these same invariants with the remaining workarounds
switched off (`reconcileMode: "concurrent"`, `takeoverWitnessFaults: true`).
