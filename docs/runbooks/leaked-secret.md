# A secret was printed into a log

For a person or an agent that put a secret into a log, a transcript, a commit, a
pull request, an issue, a chat or a shared screen.

## Do this first

1. **Do not copy the value again.** Not into an issue, pull request, chat, search
   box or agent prompt. Call it by its name. Note where it appeared (run, file,
   line) and when.
2. **Treat it as leaked.** These repositories are public. Any signed-in GitHub
   user can read workflow logs and download artifacts. Do so even if one place
   shows the value as `***`.
3. Cancel the job that is printing it. Do not run it again.
4. **Tell the Lead or the owner at once,** with the name and where it appeared.
5. **Block first** what the secret protects
   ([rules for every incident](README.md#rules-for-every-incident)). For a ledger
   storage key, follow the
   [storage steps](storage-credential-rotation.md#safe-to-do-a-leaked-or-refused-key).
   Do not wait for the block to be confirmed before the next step.
6. **The Lead or the owner revokes it by hand at the provider,** then gets the old
   value [proven refused](#revoke-at-the-provider-and-prove-it). No automation or
   agent holds a provider admin credential. Revoking needs no copy of the leaked
   value. For a key that nobody can revoke (marked below), remove the public
   copies first.

Copy no value to your machine, and do not overwrite or delete the saved old
secret until the proof has passed: the check needs it. Escalate the replacement
at once and keep the operation frozen. A person makes a new provider credential
by hand, never a workflow. For storage and ledger keys, follow their own pages.

For the edge signing, standby signing and reference keys: the Lead or owner
creates each replacement by hand. Save the key and its identifier in the owner's
password vault first, then in the protected GitHub environment. A GitHub-only
copy is a setup fault. No workflow or script generates these keys.

## Then remove the copies

Removing a copy never replaces revoking. Do [Check for
misuse](#check-for-misuse) before you delete provider or hosting logs, and keep
sanitized access records in approved protected storage.

- **Workflow run:** delete its logs and artifacts, or the whole run
  ([how](https://docs.github.com/en/actions/managing-workflow-runs/deleting-a-workflow-run)).
  Anyone may already have downloaded them.
- **Pull request or issue text:** edit it, then delete the old revision from the
  edit history. An old title can still show in the timeline: ask the owner to
  contact GitHub Support.
- **Pushed commit:** ask the owner to have GitHub Support remove the cached
  views it can. Rewriting history does not reach other people's clones and
  forks: treat those copies as still there and handle them separately
  ([how](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)).
- **Agent session:** delete the session and its saved tool output. Do not ask the
  agent to show the value to check it, and do not give it the new value.
- **Your machine:** terminal scrollback, shell history, clipboard history, saved
  files.
- **Hosting and provider logs:** request logs can hold tokens from web addresses.

Follow this page even when a scan is green or the value is masked.

## By name

"Once #11 lands" and similar mean the secret exists only after that pull request.
`rapt-private` #4 and #5 closed without merging. If a secret marked with one of
them leaked anyway, revoke what you can and escalate.

| Secret | Do first | Then |
| --- | --- | --- |
| `R2_ACCESS_KEY_ID` + `R2_SECRET_ACCESS_KEY` (ledger) | Revoke the token in Cloudflare | [Storage credential rotation](storage-credential-rotation.md) |
| `WITNESS_B_ACCESS_KEY_ID` + `WITNESS_B_SECRET_ACCESS_KEY` | Delete the key in Backblaze | [Storage credential rotation](storage-credential-rotation.md) |
| `RAPT_OPS_R2_...`, `RAPT_OPS_WITNESS_B_...` (once #11 lands) | Delete the key in Cloudflare or Backblaze | Escalate for a new read-only key |
| `WAL_AES_GCM_KEY_HEX`, `WAL_AES_GCM_HISTORICAL_KEYS_JSON` | Cannot be revoked: restrict who can read the storage | [Payload key](payload-key-rotation.md) |
| `WAL_CHECKPOINT_PRIVATE_KEY_PEM` | Cannot be revoked: stop the issuer and take the key off every process that writes a COMMIT or ABORT | [Checkpoint key](checkpoint-key-rotation.md). Make a new pair only if no checkpoint, COMMIT or ABORT was ever signed or tried |
| Edge publisher and media R2 token (`rapt-private` #5) | Revoke the token in Cloudflare | [Edge keys](edge-manifest-key-rotation.md#the-r2-token-for-the-edge-and-media-buckets) |
| `EDGE_MANIFEST_ES256_PRIVATE_KEY`, `EDGE_MANIFEST_SIGNING_KEY` (`rapt-private` #5) | Cannot be revoked: escalate. It needs player or publisher releases | [Edge keys](edge-manifest-key-rotation.md). The Lead or owner creates the replacement by hand and saves it in the owner's password vault first |
| Signed media link | Nothing to revoke. Do not assume that it has expired: escalate | If links keep leaking, stop what logs them. Ask the owner before revoking the edge R2 token: it takes every card down |
| Stripe API key or webhook secret | Expire the key, or roll the secret, in Stripe | [Payment keys](payment-key-rotation.md) |
| `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` | Delete the key, or rotate the signing secret, in Resend | [Mail keys](mail-key-rotation.md) |
| Vercel token | The person who made it deletes it in Vercel | Check deployments and aliases for changes you did not make. If the token could deploy, or you find one, replace every secret kept in those projects. Otherwise replace at least those not marked sensitive: it could read them. Never change the ledger keys or the edge keys from this page: use their own pages. A held release may need [stuck shell lease](stuck-shell-lease.md) |
| `PRODIGI_API_KEY`, Cardly key | Regenerate it at the vendor ([how](README.md#revoking-a-secret-by-hand)). For Cardly, first confirm how the configured account replaces a key: this is not verified | Treat the old key as live until it is shown to be refused. Check for orders you did not place. Key replacement can interrupt printing. Already accepted orders may continue. Check active, retrying and dead jobs, confirm urgent cancellations with the vendor and follow the [print vendor outage](print-vendor-outage.md) runbook. |
| `PRINT_CALLBACK_TOKEN_SECRET`, `..._PREVIOUS` | Cannot be revoked at a provider: escalate. The replacement must also remove `..._PREVIOUS`. **Never put a leaked value there** | Once replaced, callbacks for earlier orders are refused. Polling should cover them while a print worker runs: check that it does |
| One print callback address (`?token=...`) | Nothing to revoke: it can only make the service read that order again | Delete the log once checked |
| `DATABASE_URL`, `DATABASE_DIRECT_URL` | Find out which role the leaked address names, then follow that row ([how](#revoke-at-the-provider-and-prove-it)). Do not go by the setting name. | Services stay down until the new one is in place. Check the database for changes you did not make, and escalate anything you find |
| Owner recovery token (`rapt-private` #4) | Do not use it. Escalate at once. If the recovery has not been run with it, tell the operator not to run it. If it has, have the authorized recovery run again with a new token, which ends the old invite and removes the owner's passkeys | Check enrollments and sessions for changes you did not make, and escalate anything you find |
| `BETTER_AUTH_SECRET` (`rapt-private` #4) | Cannot be revoked at a provider: escalate to have it replaced. Signed-in operators then sign in again | Check that `BETTER_AUTH_SECRETS` and `AUTH_SECRET` are unset |
| Console session cookie (`rapt-private` #4) | Sign that session out. If you cannot, escalate to have `BETTER_AUTH_SECRET` replaced | Check what that operator approved |
| Operator enrollment token (`rapt-private` #4) | Do not use it. Escalate at once, and have a new invitation issued through the authorized process, which ends the old one | Check enrollments and sessions for changes you did not make, and escalate anything you find |
| Android upload keystore and passwords (`RAPT_UPLOAD_...`) | Ask for an upload key reset in Play Console | Replace the keystore in the release environment. Remove the old upload fingerprint from `assetlinks.json` if it is there |
| `PLAY_SERVICE_ACCOUNT_JSON` | Delete that key in Google Cloud. If it may have been used, disable the service account too | Check Play Console for releases you did not make |
| GitHub personal token | Revoke it in GitHub settings | Check repository and environment changes |
| A card code or card link | Do not paste it anywhere else | Tell the owner: revoke and reissue that card |
| A Cloudflare, Backblaze, GitHub or provider **account** login or admin key | Reset it and end its sessions | It can create other keys: check for new ones, then rotate everything it could read, except the ledger keys and the edge keys. Change those only as their own pages say ([the ledger keys](README.md#the-ledger-keys), [edge keys](edge-manifest-key-rotation.md)) |
| Anything else | Treat it as the most powerful thing it could be | Revoke, then ask the owner |

## Revoke at the provider and prove it

The rules, and the rows for the R2 and Witness B keys, Vercel, Prodigi and the
Stripe webhook secret, are in
[revoking a secret by hand](README.md#revoking-a-secret-by-hand). The rows below
are the rest, done the same way: the Lead or the owner revokes, checks that the
provider no longer offers the old value, and then the old value must be shown to
be refused. That proof needs the old value, so a protected job makes it from the
saved secret, never you. No workflow runs these checks yet. Until one has, record
the revocation as **not proven**, escalate and leave the incident open. Button
names are from the providers' documents on 2026-12-31 and can move.

A "no longer offered" check counts only if you saw that entry in the same list,
account and mode before you removed it. A Cloudflare user token shows only to the
person who made it, and an account token only to its maker or a Super
Administrator. If you never saw the entry, treat the value as live and escalate.

| Credential | Where and what | Proof that the old value no longer works |
| --- | --- | --- |
| Stripe API key | [API keys](https://dashboard.stripe.com/apikeys), in the key's own mode, live or test: the key's menu, Expire key. Do not use Rotate: it puts a new live key on your screen | A call with it answers 401 `api_key_expired` |
| Resend API key | [API keys](https://resend.com/api-keys), More options, Remove API key. Note the key's name first | The key is gone from the list, a send with it is refused (HTTP 401, or 400 "API key is invalid"), and the new key sends with the same settings |
| Resend webhook secret | The webhook's page in the Resend dashboard: rotate the signing secret. The old one still signs for 24 hours | Our host refuses a message signed with it ([mail keys](mail-key-rotation.md#webhook-secret-planned-or-leaked)) |
| GitHub personal token | The account that made it: Settings, Developer settings, Personal access tokens (Fine-grained or Classic): Delete | A call with it answers 401. Try once: repeated failures lock that account out of the API for a while |
| Google service account key | Cloud console, Service accounts, the account, Keys: Delete | The key is gone from the list, a token request with it fails with `invalid_grant`, and the same request with the new key succeeds. Tokens already issued from it work for up to an hour, or longer if so configured, unless the account is disabled |
| Android upload key | Play Console, Play app signing: Request upload key reset | Google documents no check. The old key stays live until the time Google gives for the new one. If none is given, ask Play support |
| Database login role that is not the owner or an admin | The provider's SQL editor: `alter role <login role> nologin`, then end that role's sessions. The statement holds no secret. Set `login` again only after it has a new password, a protected step that does not exist yet | No old value is needed: `pg_roles` shows `rolcanlogin` false and `pg_stat_activity` shows no session of the role |
| Database owner or admin role, wherever it is used | **Never set `nologin` on it.** The provider's database settings: reset its password, then end its sessions | A login with the old password fails with SQLSTATE `28P01`. A pooler can accept it for a few minutes. Also look for login roles you did not create |
| Account login or admin key | The account holder, on the provider's security page: reset it and end all sessions. Backblaze master key: Generate New Master Application Key | The old session or key is refused. If the provider offers no such check, leave the incident open |

## Check for misuse

Look at the provider's log from the time of the leak. For a storage key, or a
payload key whose holder could also write to the storage, check the ledger
against your last [record of the witness head](README.md#inspecting-the-ledger)
before anyone writes again. Otherwise keep recording withdrawals and follow
[payload key](payload-key-rotation.md#if-it-leaked). For a Stripe webhook
secret, check against Stripe every order marked paid, and that every refund and
dispute since the leak still has its hold ([lost or doubtful
holds](payment-key-rotation.md#lost-or-doubtful-holds)).

## Close

- The old value is [proven refused](#revoke-at-the-provider-and-prove-it), and the
  new one works, checked inside its protected environment. Until then it is
  recorded as **not proven** and the incident stays open. A key that nobody can
  revoke stays open until the owner accepts what stays exposed.
- The copies are gone.
- You wrote down the name, time, place, what you revoked and what you checked.
  No values.
- You found why it was printed and fixed that. Store a token with no spaces or
  line breaks. PEM keys must keep their line breaks.
