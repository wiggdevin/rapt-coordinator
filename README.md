# rapt-coordinator
Rapt AR Cards — Two-phase WAL, atomic mutex, Vercel staged coordinator, pg-boss queue &amp; print/delivery API adapter

## Signed ledger recovery

For a fresh signed namespace, configure every reader and writer with the same unique `WAL_CHECKPOINT_LEDGER_ID` and an Ed25519 `WAL_CHECKPOINT_PUBLIC_KEY_PEM` (SPKI). Give only the checkpoint issuer the matching `WAL_CHECKPOINT_PRIVATE_KEY_PEM` (PKCS#8) as a secret. Keep key material outside the repository and storage buckets. Omitting all three settings retains unsigned recovery. Partial or malformed settings fail closed.

```ts
const { logA, witnessB, cipher, checkpoints } = createStoresFromEnv();
const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
```

Run regular full audits. A verified integrity failure blocks grants and fast recovery across signed instances until a successful full audit. Class 1 restrictions can still be recorded in Log A. See the [storage design](docs/storage/WITNESS-B-DESIGN.md) for permissions, request budgets and recovery limits.
