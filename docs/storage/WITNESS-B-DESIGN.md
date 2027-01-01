# Log A and Witness B

## Evidence and scope

The 2026-12-30 staging probes exercised the S3 APIs. R2 accepted a fresh conditional create and returned 412 for a duplicate. Twelve concurrent creators saw one 200 and eleven 412s. Replacing with the current ETag returned 200 and a stale ETag returned 412. A separate DELETE probe returned 412 for a stale ETag (the object survived), 204 for the current ETag and 404 for a missing object. DELETE remains a staging canary. Lease correctness depends only on conditional PUT.

Both conditional PUT forms on B2 returned 501 without writing anything. Plain PUT returned 200 and an opaque version ID. The list was newest-first with zero misses on eight immediate lists. GET without a version selected the newest body and pinned GET returned the named version. Twelve concurrent writers produced twelve versions with nine distinct millisecond timestamps. Version IDs did not sort by time. The staging principal could delete every probe version.

## Ordering and retries

- R2 path-style SigV4 requests use region `auto`. A decision is an immutable conditional create at `decisions/<op_id>.json`. Retries must match the decision and proposal or intent reference. A pending COMMIT also requires the same epoch. A valid pending ABORT resumes at its signed epoch. Within an epoch, reconciliation orders decisions by ascending proposal sequence, followed by intent-only decisions in operation ID order using plain string comparison. An opposite decision or conflicting reference fails with 412. An intent-based ABORT remains authoritative if a delayed proposal lands before the ABORT entry. A sequenced ABORT prevents later proposals. COMMIT requires a fresh inventory starting at or before the referenced PROPOSE, matching operation ID and witnessed entry hash. A new decision cannot use a stale epoch. Repair checks every referenced PROPOSE before appending any orphan and rechecks the raw mutex digest before sequencing it.
- The conditional create at sequence N serializes independent writers. Before each attempt read B then A, verify the witness against the hash chain and look for the same operation and phase. Reuse an identical prior entry. After losing the create, repeat the check against the refreshed prefix before trying N+1. Concurrent randomized proposals may leave unreferenced encrypted blobs. They cannot both occupy sequences.
- Each conditional PUT carries a fresh write ID in metadata. Retry an initial ConditionalRequestConflict once with the same ID and condition. A transport failure or unusable response ETag triggers a read-back even if the retry is rejected. Accept only the same ID and bytes with a strong ETag. Absence does not resolve an uncertain write. Retry the logical operation with its original identity. Lease writes also have a nonce in the body. A losing create with another writer's receipt is a conflict. An ambiguous release followed by a higher generation held or already released by another writer returns `{ status: "superseded", generation }`. A definitive stale condition still throws.
- A shell lease is acquired with conditional creation or by replacing a released marker with the exact previous ETag and a higher generation. Reads hide markers. Release writes a fresh `released` marker with If-Match, including the generation and nonce. Stale holders cannot release a later incarnation. Shell takeover still requires the coordinator's settlement rules.
- The reconciliation lock contains a unique holder, generation and five-minute expiry. Only a conditional replacement can take over an expired lock. Live contention throws `ReconcileBusyError`. The generation must be a positive safe integer. Malformed locks fail closed. Release errors propagate or become the original error's cause if the guarded work already failed. There is no storage fencing token on writes after the local clock check. Clock skew or a paused holder can allow overlapping reconcilers. A takeover that dies with the lock can delay the next emergency rollback by up to five minutes. Sequencing CAS and the immutable mutex remain effective even when an expired process resumes. Repair verifies the ledger, sequences orphaned decisions and covers the tail in order.

A sequenced COMMIT makes forward activation irrevocable. Even if an edition is withdrawn during publication, activate the committed pointer and consume its approval without clearing the primary restriction. Verify both before releasing the lease. Report the withdrawal instead of live success. On recovery check both the decision and reconstructed pending operations, then reconcile any late COMMIT. Require the exact sequenced COMMIT at or below the witnessed height and its consumed approval. Require the matching pointer and bundle digest unless the edition is withdrawn. A withdrawal can suppress a pointer during replay while the primary still owes activation. Always verify primary activation and approval consumption before rollback. If only the primary is behind, retain the lease and return `blocked_pending_primary_activation`. A configured primary adapter takes precedence over a caller assertion.

