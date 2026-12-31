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

### Repeating an operation

With the signed R2/B2 adapters, an identical retry returns the original sequence and witness result. For an older operation outside the current window, the ledger verifies its indexed Log A entry and all B2 versions of **that sequence alone**. It checks the witness sequence, epoch, hash and timestamp against Log A. A missing record, delete marker, conflicting version or mismatch fails verification.

These are exact fake-store counts at both 2,500 and 10,000 entries with one version per key, one checkpoint segment and six records after issuance. PROPOSE and COMMIT refer to the same grant. ABORT references a separate proposal.

| Instance and position of retried entry | RESTRICT | PROPOSE | COMMIT | ABORT |
| --- | ---: | ---: | ---: | ---: |
| Warm, either side of the checkpoint | 5 | 9 | 13 | 13 |
| Recovered, before checkpoint | 7 | 11 | 15 | 15 |
| Recovered, after checkpoint | 5 | 9 | 13 | 13 |
| Cold, before checkpoint | 39 | 43 | 47 | 47 |
| Cold, after checkpoint | 37 | 41 | 45 | 45 |

The retry cost is independent of the distance back to the entry. A first read of an uncached version adds a pinned GET and a confirming list. Cold counts include 32 recovery requests in this fixture. Actual recovery costs vary with checkpoint segments, suffix length, pending operations and pagination. Extra versions at the target key also require verification.

### Capacity and checkpoint cadence

Cold recovery, warm `reconstruct()` and each `reconcilePendingDecisions()` using a checkpoint download all its encrypted segments. The measured withdrawal workload transferred about 3.2 MB at 10,000 entries and 105 MB at 320,000. Each segment holds up to 2 MiB before encoding and encryption. Projections below use decimal MB and UUID identifiers. A grant usually adds two ledger entries.

| Workload | Stored bytes per entry | 100,000 entries | 500,000 entries | 1,000,000 entries (over limit) | Approximate 64-segment limit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Withdrawals | 326 | 32.6 MB | 163 MB | 326 MB | 730,000 entries |
| Small-payload grants | 420–427 | 42–42.7 MB | 210–213.5 MB | 420–427 MB | 560,000 entries |

At 32 segments and above, issuance and verified manifest reads report `onCacheEvent` with kind `checkpoint-segments`, the covered sequence and the segment count in `size`. Plan capacity changes at that warning. Issuance and loading refuse images above 64 segments.

**Use one issuer and start with one checkpoint every 500 appended records.** Every full audit and issuance downloads every segment of every earlier checkpoint. At fixed cadence, both the number and average size of those images grow with ledger size, so the segment download per audit or issuance grows quadratically. After an initial 10,000 entries, issuing every 50 records transferred 8.5, 18.3, 34.7 and 68.2 MB at issuances 2, 5, 10 and 20. Checking superseded checkpoints without downloading their segments remains a production prerequisite.

Projected daily segment traffic from issuance at 60,000 entries and 2,000 new records per day follows. Independent audits add their own downloads.

| Records per checkpoint | Segment reads per day | Download per day |
| ---: | ---: | ---: |
| 50 | 189,000 | 615 GB |
| 500 | 1,900 | 6 GB |
| 2,000 | 110 | Under 1 GB |

Longer intervals increase cold recovery work. In the one-segment test, a new instance's first withdrawal took 25 requests immediately after issuance, 225 after 100 further withdrawals, and 271 after 54 withdrawals plus 23 proposal/commit pairs (100 records).

### When full reads still happen

The following measurements use local fakes at 10,000 entries. Counts depend on versions, cached bodies, pagination and the suffix.

| Path | What is read and why | Measured requests |
| --- | --- | ---: |
| Explicit audit | Both histories, referenced data and all earlier checkpoint segments | 22,035 in the audit fixture |
| Warm checkpoint issuance | Full audit before signing, including every prior image | 56 plus each prior segment GET |
| Cold start with missing or invalid locator | Replay from genesis to discover the verified baseline | 20,049 missing / 20,058 invalid |
| Unavailable locator, delayed older baseline or failed checkpoint or suffix verification | Verify from genesis when acceleration fails. Restrictions can verify Log A and Witness B directly. | Depends on failure point |
| Cold restriction with Witness B down or fence raised | Verify all of Log A before recording unwitnessed | 10,029 down / 10,021 fenced |
| Cold restriction with slow Witness B | If the one-second witness budget expires before establishing an overlap, verify all of Log A | Same path as outage, timed only on small ledgers |
| Witness PUT exhausts retries | Read all witness history to resolve an uncertain write | 10,034 |
| Witness PUT returns no version ID | Read all witness history before rejecting the missing receipt | 10,033 |
| Warm `witnessEntry()` | Verify the supplied entry against both histories | 20,042 |
| Legacy custom witness without `getRecord` | A recovered retry outside the overlap needs both histories to verify the missing record | 20,035 RESTRICT / 20,039 PROPOSE / 20,043 COMMIT or ABORT |

Unsigned local recovery and recovery before the first usable checkpoint can require full inventories even with cached bodies. A warm reconstruction before the first checkpoint took 28 calls at 10,000 entries. The fixed retry counts apply to healthy signed R2/B2 operation. Recovery failures and ambiguous writes can still require the full reads above.

Monitor `onCacheEvent` events of kind `read` for fallbacks. If the optional locator is unavailable, callers can recover from verified history. An unavailable checkpoint segment or witness raises `StorageUnavailableError` for grants, lookups and reconciliation without a full scan or shared fence. Authorization errors, malformed replies and unsupported conditional writes also stop those operations. Full replay raises the shared fence on verified integrity failure. A restriction can proceed unwitnessed on unavailability, but direct chain verification errors still surface.
