# Load and concurrency harness

A synthetic customer day against the real `TwoPhaseLedger`, `SerializedShellCoordinator` and
`ProdigiFulfillmentAdapter` from `src/`. A pool of simulated Plane C workers runs customer
journeys concurrently over an in-memory object store that interleaves callers between their
reads and their conditional writes. At the end, and at sample points during the run, the
harness checks the ledger against an independent model of what callers were told.

Everything is synthetic: ids are counters, credential hashes are `sha256` of a label, the
print recipient is the shared fixture. There are no secrets and no personal data.

## Files

| File | What it is |
|---|---|
| `harness.ts` | The engine. `runLoad(config)` returns a plain JSON `LoadReport`. No vitest imports. |
| `load-1k.test.ts` | The 1,000-customer day, a multi-seed soak, a determinism check, and the opt-in burst. |
| `findings.test.ts` | Defects in `src/` found by the harness, each a minimal `it.fails` reproduction. |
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
| `CHAOS_EVIDENCE_DIR` | unset | When set, reports are written there as `load-1k.json`, `load-soak.json`, `load-burst-<n>.json`. |

| `RAPT_LOAD_METRICS_FILE` | unset | When set, the 1,000-customer day writes the staging gate's numbers there. |

## Staging gate metrics

The keys and limits are defined by the "Harness contract" section of
`docs/ops/STAGING-DRILLS.md`. Two of them need a definition:

| Key | What is measured |
|---|---|
| `peak_orders_per_hour` | Customers completed divided by the run's wall-clock time, reconciles included. The synthetic day has no time-of-day curve, so this is a sustained in-memory rate, not an observed peak and not a provider capacity claim. |
| `duplicate_vendor_orders` | Violations of `vendorExactlyOnce`: orders that did not end with exactly one vendor print order. |

The harness uses only in-memory fakes, so `RAPT_LIVE_STAGING` and `RAPT_STORE_PREFIX` have
nothing to act on: it makes no cloud writes.

A run is deterministic from its seed: the same seed and config give the same `fingerprint`.
Only the millisecond columns vary between runs.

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
lease is recovered with `recoverOrEmergencyRollback`.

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
| `callerRecoverable` | No caller ended in a state it could not get out of through the public API. | Counted by the caller wrappers. |

A grant is only acknowledged once its COMMIT is sequenced and covered by Witness B. A
restriction is acknowledged once it is in Log A (unwitnessed entries may restrict).

During the run, a copy only counts at a sample point if its expected state did not change
while the ledger was being read. That keeps the mid-run checks free of false alarms without
weakening them: a copy that is blocked stays in the check for the whole of an aborted or stale
reinstatement.

## Reading the report

| Section | Notes |
|---|---|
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
| 500 | 4 | 1,035 | 976 | 82,107 (at 586) |
| 1,000 | 4 | 2,041 | 1,862 | 314,137 (at 1,150) |
| 2,000 | 4 | 4,075 | 3,871 | 1,250,499 (at 2,299) |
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

| Id | Defect | Harness workaround |
|---|---|---|
| F1 | Two concurrent `proposeGrant` calls for one op id both append a PROPOSE; `reconstruct()` then fails closed forever. | `singleFlightPropose` (default on): duplicate submissions share one propose, as a caller with an idempotency table would. The commit phase still races for real. |
| F2 | A reconciler that overlaps an in-flight `commitGrant`/`abortGrant` appends a second COMMIT/ABORT; `reconstruct()` then fails closed forever. | `reconcileMode: "quiesced"` (default): the reconciler only runs while no commit or abort is in flight. `src` has no cross-process way to guarantee this. |
| F3 | With a deterministic payload cipher (the default when none is configured), `proposeGrant` cannot be retried after its append failed. | The harness uses `AesGcmPayloadCipher`, the production cipher. |
| F4 | A takeover that loses the Witness B write for its `EPOCH_INCREMENT` leaves a lease no later takeover can clear. | Takeovers run with witness faults suppressed and all ledger writers paused. |

Not defects, but a caller has to know them:

| Behaviour | What the harness does |
|---|---|
| `PreconditionFailedError` covers both retryable sequence contention and semantic conflicts; only the message tells them apart. | `classifyLedgerError` reads the message. Only append contention is retried blindly. |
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
  crashes). The two gates that work around F1 and F2 are in-process and would not exist across
  real workers.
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
workers running; print idempotency against the Prodigi sandbox; and that the fixes for F1 to
F4 hold with these same invariants once the workarounds are switched off
(`singleFlightPropose: false`, `reconcileMode: "concurrent"`).
