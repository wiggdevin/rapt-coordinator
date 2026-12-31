# Storage credential rotation

For the R2 (Log A) and B2 (Witness B) keys. Not the ledger payload key.

`createStoresFromEnv` reads these (`src/config/index.ts`).

| Provider | Variables |
| --- | --- |
| R2 | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |
| Witness B | `WITNESS_B_ACCESS_KEY_ID`, `WITNESS_B_SECRET_ACCESS_KEY` |
| Also needed to run | `RAPT_ENVIRONMENT`, `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL`, `WITNESS_B_ENDPOINT`, `WITNESS_B_BUCKET`, `WITNESS_B_REGION`, `WAL_AES_GCM_KEY_HEX`, optional `RAPT_STORE_PREFIX` |
| Payload key settings, if the runtime sets them (use the same values) | `WAL_AES_GCM_KEY_ID`, `WAL_AES_GCM_HISTORICAL_KEYS_JSON` (secret) |
| Checkpoint settings, once #9 lands | `WAL_CHECKPOINT_LEDGER_ID` and `WAL_CHECKPOINT_PUBLIC_KEY_PEM`, needed in `staging` and `production` and unchanged by a storage rotation. `WAL_CHECKPOINT_PRIVATE_KEY_PEM` (secret), for the checkpoint issuer only |

Keys are read once, when the stores are built. Every process that builds them
needs a restart.

## How you notice

A scheduled rotation, a suspected leak, or:

- `StorageAuthError: S3 authorization failed` (401 or 403) from `reconstruct()`
  or a write. It does not say which provider, so treat both keys as suspect. Do
  not try them from your machine. If only Witness B writes are refused, the Log A
  entry is **already stored** when this is thrown, and `recordRestriction` has
  not finalized it on the primary. A revoked or expired key is refused on reads
  too, and then `recordRestriction` stores nothing, not even as
  `witnessed: false`. (`StorageUnavailableError: S3 unavailable` is an outage,
  not a key.)
- At start-up: `Missing NAME`, `Invalid NAME` (whitespace such as a pasted
  newline, or a badly formed value) or `Environment mismatch for NAME` (a bucket
  name does not match the environment).

## Safe to do: a leaked or refused key

