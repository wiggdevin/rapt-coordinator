# Storage credential rotation

For the R2 (Log A) and B2 (Witness B) keys. Not the ledger payload key.

`main` has no storage client or credential settings. **The variables, errors and
steps that use them are confirm after merge: PR 4.**

| Provider | Variables |
| --- | --- |
| R2 | `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |
| Witness B | `WITNESS_B_ACCESS_KEY_ID`, `WITNESS_B_SECRET_ACCESS_KEY` |
| Also needed to run | `RAPT_ENVIRONMENT`, `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL`, `WITNESS_B_ENDPOINT`, `WITNESS_B_BUCKET`, `WITNESS_B_REGION`, `WAL_AES_GCM_KEY_HEX`, optional `RAPT_STORE_PREFIX` |
| Payload key settings, if the runtime sets them (use the same values) | `WAL_AES_GCM_KEY_ID`, `WAL_AES_GCM_HISTORICAL_KEYS_JSON` (secret) |

Keys are read once, when the stores are built. Every process needs a restart.

## How you notice

A scheduled rotation, a suspected leak, or:

- `StorageAuthError: S3 authorization failed` (401 or 403) from `reconstruct()`
  or a write. It does not say which provider, so test each. If only Witness B
  writes are refused, the Log A entry is **already stored** when this is thrown.
  (`StorageUnavailableError: S3 unavailable` is an outage, not a key.)
- At start-up: `Missing NAME`, `Invalid NAME` (whitespace such as a pasted
  newline, or a badly formed value) or `Environment mismatch for NAME` (a bucket
  name does not match the environment).

## Safe to do: a leaked key

Assume someone could write or delete. Stop every writer, then revoke the key at
once. Put a new key in place. Before any writer restarts, check the ledger as in
[witness fork or gap](witness-fork-or-gap.md) against your last record of the
witness head. A leaked key can add objects that pass the checks, so also confirm
that you made every Log A entry and `decisions/` object since then. If you did
not, write nothing and escalate.

## Safe to do: a planned rotation

Both providers let the old and new keys work side by side.

1. Quiet the system: no lease held, no reconcile running, no write in flight.
2. Record the witness head, `logASeq`, `witnessedSeq` and `epoch`
   ([read-only script](README.md#read-only-look-at-the-ledger)).
3. Create the new key, limited to the one bucket. The secret is shown once. The
   design asks for a runtime key that cannot delete.
   - R2: an [API token](https://developers.cloudflare.com/r2/api/tokens/) with
     Object Read and Write. Its choices do not list write without delete.
   - Witness B: create the
     [application key](https://www.backblaze.com/docs/cloud-storage-create-and-manage-app-keys)
     with the `b2` CLI or `b2_create_key`, giving `listFiles`, `readFiles` and
     `writeFiles`, never `deleteFiles`. A key that can delete can hide a fork for
     good. The web console offers only fixed access types.
4. Put the new values where the runtime reads them. Never commit or print them.
5. Restart every process.
6. Check reads: `logA.list("log/seq-")` for R2 and `witnessB.getHead()` for
   Witness B. Reads do not prove write access, so write one throwaway object with
   each new key, under a prefix the ledger never reads. Only a person runs this,
   on an owner-approved machine that no agent can reach, from the repository root
   after `npm run build`. Ask the owner first: `AGENTS.md` keeps live keys in
   GitHub Actions protected environments.

   ```js
   import { randomUUID } from "node:crypto";
   import { createStoresFromEnv, readStorageConfig } from "./dist/config/index.js";
   import { S3Client } from "./dist/storage/s3.js";

   const key = `rotation-check/${randomUUID()}`;
   await createStoresFromEnv().logA.putIfAbsent(key, "ok");
   await new S3Client(readStorageConfig().b2).request("PUT", key, { body: "ok" });
   ```

   A key that cannot delete leaves these objects behind.
7. Do not use the `live` drill to prove a key from step 3. Its clean-up deletes
   Witness B versions, so without `deleteFiles` it fails and leaves them behind.
   Never add `deleteFiles` to a runtime key, and never put a runtime key in the
   drill settings. Run the drill only to check a rotated `staging` drill key,
   once that key is confirmed to reach staging only
   ([drill page](failed-staging-drill.md), confirm after merge: PR 5). Run it with
   `-f suite=live`.
8. Only after both writes succeed, revoke the old key.

If a ledger call throws, it may already be in Log A: retry it with the same
`op_id` and arguments. Do not make a publication the first real write. If it
throws, the shell lease stays held and a retry is refused
([stuck shell lease](stuck-shell-lease.md)).

## Never safe

- **Changing `WAL_AES_GCM_KEY_HEX` as part of a storage rotation.** It is not a
  storage key. Replacing it on its own makes the ledger unreadable, and old
  payloads cannot be re-encrypted because their digests are in the hash chain.
  Changing the payload key is a separate, owner-approved change (confirm after
  merge: PR 4): stop every process; set the new key with a new label in
  `WAL_AES_GCM_KEY_ID`; add the old key under its old label (`default` if none
  was set) to `WAL_AES_GCM_HISTORICAL_KEYS_JSON`, a secret JSON object of label
  to hex key; give every process all three before any write; keep old keys for
  good.
- **Confirm after merge: PR 4.** Changing `RAPT_ENVIRONMENT` for an existing
  ledger. Payloads stop decrypting.
- Changing a bucket, endpoint or `RAPT_STORE_PREFIX` as part of a rotation. An
  empty location reads as an empty ledger, with nothing withdrawn and no error.
- Rotating during a publication, takeover or reconcile. On `main` a failed lock
  release is silent and leaves reconcile switched off.
- Assuming a staging key reaches staging only. Check its scope at the provider.

## Confirm recovery

- From a fresh process, `reconstruct()` succeeds, `logASeq` has not gone down,
  and `logA.get("log/seq-<sequence, 12 digits>.json")` has an `entry_hash` equal
  to the recorded `head_hash`.
- The next real `recordRestriction` or `commitGrant` returns `witnessed: true`.
  Do not invent a withdrawal to test this.
- The old key is gone at the provider.

## Other secrets

Overlap is for a planned rotation only. Revoke a leaked value at once.

| Secret | Watch out |
| --- | --- |
| Vercel token | Passed in per call. A rejected token on a promote leaves a lease nothing can settle. A successful read does not prove the token can promote. |
| `PRODIGI_API_KEY` | A bad key dead-letters every job that runs (confirm after merge: PR 6). |
| `PRINT_CALLBACK_TOKEN_SECRET` | In a planned rotation, keep the old value in `PRINT_CALLBACK_TOKEN_SECRET_PREVIOUS` until earlier orders finish (confirm after merge: PR 6). |
| Stripe webhook secret | Stripe can keep the old one [active for up to 7 days](https://docs.stripe.com/events/manage-webhook-endpoints) and signs with both. Swap inside that window. |
| Prodigi webhook secret on `main` | One value, no overlap. |