## Witness and recovery

One logical key per sequence, `witness/<20 decimal digits>.json`. Canonical UTF-8 JSON contains `seq`, `epoch`, `head_hash` and `updated_at`. Use the original entry timestamp so retries generate identical bytes. No conditional header goes to B2.

1. List all versions starting at genesis for full audits or at a verified overlap for range reads. Follow both key and version markers. Reject deletion markers, malformed records, missing IDs and gaps. Read new versions by ID with a 16-read concurrency bound, check the echoed ID and re-list after fetching. Compare inventories independent of order and absorb concurrent additions with bounded retries.
2. Compare SHA-256 of the original bytes across all versions at each sequence. A different digest is a fork regardless of order or age. Validate canonical form, schema and key correspondence. The contiguous prefix determines the head. Empty history has no head.
3. A standalone commit checks history. The ledger can reuse its single-use verified prefix from the append check. After each plain PUT verify **all versions of the written key**, including the receipt ID and exact bytes. A batch extends that proof one adjacent sequence at a time. A dropped response can produce identical versions. If retries exhaust, a verified matching record resolves the outcome.
4. Reconstruction reads B before A. It rejects a witness beyond A, a gap, fork, regression of epochs, missing required object, altered digest, mismatched decision reference or unavailable dependency. A longer A is legitimate. Replay its verified restrictions immediately and leave its unwitnessed granting commits pending. Catch up missing witness records in sequence. A late writer succeeds if its exact record is already covered. During a full B outage, only a strict `StorageUnavailableError` on the B preflight lets a restriction proceed. Mark the primary pending first, check the Log A chain from a previously verified overlap or from genesis when cold, then append RESTRICT and return `witnessed: false`. A cold writer may lack an earlier height. If A was also truncated, B detects the mismatch on recovery. Authorization, fork and known truncation errors never permit this fallback. Grants write nothing on a failed preflight, including no payload or mutex. A write-only B outage after a healthy preflight can leave a PROPOSE (throws), COMMIT or restriction (returns unwitnessed) pending. Retry a restriction through `recordRestriction` to complete primary finalization. Witness catch-up alone cannot finalize the primary.
5. Full reads on B2 and memory verify the entire witness history. A legacy head-only store can authenticate only the Log A hash chain through its head. It provides no independent per-version fork detection. Use the B2 adapter for deployed recovery.

### Restriction deadlines

All B reads in a restriction preflight share 1,000 ms of witness time. The clock pauses between witness reads, including while loading checkpoint data from R2. Set `restrictionPreflightMs` to a positive integer up to 1,000 to shorten it. This includes pagination, retries and any sequence races. At expiry cancel outstanding requests, verify Log A against the last known anchor and return an unwitnessed restriction. After a B outage or timeout no subsequent sequence attempt in that call asks B again. A redirect or 501 is a protocol failure and never authorizes degraded operation. Corruption found in an earlier audit still requires a successful full audit.

For a silent B, the first Log A request starts after at most one second of witness waiting, subject to event loop scheduling. This is a bound on the witness delay. The primary hook, CPU and R2 availability have independent costs. With the default transport, budget up to 55 seconds per R2 read including retries. Before the first append PUT add up to 55 seconds times the number of list pages plus 55 seconds per group of 16 uncached entries, in addition to local processing. Contention can require additional R2 inventories and PUTs. There is no unconditional deadline on a durable write. After a healthy preflight, post-append witnessing has its ordinary retries.

## Cost and checkpoints

