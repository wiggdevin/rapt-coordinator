# Chaos drills (Target Architecture v2.7, section 6)

Automated harness for the ten mandatory pre-launch drills, run against the real
`TwoPhaseLedger`, `SerializedShellCoordinator` and `ProdigiFulfillmentAdapter` in `src/`.
Everything runs in memory with injected faults. No network, no credentials, no customer data.

## Run

| Command | What it does |
|---|---|
| `npm test` | Runs every drill and the 1k/day load harness (`tests/load`). |
| `npx vitest run tests/chaos` | Drills only (about 3 s). |
| `npx tsc -p tests/chaos/tsconfig.json` | Typechecks `tests/chaos` and `tests/load`. The root `tsconfig.json` excludes tests. |
| `CHAOS_EVIDENCE_DIR=./evidence npx vitest run tests/chaos` | Also writes one `<drill>.json` evidence file per drill (counts, statuses and synthetic ids only). |
| `CHAOS_SHOW_FINDINGS=1 npx vitest run tests/chaos/drill-02-wal-takeover-crash.test.ts` | Runs drill 2's findings as plain tests so their real failure messages show. |

## Drill map

| Drill | File | Tests | Findings |
|---|---|---|---|
| 1. Vercel settlement and crash (promote 201/202, rollback, `?rollbackInfo=true`, timeout, 409, 3-min stale job, revoked token) | `drill-01-vercel-settlement.test.ts` | 80 | 2 |
| 2. WAL + takeover + pre-PROPOSE crash, with a crash sweep over every store write | `drill-02-wal-takeover-crash.test.ts` | 32 | 8 |
| 3. Concurrent WithdrawEdition at every publication state | `drill-03-concurrent-withdraw.test.ts` | 34 | 0 |
| 4. Ops-offline litmus: standalone emergency rollback, incompatible shell refusal, card scan matrix | `drill-04-ops-offline-litmus.test.ts` | 27 | 4 |
| 5. Primary DB destruction and full baseline reconstruction | `drill-05-primary-destruction-baseline.test.ts` | 15 | 2 |
| 6. Aborted reinstatement under advancing witness (100/101/102) | `drill-06-aborted-reinstatement.test.ts` | 29 | 0 |
| 7. Truncated Log A tail behind Witness B stays fail-closed | `drill-07-truncated-log-fail-closed.test.ts` | 33 | 4 |
| 8. Deletion during an active Mode B worker, PROVISIONAL to FINAL receipt, Prodigi chaos | `drill-08-deletion-active-worker.test.ts` | 22 | 3 |
| 9. Agent-isolation negative test and public-repo credential hygiene scan | `drill-09-agent-isolation-negative.test.ts` | 36 | 0 |
| 10. Scan matrix and off-host DR restore | `drill-10-scan-matrix-dr-restore.test.ts` | 11 | 0 |

## Support layer (`support/`)

| File | Provides |
|---|---|
| `stores.ts` | `ChaosObjectStore` (R2/B2 conditional-write semantics, fault rules that fire before or after the write is applied, seeded interleaving, snapshot, truncate, tamper) and `ChaosWitnessStore` (outage, lost commit, lost ack). |
| `vercel.ts` | `ScriptedVercel`: asynchronous alias jobs, status queues, 409s, client timeouts with or without the provider applying the mutation, stale jobs, token revocation. |
| `primary.ts` | `FakePrimaryDb`: publication adapter and PENDING_DURABLE hook, with destroy and restore-from-ledger. |
| `invariants.ts` | `auditLedger` (an audit of the raw bucket that does not call `reconstruct()`), `resolvePlay` (reference fail-closed entitlement decision), `stateDigest`. |
| `fixtures.ts` | `makeWorld`, `makeApproval`, `makePrintJob`, `ManualClock`, `recordEvidence`. |

## How findings are recorded

A test that asserts a guarantee the code in `src/` does not currently meet is kept with its
correct assertion and registered with `it.fails`, under a comment that starts `// FINDING:`.
The suite stays green while the defect exists. When the defect is fixed, that test starts
failing with "expected to fail": change `it.fails` to `it` in the same change as the fix.
No test here is skipped or weakened to get green.

## Findings against `src/` (27 tests, grouped by root cause)

