# rapt-coordinator
Rapt AR Cards — Two-phase WAL, atomic mutex, Vercel staged coordinator, pg-boss queue &amp; print/delivery API adapter

## Signed ledger recovery

For a fresh signed namespace, configure every reader and writer with the same unique `WAL_CHECKPOINT_LEDGER_ID` and an Ed25519 `WAL_CHECKPOINT_PUBLIC_KEY_PEM` (SPKI). Give only the checkpoint issuer and authorized decision writers the matching `WAL_CHECKPOINT_PRIVATE_KEY_PEM` (PKCS#8) as a secret. Keep key material outside the repository and storage buckets. The R2/B2 configuration loader requires the ledger ID and public key in every environment, including local development. For local testing, use distinct bucket names containing the component `local`. Partial or malformed settings fail closed.

```ts
const { logA, witnessB, cipher, checkpoints } = createStoresFromEnv();
const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
```

**Decision objects carry proof of origin.** The ledger uses the checkpoint signing pair with a separate decision label. A public-key-only instance can verify, reconcile and record restrictions. Signing a new COMMIT or ABORT requires the private key. Invalid proofs produce a `decision-proof` event through `onCacheEvent` and count as absent. A decision takes effect only when sequenced at its signed epoch with a matching proof. An epoch change voids earlier unsequenced decisions. Use a new operation ID to propose the grant again.

Start a fresh local namespace for this format. Direct construction without `checkpoints` still uses a process-local signing pair. Reserve that mode for disposable test ledgers. Older unsigned objects and proofs from a previous process cannot authorize repair. If a sequenced entry depends on one, replay fails closed. Use explicit checkpoint keys for persistent development ledgers.

Run regular full audits. A verified integrity failure blocks grants and fast recovery across signed instances until a successful `audit()`. Starting up and issuing a checkpoint refuse a fenced ledger. Class 1 restrictions can still be recorded in Log A. See the [storage design](docs/storage/WITNESS-B-DESIGN.md) for permissions, request budgets and recovery limits.

When a shared fence write fails, the detecting instance keeps refusing grants and retries publication on the next check. A conditional write conflict triggers an immediate retry. Other instances can see the failure only once the marker is durable. Investigate failed publication immediately.

If a stored payload matches its expected digest but decryption raises `PayloadDecryptionError`, the affected instance emits a `payload-key` event through `onCacheEvent` and refuses further grants. It can still record restrictions. No shared fence is written for this local error. Check the environment, key labels and historical keys, then replace the instance with corrected configuration.

### Repeating an operation

With the signed R2/B2 adapters, an identical retry returns the original sequence and witness result. For an older operation outside the current window, the ledger verifies its indexed Log A entry and all B2 versions of **that sequence alone**. It checks the witness sequence, epoch, hash and timestamp against Log A. A missing record, delete marker, conflicting version or mismatch fails verification.

These are exact fake-store counts at both 2,500 and 10,000 entries with one version per key, one checkpoint segment and six records after issuance. PROPOSE and COMMIT refer to the same grant. ABORT references a separate proposal.

| Instance and position of retried entry | RESTRICT | PROPOSE | COMMIT | ABORT |
| --- | ---: | ---: | ---: | ---: |
| Warm, either side of the checkpoint | 5 | 7 | 8 | 8 |
| Recovered, before checkpoint | 7 | 9 | 10 | 10 |
| Recovered, after checkpoint | 5 | 7 | 8 | 8 |
| Cold, before checkpoint | 38 | 41 | 42 | 42 |
| Cold, after checkpoint | 36 | 39 | 40 | 40 |

The retry cost is independent of the distance back to the entry. A first read of an uncached version adds a pinned GET and a confirming list. In this fixture cold recovery adds 31 requests for restrictions and 32 for grants. Restrictions skip pending decision discovery. Actual recovery costs vary with checkpoint segments, suffix length, pending operations and pagination. Extra versions at the target key also require verification.

The verified window advances on recovery, a full audit, witnessed writes and proposal or decision lookups. Lookups advance only through the witnessed height. If another writer appends, the first lookup checks the new suffix, including uncached bodies. A second lookup of an unknown ID then takes three calls with no further writes. An older committed grant takes five calls plus one for its payload. Retrying a restriction at the overlap itself takes three calls and no separate witness point read.

### Capacity and checkpoint cadence

A cold recovery, warm `reconstruct()` or `reconcilePendingDecisions()` using a checkpoint downloads all its encrypted segments. With UUID identifiers and four withdrawals per intent ABORT, that is about 3.2 MB at 10,000 entries and 105 MB at 320,000. With only distinct `WITHDRAW_COPY` entries, 10,000 entries take 3.5 MB.

Each segment holds up to 2 MiB before encoding and encryption. We measured encrypted segment bodies with `Checkpoints.prepare` at 10,000, 100,000 and 500,000 entries, using distinct UUID identifiers and one PROPOSE/COMMIT pair per grant. The withdrawal-only range covers the two larger samples. Sizes use decimal MB. The 64-segment estimates use the unencoded size at 500,000 entries. Longer fields and extra state reduce capacity. The million-entry column is a projection.

| Workload | Stored bytes per entry | 100,000 entries | 500,000 entries | 1,000,000 entries (over limit) | Approximate 64-segment limit |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 withdrawals : 1 intent ABORT, UUID identifiers | 325–327 | 32.5 MB | 163.7 MB | 328 MB | 728,000 entries |
| `WITHDRAW_COPY` only, UUID operation and copy IDs | 355–358 | 35.5 MB | 179.2 MB | 358 MB | 665,000 entries |
| `EDITION_POINTER_SET` with approval ID | 463–466 | 46.5 MB | 233.1 MB | 466 MB | 511,000 entries |
| `CREDENTIAL_MAPPED` with copy ID | 383–386 | 38.5 MB | 193.1 MB | 386 MB | 617,000 entries |
| `BATCH_MINTED` with edition ID and count | 340–344 | 34.2 MB | 171.8 MB | 344 MB | 694,000 entries |
| `BATCH_MINTED` also carrying key ID and manifest hash | 424–427 | 42.6 MB | 213.6 MB | 427 MB | 558,000 entries |

The publication pointer uses a 64-character bundle hash, shell version `1.0.0`, revision and epoch 1, and a unique edition and approval per grant. Credential mappings store a 64-character `credential_hash` and `copy_id`. Both batch examples store `batch_id`, `edition_id` and `count` of 500. The larger batch adds `kid` of `k1` and a 64-character `manifest_hash`. Its measured 424–427 bytes per entry replace the earlier generic grant estimate of 420–427.

At 32 segments and above, issuance and verified manifest reads report `onCacheEvent` with kind `checkpoint-segments`, the covered sequence and the segment count in `size`. Plan capacity changes at that warning. Issuance and loading refuse images above 64 segments.

**Use one issuer and start with one checkpoint every 500 appended records.**

A full read checks the manifest of every checkpoint: who signed it, what it covers, and its head hash against Log A. It downloads the segments of the **newest witnessed one**, because the state comes from that image alone, and of a commit that Witness B has not seen yet, because reconciliation witnesses it next. One listing (a request per 1,000 segments) shows that no segment of the others is missing, and withdrawals skip it. Witness B is read before Log A, so a checkpoint issued in between seems to cover records that B lacks. The read then starts again, and both stores must now hold everything that the checkpoint covers. If they do not, a record is lost and the fence goes up. After five reads that each met a newer checkpoint, it fails without a fence. The process remembers such a checkpoint until a full read has found those records, also if a read that started from a checkpoint met it or the full read was interrupted. Until then it reads in full before every grant, every record of a grant that it witnesses and every answer about one, and its own `audit()` does not pass. Withdrawals go on and wait for none of this. One that has records of grants before it stays unwitnessed until the next reconciliation. Only an explicit `audit()` downloads those as well. Until then, changed bytes in a superseded, aborted or undecided checkpoint stay unnoticed, unless recovery starts from it or its issuance is resumed. So run `audit()` regularly, and only `audit()` ends a fence. Issuance makes one full read before signing, another after reconciling orphaned decisions or an unwitnessed suffix, and another if it aborts abandoned checkpoint proposals. The bytes downloaded per issuance grow with the size of the newest checkpoint and no longer with their number. Those of an `audit()` grow with both.

The local fake started with 8,000 withdrawals and 2,000 intent ABORTs, all with UUID identifiers. Between issuances, the writer added 40 withdrawals and 10 intent ABORTs. Each column measures a single issuance with a warm cache and one full read. The measurements cover body bytes only.

| Decimal MB per issuance | 2nd | 5th | 10th | 20th |
| --- | ---: | ---: | ---: | ---: |
| GET responses including listings | 6.6 | 6.7 | 6.9 | 7.2 |
| GET responses including listings plus PUT uploads | 9.8 | 10.0 | 10.2 | 10.7 |

The following daily projections count only segment downloads for issuance at 60,000 entries with 2,000 new records per day at 427 bytes per entry (the larger batch grant), which is seven segments or 26 MB. An `audit()` downloads the segments of every checkpoint on top.

| Records per checkpoint | Segment reads per day | Download per day |
| ---: | ---: | ---: |
| 50 | 280 | 1 GB |
| 500 | 28 | 0.1 GB |
| 2,000 | 7 | 0.03 GB |

Longer intervals increase cold recovery work. In the one-segment test, a new instance's first withdrawal took 24 requests immediately after issuance, 224 after 100 further withdrawals, and 270 after 54 withdrawals plus 23 proposal/commit pairs (100 records).

### When full reads still happen

The following measurements use local fakes at 10,000 entries. Counts depend on versions, cached bodies, pagination and the suffix.

| Path | What is read and why | Measured requests |
| --- | --- | ---: |
| Explicit audit | Both histories, referenced data and every checkpoint's segments | 22,035 in the audit fixture |
| Warm checkpoint issuance | Full read before signing, including the newest prior image | 57 to 58 with one prior segment |
| Cold start, or any `reconstruct()` or reconciliation, with a missing or invalid locator | Replay from genesis to discover the verified baseline | Cold 20,049 missing / 20,058 invalid. Recovered 20,038 for reconstruction |
| New-instance restriction with an unreadable checkpoint segment | Read all of Log A after segment GET retries fail | 10,022 with one withdrawal after issuance |
| Unavailable locator, delayed older baseline or failed checkpoint or suffix verification | Verify from genesis when acceleration fails. Restrictions can verify Log A and Witness B directly. | Depends on failure point |
| Cold restriction with Witness B down or fence raised | Verify all of Log A before recording unwitnessed | 10,029 down / 10,021 fenced |
| Cold restriction with slow Witness B | If the one-second witness budget expires before establishing an overlap, verify all of Log A | 2,512 at 2,500 entries and 10,020 at 10,000 with a silent range read |
| Witness PUT exhausts retries | Read all witness history to resolve an uncertain write | 10,034 |
| Witness PUT returns no version ID | Read all witness history before rejecting the missing receipt | 10,033 |
| Warm `witnessEntry()` | Verify the supplied entry against both histories | 20,042 |
| Legacy custom witness without `getRecord` | A recovered retry outside the overlap needs both histories to verify the missing record | 20,035 RESTRICT / 20,037 PROPOSE / 20,038 COMMIT or ABORT |

A signed image authenticates its covered prefix. Its signature predates the checkpoint COMMIT and cannot establish that Witness B covered that COMMIT or still agrees at the overlap. Without a previously verified boundary, a cold restriction must check the complete Log A chain when B is silent. This exceeds the 34-request target. A recovered writer can use its verified boundary and check the suffix. Both paths leave the restriction unwitnessed during the outage.

Publication calls `reconstruct()` before and after COMMIT. With a missing or malformed locator, the next reconstruction on a recovered instance took 20,038 calls at 10,000 withdrawals and 5,014 at 2,500. The following reconstruction used cached bodies and took 28 and 12 respectively. When idle reconciliation ran first instead, it took 20,041 and 5,017 calls. With a missing locator, reconciliation can reuse a fully audited in-memory prefix.

A checkpoint covering zero entries has no overlap record and does not speed up recovery. Recovery before the first usable checkpoint can require full inventories even with cached bodies. A warm reconstruction before the first checkpoint took 28 calls at 10,000 entries. The retry table assumes healthy signed R2/B2 operation and a current verified window. Recovery failures and ambiguous writes can still require the full reads above.

Monitor `onCacheEvent` for `read` and `window-integrity` events during fallback. A restriction can also report these events before a direct chain read on a new instance, without a full replay. If the optional locator is unavailable, callers can recover from verified history. An unavailable checkpoint segment or witness raises `StorageUnavailableError` for grants, lookups and reconciliation without a full scan or shared fence. Authorization errors, malformed replies and unsupported conditional writes also stop those operations. Full replay raises the shared fence on verified integrity failure. A restriction can proceed unwitnessed on unavailability, but direct chain verification errors still surface.