R2 lists object ETags. Reuse bytes only when the key and ETag match. B2 reuses immutable bodies by key and version ID. Warm grants list from the verified height inclusive using R2 `start-after` and B2 `key-marker` on the preceding key. Recheck the overlap, every returned version, contiguous numbering, hashes and epochs. Drop B2 results at or before the original marker on every page, preserving all versions of the overlap key. Never skip a cached unwitnessed entry. Signed ledgers authenticate historical lookup results against separate proposal, decision and restriction indexes of sequence numbers and entry hashes. An ID used for a restriction can also identify an intent ABORT. For a repeat outside the verified overlap, `cover()` uses `getRecord(seq)` to list all versions of the single witness key. B2 pins uncached GETs by version ID and confirms the listing after fetching. The same canonical parsing and fork checks apply as for a full range. Missing records and delete markers fail closed. Compare sequence, epoch, head hash and timestamp to the authenticated Log A entry. A single record cannot act as a range proof for an append. Custom stores without point reads retain the full verification path. Unexpected point-read errors become `WitnessReadError`. Typed storage and integrity errors retain their original classification.

### Signed ledgers

Pass `checkpoints: { ledgerId, publicKey, privateKey? }` alongside `cipher` to the ledger constructor. Use a stable unique ledger ID and Node Ed25519 KeyObjects provisioned independently of both stores. Pin the verification key on every reader and writer. Only the checkpoint issuer and authorized decision writers need the private key. A fresh namespace, compatible range adapters and the same configuration on every writer are required. Never mix unsigned and signed checkpoints. No signing key is derived from the encryption key. Provisioning, rotation, migration and scheduling are deployment responsibilities.

**Decision objects carry proof of origin.** The ledger uses the checkpoint signing pair with a separate decision label. A public-key-only instance can verify, reconcile and record restrictions. Signing a new COMMIT or ABORT requires the private key. Invalid proofs produce a `decision-proof` event through `onCacheEvent` and count as absent. A decision takes effect only when sequenced at its signed epoch with a matching proof. An epoch change voids earlier unsequenced decisions. Use a new operation ID to propose the grant again.

Start a fresh local namespace for this format. Direct construction without `checkpoints` still uses a process-local signing pair. Reserve that mode for disposable test ledgers. Older unsigned objects and proofs from a previous process cannot authorize repair. If a sequenced entry depends on one, replay fails closed. Use explicit checkpoint keys for persistent development ledgers.

The Ed25519 signature covers the canonical JSON array containing `rapt-decision-v1`, the ledger ID and the decision fields. Those fields include the complete mutex record, the decision epoch and the referenced proposal entry hash. Intent-only ABORT has no proposal hash. The immutable object's digest binds the complete signed envelope to its sequenced entry. Verification checks the object key, canonical encoding, signature and reference. A conflict never replaces the existing object. Investigate a rejected proof before retrying that operation ID.

For direct `writeAtomicDecision` calls, pass the intended epoch. A COMMIT defaults to the proposal epoch. A new ABORT for an undecided operation uses at least the current epoch (1 on an empty ledger). A new COMMIT requires a witnessed proposal. Recovery ignores unsequenced decisions from an earlier ledger epoch and sequences valid pending decisions at their signed epochs, regardless of the caller’s epoch. A valid sequenced decision keeps its recorded epoch. A signed intent-only ABORT can precede a proposal. A decision referencing an absent or different proposal cannot authorize repair.

`getDecision` returns null for a void decision. `getDecisionOutcome` distinguishes `superseded` with the current epoch from `absent`, `invalid`, `pending` and `sequenced`. Each pass reports an invalid or void proof once per object. Retrying a completed decision returns its original entry. Checkpoint issuance retires overtaken work and refuses a caller epoch ahead of the ledger.

Rollback callers can use `tryAbortGrant` with the same arguments as `abortGrant`. Success returns `sealed: true` with the entry and witness head. An unsealed result gives the observed epoch and the reason `occupied_without_valid_proof`, `superseded` or `no_signing_key`. For `occupied_without_valid_proof` and `no_signing_key`, `epoch` is a lower bound from preflight. Another writer may have advanced the ledger since that read. A conflicting valid COMMIT still blocks the abort.

