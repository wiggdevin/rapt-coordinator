# Log A and Witness B

## Evidence and scope

The 2026-12-30 staging probes exercised the S3 APIs. R2 accepted a fresh conditional create and returned 412 for a duplicate. Twelve concurrent creators saw one 200 and eleven 412s. Replacing with the current ETag returned 200 and a stale ETag returned 412. A separate DELETE probe returned 412 for a stale ETag (the object survived), 204 for the current ETag and 404 for a missing object. DELETE remains a staging canary. Lease correctness depends only on conditional PUT.

Both conditional PUT forms on B2 returned 501 without writing anything. Plain PUT returned 200 and an opaque version ID. The list was newest-first with zero misses on eight immediate lists. GET without a version selected the newest body and pinned GET returned the named version. Twelve concurrent writers produced twelve versions with nine distinct millisecond timestamps. Version IDs did not sort by time. The staging principal could delete every probe version.

## Ordering and retries

- R2 path-style SigV4 requests use region `auto`. A decision is an immutable conditional create at `decisions/<op_id>.json`. Matching decision and reference resume the same operation. An opposite decision or conflicting reference fails with 412. An intent-based ABORT remains authoritative if a delayed proposal lands before the ABORT entry.
- The conditional create at sequence N serializes independent writers. Before each attempt read B then A, verify the witness against the hash chain and look for the same operation and phase. Reuse an identical prior entry. After losing the create, repeat the check against the refreshed prefix before trying N+1. Concurrent randomized proposals may leave unreferenced encrypted blobs. They cannot both occupy sequences.
- Each conditional PUT carries a fresh write ID in metadata. A transport failure or unusable response ETag triggers a read-back. Accept only the same ID and bytes with a strong ETag. Absence does not resolve an uncertain write. Retry the logical operation with its original identity. Lease writes also have a nonce in the body.
- A shell lease is acquired with conditional creation or by replacing a released marker with the exact previous ETag and a higher generation. Reads hide markers. Release writes a fresh `released` marker with If-Match, including the generation and nonce. Stale holders cannot release a later incarnation. Shell takeover still requires the coordinator's settlement rules.
- The reconciliation lock contains a unique holder, generation and five-minute expiry. Only a conditional replacement can take over an expired lock. Live contention throws `ReconcileBusyError`. Release errors propagate. Sequencing CAS and the immutable mutex remain effective even when an expired process resumes. Repair verifies the ledger, sequences orphaned decisions and covers the tail in order.

## Witness and recovery

One logical key per sequence, `witness/<20 decimal digits>.json`. Canonical UTF-8 JSON contains `seq`, `epoch`, `head_hash` and `updated_at`. Use the original entry timestamp so retries generate identical bytes. No conditional header goes to B2.

1. List all versions from genesis, following both key and version markers. Reject deletion markers, malformed records, missing IDs and gaps. Read new versions by ID with a 16-read concurrency bound, check the echoed ID and re-list after fetching. Compare inventories independent of order and absorb concurrent additions with bounded retries.
2. Compare SHA-256 of the original bytes across all versions at each sequence. A different digest is a fork regardless of order or age. Validate canonical form, schema and key correspondence. The contiguous prefix determines the head. Empty history has no head.
3. A standalone commit checks history. The ledger can reuse its single-use verified prefix from the append check. After each plain PUT verify **all versions of the written key**, including the receipt ID and exact bytes. A batch extends that proof one adjacent sequence at a time. A dropped response can produce identical versions. If retries exhaust, a verified matching record resolves the outcome.
4. Reconstruction reads B before A. It rejects a witness beyond A, a gap, fork, regression of epochs, missing required object, altered digest, mismatched decision reference or unavailable dependency. A longer A is legitimate. Replay its verified restrictions immediately and leave its unwitnessed granting commits pending. Catch up missing witness records in sequence. A late writer succeeds if its exact record is already covered. A witness outage during preflight blocks append because the tail cannot be checked. After durable append only an availability error can return `witnessed: false` for a restriction or COMMIT. Primary-hook errors are separate.
5. B2 and memory stores verify the entire witness history. A legacy head-only store can authenticate only the Log A hash chain through its head. It provides no independent per-version fork detection. Use the B2 adapter for deployed recovery.

## Cost and checkpoints

