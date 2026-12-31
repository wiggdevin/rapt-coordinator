# rapt-coordinator
Rapt AR Cards — Two-phase WAL, atomic mutex, Vercel staged coordinator, pg-boss queue &amp; print/delivery API adapter

## Signed ledger recovery

For a fresh signed namespace, configure every reader and writer with the same unique `WAL_CHECKPOINT_LEDGER_ID` and an Ed25519 `WAL_CHECKPOINT_PUBLIC_KEY_PEM` (SPKI). Give only the checkpoint issuer the matching `WAL_CHECKPOINT_PRIVATE_KEY_PEM` (PKCS#8) as a secret. Keep key material outside the repository and storage buckets. Staging and production require the ledger ID and public key. Only local development and tests may omit all three settings. For unsigned configuration set `RAPT_ENVIRONMENT=local` and use distinct bucket names containing the component `local`. Partial or malformed settings fail closed.

```ts
const { logA, witnessB, cipher, checkpoints } = createStoresFromEnv();
const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
```

Run regular full audits. A verified integrity failure blocks grants and fast recovery across signed instances until a successful full audit. Class 1 restrictions can still be recorded in Log A. See the [storage design](docs/storage/WITNESS-B-DESIGN.md) for permissions, request budgets and recovery limits.

When a shared fence write fails, the detecting instance keeps refusing grants and retries publication on the next check. A conditional write conflict triggers an immediate retry. Other instances can see the failure only once the marker is durable. Investigate failed publication immediately.

If a stored payload matches its expected digest but decryption raises `PayloadDecryptionError`, the affected instance emits a `payload-key` event through `onCacheEvent` and refuses further grants. It can still record restrictions. No shared fence is written for this local error. Check the environment, key labels and historical keys, then replace the instance with corrected configuration.

### Capacity and checkpoint cadence

Each cold recovery downloads every encrypted segment in the selected checkpoint, plus the manifest and subsequent records. Each segment holds up to 2 MiB of snapshot data before encoding and encryption. In a fake-store workload with UUID identifiers, 150,000 entries took 48.9 MB, about 326 stored bytes per entry. The projections below use decimal MB. Identifier lengths, unresolved proposals and application payload sizes affect the result.

| Ledger entries | Estimated checkpoint download |
| ---: | ---: |
| 100,000 | 32.6 MB |
| 500,000 | 163 MB |
| 1,000,000 | 326 MB, above the supported limit |

Expect approximately one more segment GET per 10,000 to 11,000 entries in that workload. At 32 segments and above, issuance and verified manifest reads report `onCacheEvent` with kind `checkpoint-segments`, the covered sequence and the segment count in `size`. Plan capacity changes at that warning. This version supports at most **64 segments** and refuses larger images on issuance and load.

Start with one checkpoint every 50 appended records if cold recovery latency matters. Measure the suffix and adjust the interval against the cost of a full audit per issuance. In one local measurement, the first withdrawal on a new instance went from 25 requests just after a checkpoint to 271 requests with 100 additional entries. Run one issuer per namespace.

### When full reads still happen

- Explicit audits and checkpoint issuance read from genesis. A cold start without a usable checkpoint, including unsigned recovery, can also read the entire history.
- A retry of a restriction or ABORT older than the checkpoint can need the full history to confirm the original witness record.
- A new instance recording a restriction with Witness B down or the audit fence raised must verify all of Log A. Witness preflight shares one second across witness reads and sequence retries. Time spent reading R2 is separate.
- A witness write that exhausts retries reads the full witness history to resolve an uncertain outcome.
- An invalid locator, an older baseline committed late, or a failed checkpoint or suffix verification can force full replay. Read fallback events use `onCacheEvent` with kind `read`. Monitor them for repeated full scans. Grants, lookups and reconciliation propagate storage authorization, malformed response, unsupported conditional operation and availability errors. A verified integrity failure during full replay raises the shared fence.
- A restriction can bypass failed checkpoint recovery and verify Log A and Witness B directly. If the witness is unavailable, the restriction can be recorded unwitnessed. A failed direct chain verification still surfaces its own error.
