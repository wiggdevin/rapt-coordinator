# A secret was printed into a log

For a person or an agent that put a secret into a log, a transcript, a commit, a
pull request, an issue, a chat or a shared screen.

## Do this first

1. **Do not copy the value again.** Not into an issue, pull request, chat, search
   box or agent prompt. Call it by its name. Note where it appeared (run, file,
   line) and when.
2. **Treat it as leaked.** These repositories are public. Any signed-in GitHub
   user can read workflow logs and download artifacts. A value shown as `***` in
   one place can be readable in another.
3. Cancel the job that is printing it. Do not run it again.
4. **Revoke it at the provider** (table below). This needs no value and is the
   one live step to take by hand
   ([who runs live operations](README.md#who-runs-live-operations)). For a key
   that nobody can revoke (marked below), remove the public copies first.
5. Tell the owner.

Do not copy a replacement to your machine. Putting a new value in place needs a
protected workflow, and none exists yet, so keep that operation frozen and
escalate.

## Then remove the copies

Removing a copy never replaces revoking. Do
[Check for misuse](#check-for-misuse) before you delete provider or hosting logs,
and keep a private copy of the access records.

- **Workflow run:** delete its logs and artifacts, or the whole run
  ([how](https://docs.github.com/en/actions/managing-workflow-runs/deleting-a-workflow-run)).
  Anyone may already have downloaded them.
- **Pull request or issue text:** edit it, then delete the old revision from the
  edit history. An old title can still show in the timeline: ask the owner to
  contact GitHub Support.
- **Pushed commit:** rewriting history does not reach forks, clones or cached
  views. Ask the owner, who can ask GitHub Support to purge them
  ([how](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)).
- **Agent session:** delete the session and its saved tool output. Do not ask the
  agent to show the value to check it, and do not give it the new value.
- **Your machine:** terminal scrollback, shell history, clipboard history, saved
  files.
- **Hosting and provider logs:** request logs can hold tokens from web addresses.

Do not count on secret scanning, push protection, gitleaks or log masking. Each
misses formats, each looks in only some places, and a green scan proves nothing.

## By name

"Once #9 lands" and similar mean the secret exists only after that pull request.

| Secret | Do first | Then |
| --- | --- | --- |
| `R2_ACCESS_KEY_ID` + `R2_SECRET_ACCESS_KEY` (ledger) | Revoke the token in Cloudflare | [Storage credential rotation](storage-credential-rotation.md) |
| `WITNESS_B_ACCESS_KEY_ID` + `WITNESS_B_SECRET_ACCESS_KEY` | Delete the key in Backblaze | [Storage credential rotation](storage-credential-rotation.md) |
| `RAPT_OPS_R2_...`, `RAPT_OPS_WITNESS_B_...` (once #11 lands) | Delete the key in Cloudflare or Backblaze | Issue a new read-only key |
| `WAL_AES_GCM_KEY_HEX`, `WAL_AES_GCM_HISTORICAL_KEYS_JSON` | Cannot be revoked: restrict who can read the storage | [Payload key](payload-key-rotation.md) |
| `WAL_CHECKPOINT_PRIVATE_KEY_PEM` (once #9 lands) | Cannot be revoked: stop the issuer | [Checkpoint key](checkpoint-key-rotation.md). Make a new pair only if no checkpoint was ever issued or tried |
| Edge publisher and media R2 token (`rapt-private` #5) | Revoke the token in Cloudflare | [Edge keys](edge-manifest-key-rotation.md#the-r2-token-for-the-edge-and-media-buckets) |
| `EDGE_MANIFEST_ES256_PRIVATE_KEY`, `EDGE_MANIFEST_SIGNING_KEY` (`rapt-private` #5) | Cannot be revoked: needs player or publisher releases | [Edge keys](edge-manifest-key-rotation.md) |
| Signed media link | Nothing to revoke: it dies within 5 minutes | If links keep leaking, stop what logs them. Ask the owner before revoking the edge R2 token: it takes every card down |
| Stripe API key or webhook secret | Expire it now in Stripe | [Payment keys](payment-key-rotation.md) |
| `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` | Delete the key, or rotate the signing secret, in Resend | [Mail keys](mail-key-rotation.md) |
| Vercel token | Delete it in Vercel | Check deployments and aliases for changes you did not make. If the token could deploy, or you find one, replace every secret kept in those projects. Otherwise replace at least those not marked sensitive: it could read them. A held release may need [stuck shell lease](stuck-shell-lease.md) |
| `PRODIGI_API_KEY`, Cardly key | Revoke it with the vendor | Check for orders you did not place, then [print vendor outage](print-vendor-outage.md) for dead jobs |
| `PRINT_CALLBACK_TOKEN_SECRET`, `..._PREVIOUS` | Cannot be revoked at a provider: escalate. The replacement must also remove `..._PREVIOUS`. **Never put a leaked value there** | Once replaced, callbacks for earlier orders are refused. Polling covers them |
| One print callback address (`?token=...`) | Nothing to revoke: it can only make the service read that order again | Delete the log once checked |
| `DATABASE_URL`, `DATABASE_DIRECT_URL` | Reset the database password at the provider, then end every open database session | Services stay down until the new one is in place. Check database logs |
| `BETTER_AUTH_SECRET` (`rapt-private` #4) | Cannot be revoked at a provider: escalate to have it replaced. Signed-in operators then sign in again | Check that `BETTER_AUTH_SECRETS` and `AUTH_SECRET` are unset: the sign-in library reads them too |
| Console session cookie (`rapt-private` #4) | Sign that session out. If you cannot, escalate to have `BETTER_AUTH_SECRET` replaced | Check what that operator approved |
| Operator enrollment token (`rapt-private` #4) | If it is yours and unused, enroll with it now. It lasts 30 minutes | If someone else may have used it, escalate at once. No route or workflow removes a passkey or person yet |
| Android upload keystore and passwords (`RAPT_UPLOAD_...`) | Ask for an upload key reset in Play Console | Replace the keystore in the release environment. Remove the old upload fingerprint from `assetlinks.json` if it is there |
| `PLAY_SERVICE_ACCOUNT_JSON` | Delete that key in Google Cloud | Check Play Console for releases you did not make |
| GitHub personal token | Revoke it in GitHub settings | Check repository and environment changes |
| A card code or card link | Do not paste it anywhere else | Tell the owner: revoke and reissue that card |
| A Cloudflare, Backblaze, GitHub or provider **account** login or admin key | Reset it and end its sessions | It can create other keys: check for new ones, then rotate everything it could read |
| Anything else | Treat it as the most powerful thing it could be | Revoke, then ask the owner |

## Check for misuse

Look at the provider's log from the time of the leak. For storage or payload
keys, check the ledger against your last
[record of the witness head](README.md#inspecting-the-ledger) before anyone
writes again. For a Stripe webhook secret, check orders marked paid and cards
turned off by a refund or dispute.

## Close

- The new value works, checked inside its protected environment, and the old one
  is refused.
- The copies are gone.
- You wrote down the name, time, place, what you revoked and what you checked.
  No values.
- You found why it was printed and fixed that. Store a token with no spaces or
  line breaks: a broken value can end up quoted in an error message. PEM keys
  must keep their line breaks.