No protected workflow for this exists yet, so keep ledger writes and the key
replacement frozen and escalate. Revoking a leaked key at its provider is the
one step to take by hand, by the Lead or the owner
([revoking a secret by hand](README.md#revoking-a-secret-by-hand)). See also
[who runs live operations](README.md#who-runs-live-operations).

Use these steps for a leaked key, and for a refused key that you cannot explain.
Assume someone could write or delete with a leaked key. Once #9 lands, one
refusal is different: a read-only inspection of a damaged signed ledger throws
`StorageAuthError` too. Do not revoke a key on that sign alone. Keep writers
stopped and follow [witness fork or gap](witness-fork-or-gap.md).

1. Block first. Deny affected playback, printing, media access and new grants at
   once. If you cannot tell what is affected, deny all of it. Keep every
   incoming withdrawal, deletion request, refund and dispute durably in the
   service, with its `op_id`. Never acknowledge one as durable until the write it
   needs has succeeded. This repository has no service that does any of this.
   Check what the running service can do. If it cannot, or you cannot tell, say
   so and escalate at once.
2. If the key is leaked, or you cannot rule that out, the Lead or the owner
   revokes it at the provider. Do not wait for step 1 to be confirmed. Do not
   create, roll or copy a replacement by hand. From then on no withdrawal can be
   written to the ledger, so the service must hold each one. Then
   [prove the old key is refused](README.md#revoking-a-secret-by-hand). Until a
   protected operation has, record it as not proven. A session opened with a
   deleted Witness B key may last 24 more hours, so check the witness history
   again after that, even if writers are back.
3. Stop every ledger writer and keep it stopped.
4. Keep the evidence. Do not edit or delete anything under `log/`, `decisions/`,
   `payloads/`, `witness/` (every version), `locks/` or `checkpoints/`, or (once
   #9 lands) `checkpoint-segments/`, `checkpoint-index/`, `pending/` or `audit/`.
   Keep your records of the witness head.
5. Escalate. Before any writer restarts, a protected operation, which does not
   exist yet, must show all of this:
   - The old key is refused: `logA.get` (R2) or `witnessB.getHead()` (Witness
     B), with the old key, throws `StorageAuthError`. Do not overwrite the saved
     old key until this has passed.
   - A new key, saved only in the protected environment and never in a file,
     command, log or chat, proven as in step 3 of the planned rotation below.
     No automation holds provider admin credentials, so a person has to make it.
     How is not settled yet.
   - The complete affected history checked as in
     [witness fork or gap](witness-fork-or-gap.md), against your last record of
     the witness head. A matching older head proves only the part up to that
     height. If entries may be missing, or the latest height is unknown, it must
     not append or reconcile.
   - That you made every Log A entry and `decisions/` object since that record.
     A leaked key can add objects that pass the checks. If it cannot show this,
     it writes nothing.
   - Everything under [confirm recovery](#confirm-recovery), before you reopen.

## Safe to do: a planned rotation

No protected workflow for this exists yet, so keep planned rotation frozen,
leave the current key in place and escalate. See
[who runs live operations](README.md#who-runs-live-operations).

Both providers let the old and new keys work side by side. The rotation
operation does not exist yet. This is what it must do, in order, inside the
protected environment, showing each result before the next. If any read or
check fails, it stops with a non-zero exit. It never prints a key, a bucket name
or a raw lock body.

The new key is a second key, limited to the one bucket. The current one stays as
it is. Do not [roll](https://developers.cloudflare.com/fundamentals/api/how-to/roll-token/)
the current R2 token: rolling invalidates it, and then there is no way back.

| Provider | The new key |
| --- | --- |
| R2 | An [API token](https://developers.cloudflare.com/r2/api/tokens/) with Object Read and Write. Its choices do not list write without delete. |
| Witness B | An [application key](https://www.backblaze.com/docs/cloud-storage-create-and-manage-app-keys) with `listFiles`, `readFiles` and `writeFiles`, never `deleteFiles`. A key that can delete can hide a fork for good. |

1. Close mutation admission until step 7. Keep incoming withdrawals, deletion
   requests, refunds and disputes durably, and block what they affect at once.
   Require a quiet system: no shell lease (`readLease()` returns null, never the
   raw body), no reconcile lock held, no write in flight.
2. Record the witness head, `logASeq`, `witnessedSeq` and `epoch`
   ([inspecting the ledger](README.md#inspecting-the-ledger)). Stop if
   `pendingLogACommits` or `orphanedDecisions` is not empty, or `witnessedSeq` is
   below `logASeq`.
3. Save the new values in the protected environment under new names, and leave
   the old names untouched. Then prove the new key while the old one still works
   and is still configured. Build separate stores with the new values, and
   require all of these:
   - The same account, endpoint, region, buckets and `RAPT_STORE_PREFIX` as
     before.
   - Historical reads from the newly built stores: `logA.get` of an old entry,
     and `witnessB.getHistory()`, which lists and reads every version. The head
     matches the record.
   - `reconstruct()` from a new ledger succeeds. It can reuse cached bytes, so it
     does not replace the reads above. It also passes with a read-only key, so it
     does not replace the canaries below. Once #9 lands, a ledger with signed
     checkpoints also needs a full `audit()` from a fresh reader, with the
     provisioned ledger ID and trusted public verification key.
   - Canaries under a prefix the ledger never reads. R2: `putIfAbsent`, a second
     `putIfAbsent` refused with `PreconditionFailedError`, `putIfMatch`, and a
     read back. Witness B: a plain `S3Client.request` write that returns a
     version ID, then that version listed and read back. Once #9 lands, signed
     checkpoints also delete on R2 (`deleteIfMatch`, for pending markers and the
     audit fence), so test that too. A key that cannot delete leaves the canaries
     behind.
4. Cut over: point every process at the new names. Leave the old values where
   they are until step 6 has passed, because a saved secret cannot be read back.
   Restart every process that holds the old ones, and show that each one now uses
   the new ones.
5. On any failure up to here, point every process back at the old, still valid
   values, restart, keep admission closed and investigate.
6. Only after every process is verified, the Lead or the owner revokes the old
   key at the provider ([how](README.md#revoking-a-secret-by-hand)). The
   operation then shows that a request with it is refused
   (`S3 authorization failed`) without logging it, and records completion.
7. Meet [confirm recovery](#confirm-recovery), then reopen.

If a ledger call throws, it may already be in Log A: retry it with the same
`op_id` and arguments. Do not make a publication the first real write. If it
throws, the shell lease stays held and a retry is refused
([stuck shell lease](stuck-shell-lease.md)).

The `live` drill does not prove a runtime key. Its clean-up deletes Witness B
versions, so without `deleteFiles` it fails and leaves them behind. Never add
`deleteFiles` to a runtime key, and never put a runtime key in the drill
settings. Run the drill only to check a rotated `staging` drill key, once that
key is confirmed to reach staging only ([drill page](failed-staging-drill.md)).
Run it with `-f suite=live`. Once #9 lands, the `live` drill fails until the
workflow passes the checkpoint settings. That failure says nothing about the
key.

## Never safe

- Creating, testing or installing a live storage key on your machine, or putting
  one in a file, command, script or provider CLI there. Owner approval does not
  change this.
- Restoring a leaked key, or leaving it active while you investigate.
- In a planned rotation, revoking the old key before the new one is proven and
  every process uses it.
- Reopening before every held restriction is written, witnessed and finalized.
- **Changing `WAL_AES_GCM_KEY_HEX` as part of a storage rotation.** It is not a
  storage key ([the ledger keys](README.md#the-ledger-keys)). Replacing it on
  its own makes the ledger unreadable, and old payloads cannot be re-encrypted
  because their digests are in the hash chain. Changing the payload key is a
  separate, owner-approved change with no protected workflow either, so
  escalate. As for any ledger key, the new one goes into the owner's password
  vault first, where the old one must already be. That workflow must stop every
  process, then save in GitHub in this order: first the old key, under its old
  label (`default` if none was set), added to
  `WAL_AES_GCM_HISTORICAL_KEYS_JSON`, a secret JSON object of label to hex key;
  then the new key; then its new label in `WAL_AES_GCM_KEY_ID`. A saved GitHub
  secret cannot be read back, so saving the new key first overwrites the old one
  there before it is kept. The new JSON must also keep every key it already
  held. A half-done change refuses to start with
  `Invalid WAL_AES_GCM_HISTORICAL_KEYS_JSON`. Give every process all three
  before any write, and keep old keys for good, in the vault too.
- Changing `RAPT_ENVIRONMENT` for an existing ledger. Payloads are bound to it
  and fail with `Payload authentication failed`.
- Changing a bucket, endpoint or `RAPT_STORE_PREFIX` as part of a rotation. An
  empty location reads as an empty ledger, with nothing withdrawn and no error.
- Rotating during a publication, takeover or reconcile. A refused reconcile lock
  release throws and leaves the lock held until it expires, five minutes after it
  was taken.
- Assuming a staging key reaches staging only. Check its scope at the provider.

## Confirm recovery

The protected operation must show all of this from a fresh process. Any failed
read fails it with a non-zero exit.

- `reconstruct()` succeeds, and `logASeq` and `witnessedSeq` are not below the
  record.
- `logA.get("log/seq-<recorded head seq, 12 digits>.json")` returns `body` and
  `etag`. The `body`, parsed as JSON, has an `entry_hash` equal to the recorded
  `head_hash`.
- Once #9 lands, a ledger with signed checkpoints passes a full `audit()` from a
  fresh reader.
- Every restriction held during the window was written with its original `op_id`,
  returned `witnessed: true` and was finalized on the primary.
  `pendingLogACommits` and `orphanedDecisions` are empty, and every outstanding
  deletion and cancellation is accounted for.
- After reopening, the next real `recordRestriction` or `commitGrant` returns
  `witnessed: true`. Do not invent a withdrawal to test this.
- The old key is gone at the provider, and a request with it was refused.

## Other secrets

No protected workflow rotates these yet, so keep planned rotation of them frozen
and escalate. For a leak, the Lead or the owner revokes at once where the
provider can, then proves the old value is refused
([revoking a secret by hand](README.md#revoking-a-secret-by-hand)). Do not copy
a replacement to your machine. Overlap is for a planned rotation only.

| Secret | Watch out |
| --- | --- |
| Vercel token | Passed in per call. A rejected token on a promote leaves a lease nothing can settle. A successful read does not prove the token can promote. |
| `PRODIGI_API_KEY` | A missing or rejected key (`configuration`, `http_401`, `http_403`) dead-letters each print job that has to call Prodigi with it, with no retry. Jobs that make no Prodigi call are not affected. A dead-lettered cancel job leaves the cancellation unconfirmed: escalate ([print vendor outage](print-vendor-outage.md)). |
| `PRINT_CALLBACK_TOKEN_SECRET` | Signs Prodigi callback tokens. In a planned rotation, keep the old value in `PRINT_CALLBACK_TOKEN_SECRET_PREVIOUS` until earlier orders finish. Never put a leaked value there. No provider can revoke this one, so escalate a leak. |
| Stripe webhook secret | Stripe can keep the old one [active for up to 7 days](https://docs.stripe.com/events/manage-webhook-endpoints) and signs with both. Swap inside that window. For a leak, expire the old one at once. Until the new one is deployed, the service accepts the old one and refuses genuine events. |