1. `writeBaselineCheckpoint` replays the whole log, refuses while the ledger is fenced, reconciles outstanding decisions if needed, then requires a completely witnessed prefix without orphaned decisions. Retrying the same issuance uses the stored signed manifest. A new issuance aborts other undecided checkpoint proposals before taking its snapshot. Run one issuer per namespace. The encrypted image captures the replay state, operation indexes, unresolved proposals and withdrawal sequence numbers. This image format supersedes the earlier development snapshot that only stored IDs. Use a fresh signed namespace. Retaining the original sequence of a withdrawal prevents a delayed grant from undoing it.
2. Split UTF-8 snapshot bytes into 2 MiB slices. Encrypt each independently under the operation, epoch and segment index. Enforce a 4 MiB ceiling on each stored envelope and create it conditionally under `checkpoint-segments/<sha256-of-envelope>`. The Ed25519 signature over canonical JSON binds format, ledger ID, operation, epoch, covered height, head hash and ordered chunk digests. The encrypted manifest goes through the ordinary witnessed PROPOSE and COMMIT. These segments are committed payload data. A missing segment fails every full read. An altered one fails an explicit `audit()`, and everything that uses its checkpoint. An interrupted upload may leave unreferenced segments. Do not prune them automatically.
3. Update `checkpoint-index/latest.json` with a conditional PUT after witnessing COMMIT. This small discovery hint has no authority. Recovery checks the proposal digest, manifest signature, every chunk, the overlap with both stores, the proposal and COMMIT association, decision digest and B coverage. A stale valid hint replays a longer suffix. Missing or invalid hints fall back to full verification. Hint read or write failures can increase cost. An unavailable authority, bad signature, invalid chain or missing committed payload denies recovery. Pass `onCacheEvent` to observe failures. A failing alert cannot affect durability.
4. Register `pending/<op_id>.json` **before** conditionally creating the immutable `decisions/<op_id>.json` mutex. Delete only the pending marker after the sequence is witnessed. Reconciliation lists pending markers and probes unresolved proposals and suffix decisions by ID. This includes proposals carried across a checkpoint and intent-only aborts. An interrupted registration can leave a harmless candidate. Markers awaiting cleanup increase request cost. Protect pending markers against unauthorized removal, particularly for aborts with no proposal. Scope mutable permissions to the index, pending markers, audit fence and locks. Protect all durable payloads, records, mutexes and versions against deletion.
5. `audit()` verifies from genesis, including archived history and the contents of every checkpoint. When a signed checkpoint window fails an integrity check, the ledger reports a `window-integrity` event with the checkpoint proposal sequence and replays the full chain from genesis. A clean replay returns the verified state, while a confirmed integrity failure raises `audit/fence.json` until a successful explicit audit clears it. Transport, authentication, timeout and unexpected read failures propagate without setting it. A new nonce and conditional PUT distinguish concurrent failures. A clean `audit()` may conditionally delete only the marker observed at its start. Nothing else does: starting up and issuing a checkpoint refuse a fenced ledger. Protect the marker against unauthorized changes. All signed instances consult it before fast recovery, grant writes, decision creation and witness writes. While fenced, Class 1 still validates Log A and appends without advancing B. The fence cannot make a check and a subsequent write atomic across objects or providers. A failed marker write leaves a local refusal in place. Conflicts retry immediately and the next check retries interrupted publication. Treat failed publication as an incident because siblings may still lack the marker. Warm reads reject regression behind the remembered witness head. Before the first signed checkpoint, idle reconciliation may reuse a fully audited in-memory prefix. If that window fails an integrity check, the `window-integrity` event carries the sequence of the last audited entry. For a restriction, an integrity error while a new instance first opens the checkpoint window triggers a direct chain read. A warm instance returns the integrity error. A retry can succeed once the read is healthy. A cold instance with no usable checkpoint must read from genesis.

