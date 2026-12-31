# Storage credential rotation

For the R2 (Log A) and B2 (Witness B) keys. Not the ledger payload key.

`createStoresFromEnv` reads these (`src/config/index.ts`).

| Provider | Variables |
| --- | --- |
| R2 | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |
| Witness B | `WITNESS_B_ACCESS_KEY_ID`, `WITNESS_B_SECRET_ACCESS_KEY` |
| Also needed to run | `RAPT_ENVIRONMENT`, `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL`, `WITNESS_B_ENDPOINT`, `WITNESS_B_BUCKET`, `WITNESS_B_REGION`, `WAL_AES_GCM_KEY_HEX`, optional `RAPT_STORE_PREFIX` |
| Payload key settings, if the runtime sets them (use the same values) | `WAL_AES_GCM_KEY_ID`, `WAL_AES_GCM_HISTORICAL_KEYS_JSON` (secret) |
| Checkpoint settings | `WAL_CHECKPOINT_LEDGER_ID` and `WAL_CHECKPOINT_PUBLIC_KEY_PEM`, needed in `staging` and `production` and unchanged by a storage rotation. `WAL_CHECKPOINT_PRIVATE_KEY_PEM` (secret), for the checkpoint issuer only |

After a key change, restart every process that builds the stores.

## How you notice

A scheduled rotation, a suspected leak, or:

- `StorageAuthError: S3 authorization failed` (401 or 403) from `reconstruct()`
  or a write. It does not say which provider, so treat both keys as suspect. Do
  not try them from your machine. Do not assume that the write was stored, or
  that it was not. A restriction is done only when its result says
  `witnessed: true` and the primary shows it finalized. Until then, keep it held
  with its `op_id` and arguments.
  (`StorageUnavailableError: S3 unavailable` is an outage, not a key.)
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
Assume someone could write or delete with a leaked key. Treat an authorization
error during signed-ledger inspection as possible damage, and do not revoke a
key on that signal alone. Keep writers stopped and follow
[witness fork or gap](witness-fork-or-gap.md).

1. Block first. Deny affected playback, printing, media access and new grants at
   once. If you cannot tell what is affected, deny all of it. Keep every
   incoming withdrawal, deletion request, refund and dispute durably in the
   service, with its `op_id`. Never acknowledge one as durable until the write it
   needs has succeeded. Do not assume that any of this happens by itself. Check
   what the running service can do. If it cannot, or you cannot tell, say so and
   escalate at once.