R2 inventory carries ETags. Reuse bytes only for matching key and ETag. For an incremental append, re-list from the last cached sequence inclusive and check continuity before writing. Full recovery inventories all required keys. B2 always inventories versions and reuses immutable bodies by key and version ID. Stores without ETag inventories fall back to reading objects. A full listing still costs one request per page and full validation still costs linear CPU. A universal constant request count is incompatible with detecting a new conflicting version anywhere in history.

Only create a baseline from a fully witnessed state. A witnessed checkpoint COMMIT enables the encrypted state snapshot. Replay the suffix after the snapshot's covered sequence, retaining original withdrawal positions and outstanding proposals. A separate encrypted cache bundle under `checkpoints/` binds the checkpoint sequence and commit hash as associated data. It contains immutable R2 objects and verified B2 version bodies, never earlier cache bundles. On cold recovery, decrypt the newest bundle, match current inventories, validate the referenced witnessed checkpoint and recheck chain, payloads and decisions before exposing state. Missing historical objects and newly added forks remain fatal. A missing cache falls back to full reads. Oversized bundles above 16 MiB are skipped. No pruning is authorized.

## Integration and failures

Use `createStoresFromEnv` from the config barrel and pass `{ cipher }` explicitly to `new TwoPhaseLedger(logA, witnessB, { cipher })`. The cipher is mandatory. AES-256-GCM authenticates the operation ID, operation type, epoch and key label. Envelopes require a 12-byte IV and 16-byte tag. To rotate keys supply a map of labels to 32-byte buffers and the active label to `AesGcmPayloadCipher`. Retain historical keys for replay. Key buffers are copied into private fields. Plaintext is for explicit test fixtures only.

Required names are `RAPT_ENVIRONMENT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `WITNESS_B_ACCESS_KEY_ID`, `WITNESS_B_SECRET_ACCESS_KEY`, `WAL_AES_GCM_KEY_HEX` (64 hexadecimal digits), `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL`, `WITNESS_B_ENDPOINT` (HTTPS origin), `WITNESS_B_BUCKET` and `WITNESS_B_REGION`. Both bucket names must include the declared environment (`staging` or `production`) as a distinct component separated by dots, underscores or hyphens. The optional literal `RAPT_STORE_PREFIX` defaults to empty. Use a trailing slash for a directory boundary. Whitespace, leading slashes, repeated separators and relative path segments are rejected. Never log credentials or configuration.

| Condition | Caller outcome |
| --- | --- |
| Missing or invalid configuration | Initialization fails with a variable name only |
| R2 GET 404 with NoSuchKey | Null. Any other 404 fails closed |
| 412 or ObjectLockedByBucketPolicy conflict | PreconditionFailedError. Exempt mutable lease keys from retention rules |
| 401 or 403 | StorageAuthError |
| Conditional operation rejected with 501 | UnsupportedConditionalError |
| Invalid ETag or oversized response | InvalidEtagError or StorageResponseError |
| Network, 408, 429 or 5xx | StorageUnavailableError after bounded attempts |
| Primary restriction hook failed | PrimaryHookError. A finalization failure can follow a successful witness |
| Payload authentication failed | PayloadDecryptionError |
| Invalid history or required data missing | RecoveryFailClosedError, no reconstructed state |

GET and plain B2 PUT have three attempts with jitter and Retry-After capped at five seconds. Conditional PUT gets one additional attempt with identical bytes, condition and write ID only after an ambiguous outcome and missing read-back. DELETE is never retried. Requests default to a 15-second deadline and responses to a 16 MiB limit. Pagination defaults to 1,000 keys and a 10,000-page cap. Repeated or incomplete cursors fail closed.

## Limits and staging

There is no atomic snapshot across the two providers. Later writes can invalidate it. The next full scan detects newly visible forks. Deletion authority can permanently hide a fork. Erasing a suffix can make it resemble a pending tail. Coordinated rollback of both stores may be undetectable. Stop repair on suspected erasure and compare with an independently retained checkpoint. Use an append-only runtime key with read/list access and no deletion capability, disable lifecycle expiry and evaluate Object Lock under separate control.

Live tests require `RAPT_LIVE_STAGING=1`, the staging declaration and every required variable. They force two-key pages, use unique run prefixes, keep a conditional DELETE canary, and clean up every R2 object and B2 version in finally blocks. Keep staging cleanup authority separate from runtime credentials.