A suffix read cannot detect a conflicting version, deletion or gap added strictly below the verified boundary. No constant request budget can detect arbitrary historical edits using the probed listing APIs. Require append-only retention, independent full audits and incident handling for any audit failure. A signed manifest attests to the prefix when audited. It cannot prove that retained history is still intact. Use a full audit whenever that assurance is required. Never authorize pruning based on a signed checkpoint.

### Cost evidence and compatibility

The fake S3 budget test uses 1,000-key pages at 2,500, 10,000 and 50,000 records with one historical intent ABORT for every four withdrawals. It measures a warm proposal plus commit, idle reconciliation before and after a checkpoint, and cold recovery with one subsequent restriction. The assertions use exact counts. S is the number of encrypted segments in the signed manifest. The 2,500 and 10,000 fixtures each have one segment. The 50,000 fixture has three.

| Fake S3 requests | 2,500 | 10,000 | 50,000 | Expected |
| --- | ---: | ---: | ---: | ---: |
| Warm or resumed proposal plus commit | 29 | 29 | 29 | 29 |
| Idle reconciliation before checkpoint | 10 | 10 | 10 | 10 |
| Cold recovery after one withdrawal | 19 | 19 | 21 | 18 + S |
| Idle reconciliation after checkpoint | 13 | 13 | 15 | 12 + S |
| Recovered instance proposes, reconstructs and commits | 43 | 43 | 45 | 42 + S |
| New instance proposes | 43 | 43 | 45 | 42 + S |
| Another instance reconstructs | 35 | 35 | 37 | 34 + S |
| Commit after reconstruction | 16 | 16 | 16 | 16 |
| Three takeover lookups | 10 | 10 | 10 | 10 |
| Recovered instance aborts | 16 | 16 | 16 | 16 |
| First withdrawal with healthy B | 50 | 50 | 52 | 49 + S |
| Withdrawal during a paused audit | 9 | 9 | 9 | 9 |
| Warm withdrawal during a B outage | 6 | 6 | 6 | 6 |

A new proposal checks its decision name with one GET because an intent-only ABORT can precede every Log A entry for the operation. Two extra segments account for the extra cold reads at 50,000. A cold recovery, warm `reconstruct()` or `reconcilePendingDecisions()` using a checkpoint downloads all its encrypted segments. With UUID identifiers and four withdrawals per intent ABORT, that is about 3.2 MB at 10,000 entries and 105 MB at 320,000. With only distinct `WITHDRAW_COPY` entries, 10,000 entries take 3.5 MB. Cost also depends on the suffix, pending markers, open proposals and pagination. Large snapshots require memory proportional to decoded state.

In the separate storage budget fixture, a restriction on a new instance while an audit waits for the Log A listing takes 32 requests plus one GET per checkpoint segment. The audit has yet to compare the witness versions with Log A. The restriction fetches six pinned versions in parallel, then confirms the inventory with one listing. These two round trips share the 1,000 ms witness deadline.

### Repeated operations

The identical-retry test uses 2,500 and 10,000 records at checkpoint creation. It repeats entries near genesis and in the six-record suffix, always following a later append. The fake stores report the same request counts at both sizes. In operation order RESTRICT / PROPOSE / COMMIT / ABORT, a warm writer uses 5 / 7 / 8 / 8 calls on either side. A recovered instance uses the same counts for the suffix and 7 / 9 / 10 / 10 before the checkpoint. Those two additional requests fetch and confirm the uncached witness version. A new instance adds 31 requests for a restriction and 32 for a grant during initial recovery in this one-segment fixture. The point read scales with versions of the target key, independently of its distance from the head.

The verified window advances on recovery, a full audit, witnessed writes and proposal or decision lookups. Lookups advance only through the witnessed height. If another writer appends, the first lookup checks the new suffix, including uncached bodies. A second lookup of an unknown ID then takes three calls with no further writes. An older committed grant takes five calls plus one for its payload. Retrying a restriction at the overlap itself takes three calls and no separate witness point read.

### Capacity and cadence