2. If the key is leaked, or you cannot rule that out, the Lead or the owner
   revokes it at the provider. Do not wait for step 1 to be confirmed. Do not
   create, roll or copy a replacement by hand. From then on no withdrawal can be
   witnessed, so the service must hold each one. Then
   [prove the old key is refused](README.md#revoking-a-secret-by-hand). Until a
   protected operation has, record it as not proven. After a Witness B key is
   deleted, always check the witness history a second time, 24 hours later.
3. Stop every ledger writer and keep it stopped.
4. Keep the evidence. Do not edit or delete anything under `log/`, `decisions/`,
   `payloads/`, `witness/` (every version), `locks/`, `checkpoints/`,
   `checkpoint-segments/`, `checkpoint-index/`, `pending/` or `audit/`.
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
     This is required as well as the other checks. If it cannot show this, it
     writes nothing.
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
| R2 | An [API token](https://developers.cloudflare.com/r2/api/tokens/) with Object Read and Write. |
| Witness B | An [application key](https://www.backblaze.com/docs/cloud-storage-create-and-manage-app-keys) with `listFiles`, `readFiles` and `writeFiles`, never `deleteFiles`. |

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
     before, and on a signed ledger the same ledger ID and public key. Check
     these before any ledger call
     ([rule 6](README.md#rules-for-every-incident)).
   - Historical reads from the newly built stores: `logA.get` of an old entry,
     and `witnessB.getHistory()`, which lists and reads every version. The head
     matches the record.
   - `reconstruct()` from a new ledger succeeds. Do the reads above and the
     canaries below as well. A ledger with signed checkpoints also needs a full
     `audit()` from a fresh reader, with the provisioned ledger ID and trusted
     public verification key.
   - Canaries under a prefix the ledger never reads. R2: `putIfAbsent`, a second
     `putIfAbsent` refused with `PreconditionFailedError`, `putIfMatch`, and a
     read back. Witness B: a plain `S3Client.request` write that returns a
     version ID, then that version listed and read back. On a signed ledger,
     test `deleteIfMatch` on R2 too. A key that cannot delete leaves the
     canaries behind.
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

If a ledger call throws, do not assume that nothing was written. Retry it with
the same `op_id` and arguments. Do not make a publication the first real write.
If it throws, the shell lease stays held and a retry is refused
([stuck shell lease](stuck-shell-lease.md)).

Do not take a `live` drill as proof of a runtime key. Never add `deleteFiles`
to a runtime key, and never put a runtime key in the drill settings. Run the
drill only to check a rotated `staging` drill key, once that key is confirmed
to reach staging only ([drill page](failed-staging-drill.md)). Run it with
`-f suite=live`. As the workflow stands, the `live` drill fails before any
request. It cannot check a key until the workflow changes, and the failure says
nothing about the key.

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
  its own makes the ledger unreadable. Changing the payload key is a
  separate, owner-approved change with no protected workflow either, so
  escalate. This page does not give the steps, and a wrong order can destroy the
  only working key. They are on the payload key rotation page, which comes with
  the key rotation runbooks.
- Changing `RAPT_ENVIRONMENT` for an existing ledger. Payloads are bound to it
  and fail with `Payload authentication failed`.
- Changing a bucket, endpoint or `RAPT_STORE_PREFIX` as part of a rotation.
  Compare each one with its value from before the rotation.
- Rotating during a publication, takeover or reconcile. If a lock stays held,
  follow [stuck shell lease](stuck-shell-lease.md).
- Assuming a staging key reaches staging only. Check its scope at the provider.

## Confirm recovery

The protected operation must show all of this from a fresh process. Any failed
read fails it with a non-zero exit.

- `reconstruct()` succeeds, and `logASeq` and `witnessedSeq` are not below the
  record.
- `logA.get("log/seq-<recorded head seq, 12 digits>.json")` returns `body` and
  `etag`. The `body`, parsed as JSON, has an `entry_hash` equal to the recorded
  `head_hash`.
- A ledger with signed checkpoints passes a full `audit()` from a fresh
  reader.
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
| Vercel token | Do not take a successful read as proof that the token can promote. If a promote rejects the token and the lease stays held, follow [stuck shell lease](stuck-shell-lease.md) and escalate. |
| `PRODIGI_API_KEY` | A missing or rejected key (`configuration`, `http_401`, `http_403`) can dead-letter jobs immediately. Check active, retrying and dead jobs. Some polls continue after a 403, and an uncertain cancellation can retry. Verify every cancellation with the vendor. Redrive only confirmed dead jobs after fixing the key, cancellations first. Escalate ([print vendor outage](print-vendor-outage.md)). |
| `PRINT_CALLBACK_TOKEN_SECRET` | Signs Prodigi callback tokens. In a planned rotation, keep the old value in `PRINT_CALLBACK_TOKEN_SECRET_PREVIOUS` until earlier orders finish. Never put a leaked value there. No provider can revoke this one, so escalate a leak. |
| Stripe webhook secret | Stripe can keep the old one [active for up to 7 days](https://docs.stripe.com/events/manage-webhook-endpoints) and signs with both. Swap inside that window. For a leak, expire the old one at once. Then hold fulfilment, check every refund and dispute in Stripe and escalate until the new one is deployed. Until then, confirm each event in Stripe before you act on it. |
