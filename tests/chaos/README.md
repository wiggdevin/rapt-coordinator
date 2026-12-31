# Chaos drills (Target Architecture v2.7, section 6)

Automated harness for the ten mandatory pre-launch drills, run against the real
`TwoPhaseLedger`, `SerializedShellCoordinator` and `ProdigiFulfillmentAdapter` in `src/`.
Everything runs in memory with injected faults. No network, no credentials, no customer data.

## Run

| Command | What it does |
|---|---|
| `npm test` | Runs every drill and the 1k/day load harness (`tests/load`). |
| `npx vitest run tests/chaos` | Drills only (a few seconds). |
| `npx tsc -p tests/chaos/tsconfig.json` | Typechecks `tests/chaos` and `tests/load`. The root `tsconfig.json` excludes tests. |
| `CHAOS_EVIDENCE_DIR=./evidence npx vitest run tests/chaos` | Also writes one `<drill>.json` evidence file per drill. Its status is derived from test outcomes. |
| `RAPT_LIVE_STAGING=1 npx vitest run tests/chaos tests/load` | The deployment gate's view: every unresolved guarantee runs as the requirement itself and fails. |

Each `drill-NN-*.test.ts` passes a `StoreFactory` to `scenarios/drill-NN-*.ts`. The default is in
memory. A staging runner can supply a factory over real isolated stores; that runner does not
exist yet, and these runs contact no provider.

## Drill map

| Drill | Scenario | Tests | Unresolved |
|---|---|---|---|
| 1 | Vercel settlement and crash: promote, rollback, `?rollbackInfo=true`, timeout, 409, stale job, revoked token | 85 | 3 |
| 2 | WAL, takeover and pre-PROPOSE crash, with a crash sweep over store writes | 36 | 9 |
| 3 | Concurrent WithdrawEdition at every publication state | 34 | 3 |
| 4 | Ops-offline litmus: standalone emergency rollback and incompatible shell refusal | 27 | 4 |
| 5 | Primary DB destruction and baseline reconstruction | 15 | 1 |
| 6 | Aborted reinstatement under an advancing witness | 29 | 0 |
| 7 | Truncated Log A behind Witness B stays fail-closed | 34 | 4 |
| 8 | Deletion during an active Mode B worker, receipts, Prodigi faults | 29 | 3 |
| 9 | Agent isolation negative test and credential hygiene scan | 37 | 0 |
| 10 | Credential resolution, scan matrix and off-host restore | 13 | 0 |

## Support layer (`support/`)

| File | Provides |
|---|---|
| `stores.ts` | `ChaosObjectStore` (R2/B2 conditional-write semantics, fault rules that fire before or after the write is applied, seeded interleaving, snapshot, truncate, tamper) and `ChaosWitnessStore` (outage, lost commit, lost ack). |
| `vercel.ts` | `ScriptedVercel`: asynchronous alias jobs, status queues, 409s, client timeouts with or without the provider applying the mutation, stale jobs, token revocation. |
| `primary.ts` | `FakePrimaryDb`: publication adapter and PENDING_DURABLE hook, with destroy and restore-from-ledger. |
| `invariants.ts` | `auditLedger` (an audit of the raw bucket that does not call `reconstruct()`), `resolvePlay` (reference fail-closed entitlement decision), `stateDigest`. |
| `fixtures.ts` | `makeWorld`, `makeApproval`, `makePrintJob`, `ManualClock`, `recordEvidence`. |

## Unresolved guarantees

A safety property the code in `src/` does not yet meet is registered with `unresolved()`
(`support/guarantee.ts`). There is no `it.fails`, skip or todo.

| Where it runs | What the test asserts | Result while the defect exists |
|---|---|---|
| Normal run | Today's behaviour, precisely. The test name starts `today, unresolved:` and states the requirement. | Passes. It fails once `src/` changes, which forces the test to be updated. |
| Deployment gate (`RAPT_LIVE_STAGING=1`) | The requirement. The test name starts `guarantee:`. | Fails, so the gate stays red. |

A green normal run therefore does **not** mean the guarantees hold.

### What is unresolved against `src/` on `main`

| Severity | Finding | Drills |
|---|---|---|
| Access can expand | A Log A tail truncated by one entry is healed by the next append, and a lost withdrawal or deletion becomes playable. | 7 |
| Irrevocability | A takeover can roll back and release over a COMMIT decision that is not witnessed or sequenced. | 2 |
| Irrevocability | The shell lease is released when a withdrawal lands during COMMIT, before activation. | 3 |
| Permanent outage | A reconciler or a concurrent propose writes duplicate entries and `reconstruct()` fails closed forever. | 2, load |
| Stuck lease | A provider intent with no durable proof of dispatch or rejection cannot be resolved; one Witness B blip is enough. | 1, 2, 4, load |
| Freeze missing | A failed job that leaves an unexpected deployment live releases the lease. | 1 |
| No entry point | No standalone emergency rollback when no lease is held. | 4 |
| Reconcile lock | A dead reconciler's lock is never reclaimed. | 2 |
| Primary down | A ledger wired to the primary hook cannot complete a primary-down rollback. | 2 |
| Compatibility gate | `compareSemver` mishandles hyphenated prereleases and build metadata. | 4 |
| Integrity | A COMMIT without `decision_hash` is accepted by `reconstruct()`. | 7 |
| Recovery | Restoring encrypted grants with no cipher returns a partial state. | 5 |
| Receipts and events | Two receipt schema gaps and an unstable webhook event id. | 8 |

## What these drills do not prove

These are simulated, in-memory drills against fakes. Staging and physical evidence is still
required before selling:

| Drill | Still needs |
|---|---|
| 1, 4 | Real Vercel behaviour, request timeouts, and Plane A actually powered off. |
| 2, 5, 6, 7 | Real R2/B2 semantics (quoted ETags, listing, B2 version history), a real database, a signed recovery artifact (`src/` has no signing). |
| 8 | The real Mode B and deletion workers in `rapt-private`, real grant expiry, a real Prodigi deletion ticket. The fence here is a reference model. |
| 9 | Cloud consoles, bucket IAM, the print vault, real Vercel token scopes, the Component 6 endpoints. |
| 10 | Every physical scan, a real non-Vercel static host, production keys, and the published edge manifest format. |

The witness fake is looser than a real witness (it accepts a gap, or a different hash at the same
sequence), matching `src/`'s reference store on `main`. It is tightened with PR #4.