Each segment holds up to 2 MiB before encoding and encryption. We measured encrypted segment bodies with `Checkpoints.prepare` at 10,000, 100,000 and 500,000 entries, using distinct UUID identifiers and one PROPOSE/COMMIT pair per grant. The withdrawal-only range covers the two larger samples. Sizes use decimal MB. The 64-segment estimates use the unencoded size at 500,000 entries. Longer fields and extra state reduce capacity.

| Workload | Stored bytes per entry | Approximate capacity at 64 segments |
| --- | ---: | ---: |
| 4 withdrawals : 1 intent ABORT, UUID identifiers | 325–327 | 728,000 entries |
| `WITHDRAW_COPY` only, UUID operation and copy IDs | 355–358 | 665,000 entries |
| `EDITION_POINTER_SET` with approval ID | 463–466 | 511,000 entries |
| `CREDENTIAL_MAPPED` with copy ID | 383–386 | 617,000 entries |
| `BATCH_MINTED` with edition ID and count | 340–344 | 694,000 entries |
| `BATCH_MINTED` also carrying key ID and manifest hash | 424–427 | 558,000 entries |

The publication pointer uses a 64-character bundle hash, shell version `1.0.0`, revision and epoch 1, and a unique edition and approval per grant. Credential mappings store a 64-character `credential_hash` and `copy_id`. Both batch examples store `batch_id`, `edition_id` and `count` of 500. The larger batch adds `kid` of `k1` and a 64-character `manifest_hash`. Its measured 424–427 bytes per entry replace the earlier generic grant estimate of 420–427.

Both issuance and loading warn at 32 segments and refuse more than 64. Use one issuer per namespace and **issue every 500 records**.

A full read checks the manifest of every checkpoint: who signed it, what it covers, and its head hash against Log A. It downloads the segments of the **newest witnessed one**, because the state comes from that image alone, and of a commit that Witness B has not seen yet, because reconciliation witnesses it next. One listing (a request per 1,000 segments) shows that no segment of the others is missing, and withdrawals skip it. Witness B is read before Log A, so a checkpoint issued in between seems to cover records that B lacks. The read then starts again, and only the same checkpoint a second time counts as damage. Only an explicit `audit()` downloads those as well. Until then, changed bytes in a superseded, aborted or undecided checkpoint stay unnoticed, unless recovery starts from it or its issuance is resumed. So run `audit()` regularly, and only `audit()` ends a fence. Issuance makes one full read before signing, another after reconciling orphaned decisions or an unwitnessed suffix, and another if it aborts abandoned checkpoint proposals. The bytes downloaded per issuance grow with the size of the newest checkpoint and no longer with their number. Those of an `audit()` grow with both.

The local fake started with 8,000 withdrawals and 2,000 intent ABORTs, all with UUID identifiers. Between issuances, the writer added 40 withdrawals and 10 intent ABORTs. Each column measures a single issuance with a warm cache and one full read. The measurements cover body bytes only.

| Decimal MB per issuance | 2nd | 5th | 10th | 20th |
| --- | ---: | ---: | ---: | ---: |
| GET responses including listings | 6.6 | 6.7 | 6.9 | 7.2 |
| GET responses including listings plus PUT uploads | 9.8 | 10.0 | 10.2 | 10.7 |

The following daily projections count only segment downloads for issuance at 60,000 entries with 2,000 new records per day at 427 bytes per entry (the larger batch grant), which is seven segments or 26 MB. An `audit()` downloads the segments of every checkpoint on top.

| Interval in records | Segment reads per day | Download per day |
| ---: | ---: | ---: |
| 50 | 280 | 1 GB |
| 500 | 28 | 0.1 GB |
| 2,000 | 7 | 0.03 GB |

Longer intervals increase suffix reads. An initial cold withdrawal took 24 requests immediately after one checkpoint, 224 after 100 withdrawals and 270 after 54 withdrawals plus 23 PROPOSE/COMMIT pairs. These are measured fake-store calls. Provider latency and billing remain unverified.

### Full reads