| # | Severity | Finding | Where |
|---|---|---|---|
| 1 | High, access can expand | A Log A tail truncated by exactly one entry is healed by the next append. `appendLogA` never compares the Log A tail with the Witness B head, and the witness accepts a new head at the same sequence with a different hash. A lost WITHDRAW or DELETE then becomes playable. Reachable through `recordRestriction`, `reconcilePendingDecisions` and a coordinator takeover. | drill 7 (3 tests) |
| 2 | High, permanent outage | Duplicate sequenced decisions. A reconciler treats an in-flight `commitGrant` (mutex written, append pending) as an orphan and appends its COMMIT; the committer appends a second one. `reconstruct()` then fails closed forever. | drill 2, `tests/load/findings.test.ts` |
| 3 | High, permanent outage | Duplicate PROPOSE. `proposeGrant` is check-then-append; two concurrent calls for one op id both append when the cipher is non-deterministic (AES-GCM). `reconstruct()` then fails closed forever. | `tests/load/findings.test.ts` |
| 4 | High, liveness | A shell lease holding an intent the provider never accepted can never be resolved: every takeover waits for a settlement that cannot arrive, and `expires_at` is never read. Triggered by a lost promote, repeated 409, a single Witness B blip during EPOCH_INCREMENT, or a crash between the lease write and the provider call. | drills 1, 2, 4, `tests/load/findings.test.ts` |
| 5 | High, liveness | Emergency rollback has no entry point when no lease is held, so a bad shell that went fully live cannot be rolled back by Plane C alone. | drill 4 |
| 6 | Medium | `locks/wal-reconcile.json` has no owner, TTL or fencing. A reconciler that dies holding it silently disables reconciliation. | drill 2 |
| 7 | Medium | A delayed PROPOSE landing inside the pre-PROPOSE ABORT window leaves `[PROPOSE, ABORT without ref_seq]`, and `reconstruct()` fails closed forever. | drill 2 |
| 8 | Medium | With a `PrimaryDurableHook` wired, emergency rollback cannot complete while the primary DB is down: EPOCH_INCREMENT calls `markPendingDurable` first. | drill 2 |
| 9 | Medium | `compareSemver` drops everything after a second hyphen and does not strip build metadata, so the shell compatibility gate can accept an older shell. | drill 4 (2 tests) |
| 10 | Medium | Restoring an encrypted log with no cipher configured returns a partial state (the plaintext test cipher is the silent default), losing consumed approvals. | drill 5 |
| 11 | Medium | `DeletionReceiptSchema` accepts FINAL with an external copy still outstanding, and FINAL without `finalized_at`. | drill 8 (2 tests) |
| 12 | Low | A wrong AES key, unparseable entry bytes or wrongly shaped JSON throw raw errors, not `RecoveryFailClosedError`. No state is returned. | drills 5, 7 |
| 13 | Low | `verifyWebhook` derives `event_id` from the wall clock when the body has no id, so a replayed event cannot be deduplicated. | drill 8 |
| 14 | Low | With a deterministic cipher, a `proposeGrant` whose append failed can never be retried (412 on the payload blob key). | `tests/load/findings.test.ts` |

Scaling of ledger operations with log length is reported in `tests/load/README.md`.

## What these drills do not prove

These are in-process drills against fakes. Section 6 asks for empirical evidence on isolated
staging and on physical cards, and that is still required before selling:

| Drill | Still needs |
|---|---|
| 1, 4 | Real Vercel behaviour: 409 drain timing, real `lastAliasRequest` shapes, the real 403 body, request timeouts (`HttpVercelApiClient` sets none). |
| 2, 5, 6, 7 | Real R2/B2 conditional-write and listing semantics, and whether the real Witness B does compare-and-swap on its head (this decides how exploitable finding 1 is in production). The real offline recovery kit procedure. |
| 8 | The real Mode B and deletion workers (in `rapt-private`) racing on real buckets, provider-enforced grant expiry, a real Prodigi deletion ticket closing. The fence in drill 8 is a reference model of the contract. |
| 9 | Cloud consoles, bucket IAM, the print vault, real Vercel token scopes, the Component 6 HTTP endpoints. Emitted in evidence as `requires_staging_evidence`. |
| 10 | Every physical scan. The 120-row device matrix is emitted as `requires_human_evidence` with `physical_scan: "not_run"`. Also a restore from real off-site replicas onto a real non-Vercel static host. |
