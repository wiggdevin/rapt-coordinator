# Witness B and Log A

## What staging established

The staging probes on 2026-12-30 used the S3 APIs. These observations apply to the tested configuration.

- R2 accepted a fresh `If-None-Match: *` PUT and returned 412 on a duplicate. Twelve concurrent creates produced one 200 and eleven 412s. Replacement with the current ETag returned 200 and the stale ETag returned 412. The probes did **not** establish conditional DELETE behavior. The staging test checks stale and current DELETE separately. Verify this before relying on lease release in production.
- B2 returned 501 and wrote nothing for both conditional PUT forms. Plain PUT returned 200 and an opaque version ID. ListObjectVersions returned newest first and missed none of eight immediate reads. GET selected the newest version unless pinned by version ID.
- Twelve concurrent plain writes produced twelve retained versions with nine distinct millisecond timestamps. IDs did not sort by time. The staging principal could delete all 22 probe versions.

## Protocol

Log A owns mutual exclusion. Use conditional creation for `decisions/<op_id>.json` and new leases. Replace or release `locks/shell-mutation.json` with its exact quoted ETag. Writers must give each lease incarnation distinct content because a repeated body may reproduce an ETag. R2 requests use path-style SigV4 with region `auto`.

B2 detects divergence independently. No B2 request carries a conditional header. Each sequence has one logical key, `witness/<20 decimal digits>.json`, under the configured prefix. Its canonical UTF-8 JSON contains `seq`, `epoch`, `head_hash` and `updated_at`. The last field is the immutable Log A entry timestamp. A later retry and an independent writer of that entry produce the same bytes.

1. Scan every page of ListObjectVersions under `witness/`. Follow both key and version markers. Reject delete markers, malformed records, missing IDs, invalid pagination and unexpected keys.
2. GET every version by ID and check the response ID. Re-list after reading the bodies to catch changes behind the cursor. A changed inventory fails closed. Compare SHA-256 of the original bytes for each sequence before parsing. Different digests indicate a fork, even if a later duplicate covers it. Validate the schema, canonical encoding and key-to-body sequence.
3. Derive the head from the verified contiguous sequence starting at 1. Empty history has a null head. The current baseline is genesis at 0. Checkpoints accelerate state replay only. They do not authorize pruning. There is no head cache.
4. A commit first verifies history. At the current sequence an identical retry returns the existing record and different content fails. A lower sequence is a regression. Only the next sequence can append. After a plain PUT, repeat verification and require the exact returned version ID and body. On a lost response, scan for forks and report the uncertain outcome. Retry the same entry, never invent a new timestamp.
5. Reconstruction compares every witness record with the validated Log A chain. It rejects either side being shorter, checks decisions and verifies proposal blobs before exposing state. During an outage a restriction can stay pending and block playback. Public reconstruction cannot report a final withdrawal or grant from an unwitnessed tail. Under the reconciliation lock, the internal repair path validates the chain, decisions and payloads, sequences orphaned decisions and witnesses the contiguous tail in order, including RESTRICT and PROPOSE. It cannot bridge an interior B2 gap.

## Integration

Use `createStoresFromEnv` from `src/config/index.ts` and pass its cipher explicitly to the ledger. The default ledger cipher is for tests.

```ts
const { logA, witnessB, cipher } = createStoresFromEnv();
const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
```

The reader requires `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `WITNESS_B_ACCESS_KEY_ID`, `WITNESS_B_SECRET_ACCESS_KEY`, `WAL_AES_GCM_KEY_HEX` (64 hex digits), `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL`, `WITNESS_B_ENDPOINT` (HTTPS origin), `WITNESS_B_BUCKET` and `WITNESS_B_REGION`. The optional `RAPT_STORE_PREFIX` defaults to empty and is prepended literally. Include a trailing slash for a directory boundary. Never log the environment or the returned configuration.

`WitnessStore.getHistory()` now returns verified records in ascending sequence order. In-memory and B2 implementations share the same validation. `ConditionalObjectStore` is unchanged. The storage barrel exports the adapters, error types and injected transport options.

## Caller outcomes

| Condition | Outcome |
| --- | --- |
| Missing configuration | Initialization throws with the variable name only |
| R2 GET missing object | `null` at the adapter boundary. A required missing ledger object fails recovery |
| 412 or witness regression | `PreconditionFailedError`. Re-read ownership before acting |
| 401 or 403 | `StorageAuthError`, without retry |
| 501 on a conditional operation | `UnsupportedConditionalError`. Never fall back to an unconditional operation |
| Network failure, timeout, 429 or 5xx | `StorageUnavailableError`. GET and list have at most three attempts with jitter. Writes have one transport attempt |
| Gap, fork, delete marker, inaccessible pinned version, missing payload, invalid chain or incomplete inventory | `RecoveryFailClosedError`. No reconstructed state |
| Witness confirmation fails during a restriction or COMMIT | `witnessed: false`. Keep the primary gate closed. PROPOSE and ABORT propagate errors |

Storage authentication, unsupported operation and availability errors subclass `RecoveryFailClosedError`. Error messages omit provider response bodies, request URLs and credentials.

## Limits and follow-ups for the Lead

A complete listing is an observation. Concurrent writers can race after the final scan, and pagination has no atomic snapshot across providers. A later conflict poisons subsequent verification. R2 must serialize legitimate decisions. Neither version IDs nor timestamps can elect a winner. Scanning and fetching the entire retained history is linear per verification and can be costly on long ledgers.

**Deletion authority defeats independent evidence.** Removing a conflicting version can hide a fork. A deleted suffix looks like a pending append to the repair path. Erasing corresponding suffixes in both stores can look like an older valid ledger. No algorithm over these two remaining histories can detect that rollback. If erasure is suspected, stop writers and reconciliation and compare against an independently retained checkpoint before recovery. Give the runtime an append-only B2 key with list/read capabilities and no deletion capability, disable lifecycle expiry, and evaluate Object Lock retention with a separately controlled policy. Keep the delete-capable drill principal separate.

The opt-in tests require `RAPT_LIVE_STAGING=1` and all required variables in the protected staging environment. They use unique run prefixes, clean up in finally blocks and check that no R2 objects or B2 versions remain. They never run by default.