| Path at 10,000 entries | Measured requests and scope |
| --- | --- |
| Explicit audit or warm issuance | Audit 22,035. Warm issuance 57 to 58 with one segment in the newest earlier checkpoint. Both inventory from genesis. |
| Cold start, or any `reconstruct()` or reconciliation, with a missing or invalid locator | Cold 20,049 missing / 20,058 invalid. Recovered 20,038 for reconstruction. An unavailable locator also permits full replay. |
| New-instance restriction with an unreadable checkpoint segment | 10,022 with one withdrawal after issuance. The restriction reads all of Log A after segment GET retries fail. |
| Delayed older baseline, failed checkpoint or suffix verification | Full verification, with cost depending on where recovery failed. Restrictions can use a direct chain read. A segment outage stops non-restricting operations immediately. |
| Cold restriction with B down or fence raised | 10,029 or 10,021 to verify all of Log A and record unwitnessed. A silent range read exhausted the shared second and forced a full Log A read in 2,512 calls at 2,500 entries and 10,020 at 10,000 entries. |
| Witness PUT out of retries or missing a version ID | 10,034 or 10,033 for full witness history to resolve an ambiguous write or reject a missing receipt. |
| Warm `witnessEntry()` | 20,042 to check the supplied entry against both histories. |
| Historical retry using a legacy witness without `getRecord` | Both histories. The recovered retry fixture measured 20,035 / 20,037 / 20,038 / 20,038 for RESTRICT / PROPOSE / COMMIT / ABORT. |
| Before the first usable checkpoint | A warm reconstruction inventories all pages, 28 requests with cached bodies. |

A signed image authenticates its covered prefix. Its signature predates the checkpoint COMMIT and cannot establish that Witness B covered that COMMIT or still agrees at the overlap. Without a previously verified boundary, a cold restriction must check the complete Log A chain when B is silent. This exceeds the 34-request target. A recovered writer can use its verified boundary and check the suffix. Both paths leave the restriction unwitnessed during the outage.

Each unresolved proposal carried in a checkpoint normally adds a payload GET and a decision probe to cold reconstruction. The probe covers a lost pending marker. Restriction preflight skips pending discovery and still checks sequenced decisions.

Publication calls `reconstruct()` before and after COMMIT. With a missing or malformed locator, the next reconstruction on a recovered instance took 20,038 calls at 10,000 withdrawals and 5,014 at 2,500. The following reconstruction used cached bodies and took 28 and 12 respectively. When idle reconciliation ran first instead, it took 20,041 and 5,017 calls. With a missing locator, reconciliation can reuse a fully audited in-memory prefix.

A checkpoint covering zero entries has no overlap record and does not speed up recovery. Directly constructed test ledgers without `checkpoints` use full recovery and the optional encrypted cache bundle under `checkpoints/`. The bundle binds the checkpoint sequence and commit hash as associated data. It contains immutable R2 objects and verified B2 version bodies. Full inventories and digest checks still apply. Bundles above 16 MiB are skipped. Missing or invalid bundles fall back to authoritative reads. Concurrent operations on the same instance wait for cold cache verification. Invalid primed bytes discard both caches and trigger one retry. Authentication and availability failures during authoritative reads propagate immediately. `onCacheEvent({ kind, size, sequence })` reports read, write or oversize events. Zero means unknown for size or sequence.

## Integration and failures

Use `createStoresFromEnv` from the config barrel and pass `{ cipher, checkpoints }` to `new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints })`. The cipher is mandatory. See the README for signed recovery settings. The R2/B2 configuration loader requires `WAL_CHECKPOINT_LEDGER_ID` and `WAL_CHECKPOINT_PUBLIC_KEY_PEM` in every environment, including local development. AES-256-GCM authenticates the JSON array `[environment, kid, op_id, op_type, epoch]`. The sequence binds the payload digest through the entry hash. Staging has no real ledger yet, so no migration of earlier ciphertext is planned. Earlier envelopes are incompatible. Envelopes require a 12-byte IV and 16-byte tag. Construct `new AesGcmPayloadCipher(keyOrMap, environment, activeLabel)`. The environment is mandatory. Set optional `WAL_AES_GCM_KEY_ID` (default `default`) for the current key and supply `WAL_AES_GCM_HISTORICAL_KEYS_JSON` as a secret JSON object mapping previous labels to 64 hexadecimal digits. The active label cannot appear there and duplicate labels are invalid. Empty optional key settings count as unset. Retain historical keys for replay. Key buffers are copied into private fields. The plaintext test cipher lives exclusively in the test tree.

Required names are `RAPT_ENVIRONMENT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `WITNESS_B_ACCESS_KEY_ID`, `WITNESS_B_SECRET_ACCESS_KEY`, `WAL_AES_GCM_KEY_HEX` (64 hexadecimal digits), `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL`, `WITNESS_B_ENDPOINT` (HTTPS origin), `WITNESS_B_BUCKET` and `WITNESS_B_REGION`. Both bucket names must include the declared environment (`local`, `staging` or `production`) as a distinct component separated by dots, underscores or hyphens. Staging rejects any part containing `prod`, `prd` or `live`. The optional literal `RAPT_STORE_PREFIX` defaults to empty. Use a trailing slash for a directory boundary. Whitespace, leading slashes, repeated separators and relative path segments are rejected. The witness endpoint cannot be an R2 origin. Never log credentials or configuration. The returned S3 targets keep their settings in private fields. Pass them directly or use `target.withLimits(maxKeys, maxPages?)` to change pagination. Object spread and structured cloning omit their properties.

| Condition | Caller outcome |
| --- | --- |
| Missing or invalid configuration | Initialization fails with a variable name only |
| R2 GET 404 with NoSuchKey | Null. Any other 404 fails closed |
| 412 or ObjectLockedByBucketPolicy conflict | PreconditionFailedError. Exempt mutable lease keys from retention rules |
| 409 ConditionalRequestConflict | ConditionalRequestConflictError with retryable set to true |
| Request above 16 MiB | StorageSizeError before sending, including encrypted proposals and baseline payloads |
| 401 or 403 | StorageAuthError |
| Conditional operation rejected with 501 | UnsupportedConditionalError |
| Witness redirect or 501, or nonempty success body for PUT or DELETE | StorageResponseError |
| Unwitnessed proposal on COMMIT | PreconditionFailedError with instructions to retry the proposal |
| Invalid ETag or oversized response | InvalidEtagError or StorageResponseError |
| Network, 408, 429 or 5xx | StorageUnavailableError after bounded attempts |
| Primary restriction hook failed | PrimaryHookError. A finalization failure can follow a successful witness |
| Payload authentication failed | PayloadDecryptionError |
| Invalid history or required data missing | RecoveryFailClosedError, no reconstructed state |

All GETs request identity encoding to retain strong ETags. GET and plain B2 PUT have three attempts with jitter and Retry-After capped at five seconds. Conditional PUT gets one additional attempt with identical bytes, condition and write ID after a retryable 409 or an ambiguous outcome with missing read-back or an unchanged If-Match ETag. A conditional PUT limited by 429 waits at least one second before retrying with its original precondition and write ID. DELETE is never retried. Requests default to a 15-second deadline and responses to a 16 MiB limit. Pagination defaults to 1,000 keys and a 10,000-page cap. Repeated or incomplete cursors fail closed.

## Limits and staging

There is no atomic snapshot across the two providers. Later writes can invalidate it. The next full scan detects newly visible forks. Deletion authority can permanently hide a fork. Erasing a suffix can make it resemble a pending tail. Coordinated rollback of both stores may be undetectable. Stop repair on suspected erasure and compare with an independently retained checkpoint. Use an append-only runtime key with read/list access and no deletion capability, disable lifecycle expiry and evaluate Object Lock under separate control.

Live tests require `RAPT_LIVE_STAGING=1`, the staging declaration and every required variable. They force two-key pages, use unique run prefixes, keep a conditional DELETE canary, and clean up every R2 object and B2 version in finally blocks. Keep staging cleanup authority separate from runtime credentials.
