# Operator runbooks

One page per incident. Each page says how you notice, what is safe to do, what
is never safe, and how to confirm recovery.

Written against Target Architecture v2.7 and checked on 2026-12-31:

| Source | State | Checked at |
| --- | --- | --- |
| `main`, with everything merged up to PR 27 (provider proof for drills), then PRs 28, 29 (shell rollback) and 30 (load tests) | Merged | `eb7b788` |
| PR 7, simulated drills | Open | `776f002` |
| PR 11 (code), read-only operator CLI. Its design, PR 10, is on `main` | Open | `7350212` |

The [emergency rollback](emergency-rollback.md) and
[stuck shell lease](stuck-shell-lease.md) pages are not yet checked against it.

"PR 4" means a pull request in this repository. Pull requests in `rapt-private`
are named as such. A step marked **confirm after merge** depends on an open pull
request. Check that the pull request merged, then check the step, before you rely
on it.

There are two kinds of checkpoint. Every ledger that the storage settings open,
`local` included, uses signed checkpoints, with its own ledger ID and Ed25519
keys, and the stores do not start without `WAL_CHECKPOINT_LEDGER_ID` and
`WAL_CHECKPOINT_PUBLIC_KEY_PEM`. The same pair signs every COMMIT and ABORT. On
a signed ledger, do not take a passing `reconstruct()` as proof that the history
is intact. That also needs a full `audit()`. Only a disposable test ledger,
built in code without those settings, may use the other kind.

## What you have today

- No operator CLI, server or script exists, and no workflow that operates the
  ledger, production or printing.
- Where a page names a library call, it says what a protected operation must do
  and what you must see in its result. It is not a command for you to run.
- Learn of a problem from a thrown error or a return value, and check for both
  yourself. A host can pass callbacks
  (`onCacheEvent`, the print queue's `onError`) and read the queue's `stats()`.
- The R2 and B2 stores, and the Vercel, Prodigi and Cardly clients, are real.
  With live settings they change production. So do the Vercel console, the Vercel
  CLI and Stripe.
- `src/` has no implementation of `PrimaryPublicationAdapter`,
  `PrimaryDurableHook` or the print queue's `PrintStore`. Nothing here serves or
  blocks playback or media, or decides whether an order may print.

## Who runs live operations

Local examples use synthetic fixtures and local adapters only. Live storage, payment, print and deployment operations require a reviewed workflow in the corresponding GitHub Actions protected environment, with credentials injected there. Never export live credentials to an operator machine, repository file, command argument, log or artifact. If the required protected operation is unavailable, keep the affected operation frozen and escalate. Owner approval alone does not change the credential boundary.

No protected workflow exists yet for ledger inspection, ledger repair, lease
recovery, rollback, print submit or redrive, webhook resend or credential
rotation. Today, keep each of these frozen and escalate.

An authorized person may read a provider console where the spec requires it, for
example to check a Vercel job that will not settle. Never use a console to change
production outside the coordinator. Cutting off access is different:
[revoking a secret](#revoking-a-secret-by-hand) is done by hand, at once.

## The ledger keys

These are the payload key, `WAL_AES_GCM_KEY_HEX`, and the checkpoint signing
key. The Lead makes each one, saves it in the owner's
password vault first, and only then saves it in the GitHub environment. The edge
manifest keys follow the same order ([edge keys](edge-manifest-key-rotation.md)).
These setup steps are the only exceptions to the rule above on live credentials.

- The second copy of each key lives in the owner's vault.
- **A key that exists only in GitHub is a setup fault.** A saved GitHub secret
  cannot be read back. Escalate it.
- For a leak of either key, block and escalate.
- Take a key out of the vault only to set its GitHub environment secret again,
  and never to overwrite a key that still works. The Lead or the owner does
  that, straight into GitHub. Never put a key in a file, command or chat.

## Revoking a secret by hand

Revoking a leaked secret, and clearing a stuck publisher's Vercel token, are
by-hand steps at the provider. **The Lead or the owner does them.** No
automation holds provider admin credentials.

1. [Block first](#rules-for-every-incident), but do not wait for the block to be
   confirmed before you revoke.
2. Revoke on the provider's page. If the only way there is to roll or regenerate
   the secret, do that. Copy no value, old or new, to your machine. Who puts a
   new value in place is not settled, so escalate that at once.
3. Check that the page no longer offers the old value. Record what was revoked,
   who did it and when. No values.
4. Prove that the old value is refused, with the check below. The check needs the
   old value, and a saved secret cannot be read back, so do not overwrite or
   delete the saved old secret until the check has passed. A new value is saved
   under a new name. It is put into use without waiting for the check, except a
   storage key: no ledger writer restarts until the old key is proven refused
   ([storage credential rotation](storage-credential-rotation.md)). A refusal
   counts only if the new value works with the same settings in the same check
   run. No protected workflow runs these checks yet. Until one has, record the
   revocation as **not proven** and escalate.

| Secret | Where to revoke it | Proof that the old value no longer works |
| --- | --- | --- |
| R2 key | Cloudflare dashboard: R2 > Overview > Account Details > **Manage**, next to API Tokens ([R2 tokens](https://developers.cloudflare.com/r2/api/tokens/)) | With the old key, `logA.get` of any key throws `StorageAuthError: S3 authorization failed`. Any answer, even `null`, means the key still works. |
| Witness B key | Backblaze: B2 Cloud Storage > **Application Keys** > **Delete Key** ([app keys](https://www.backblaze.com/docs/cloud-storage-create-and-manage-app-keys)). Some key changes take a few minutes. | With the old key, `witnessB.getHead()` throws the same error. Always check the witness history a second time, 24 hours after the delete. |
| Vercel token | The **Account Tokens** page under account Settings ([access tokens](https://vercel.com/docs/accounts/access-tokens)). Only the account that made a token can delete it. If neither the Lead nor the owner made it, the person who did deletes it. | With the old token, `getSettlementInfo` throws `RevokedTokenError`. A plain `Vercel forbidden (403)` is not proof. |
| `PRODIGI_API_KEY` | The Prodigi dashboard: regenerate the key ([FAQ](https://prodigi.com/faq/print-api)). Sandbox and live keys are separate. | With the old key, on that key's own host (for a live key, set `sandbox: false`), a read such as `lookup` throws `Print provider HTTP 401` or `403`. Until it does, treat the old key as live. |
| Stripe webhook secret | Stripe Workbench, **Webhooks** tab, the endpoint, **⋯** > **Roll secret**, and expire the old one now ([webhooks](https://docs.stripe.com/webhooks)) | An event signed with the old secret is refused with `Invalid Stripe webhook signature`. Run this check only after the service holds the new secret. |

**After you expire a Stripe secret, escalate at once** to get the new secret
deployed. Hold fulfilment, and check every refund and dispute in Stripe. Until
the new one is deployed, confirm each event in Stripe before you act on it.
Expect genuine events, refunds and disputes included, to fail until then.
Stripe retries for only up to three days.

**Revoking `PRODIGI_API_KEY` can dead-letter print jobs immediately**,
cancellations included. Check active, retrying and dead jobs. Some polls
continue after a 403, and an uncertain cancellation can retry. Verify every
cancellation with the vendor.
[Redrive](print-vendor-outage.md#queue-redrive) only confirmed dead jobs after
fixing the key, cancellations first. Escalate, and have a person ask Prodigi to
cancel the urgent orders.

For a leaked `PRINT_CALLBACK_TOKEN_SECRET`, escalate. The print
database password and a Cardly key have no row yet: this repository names no
database host, and Cardly's key page is not confirmed. The Lead or the owner
resets them at the provider. Record that as not proven and escalate.

## Rules for every incident

1. **Block first.** Before you investigate, deny affected playback, printing,
   media access and new grants. Keep incoming withdrawals, deletion requests,
   refunds and disputes durably. If you cannot tell what is affected, block the
   whole scope. Never call a restriction durable until it is saved. Nothing in
   this repository serves playback or receives requests. If the service cannot
   block or keep them, escalate at once.
2. Freeze ledger writers while you investigate suspected damage. Only a stopped
   process counts as frozen. The card worker is one of them, and the checkpoint
   job is part of it ([pausing it](../cards/README.md#checkpoints)). Freezing writers must not stop you keeping incoming
   requests.
3. After the block, read before you act. Record what you saw.
4. Do not edit or delete objects under `log/`, `decisions/`, `payloads/`,
   `witness/`, `locks/`, `checkpoints/`, `checkpoint-segments/`,
   `checkpoint-index/`, `pending/` or `audit/` by hand.
5. After an error, read the state before anything is retried. Never assume that
   nothing was written.
6. Never change the payload key, `WAL_AES_GCM_KEY_HEX`, as part of incident work
   ([the ledger keys](#the-ledger-keys)). Also never change
   `WAL_CHECKPOINT_LEDGER_ID` or the checkpoint keys of an existing ledger.
   Before any write, compare these settings with their recorded values. On
   `Invalid signed checkpoint`, `Atomic decision mutex mismatch for ...` or
   `Full audit required after ...`, keep the checkpoint job stopped, keep
   publishing and every other new grant frozen in every process, keep every
   withdrawal and deletion, and escalate. No protected workflow restores grants
   yet, so do not try to.
7. Keep credentials, bucket names, account IDs and customer data out of tickets,
   pull requests and chat.
8. Before you reopen, verify every pending restriction, its primary finalization,
   all required ledger checks and any outstanding deletion or cancellation work.

## Which page

| You see | Page |
| --- | --- |
| `RecoveryFailClosedError`, a witness, hash-chain or sequence message | [Witness fork or gap](witness-fork-or-gap.md) |
| `SettlementFreezeError`, a publication refused because a lease is held, `ReconcileBusyError` | [Stuck shell lease](stuck-shell-lease.md) |
| A bad release is live | [Emergency rollback](emergency-rollback.md) |
| `Print provider ...` or another print error code, dead or stuck print jobs | [Print vendor outage](print-vendor-outage.md) |
| An order stays `DELETING`, a receipt stays `PROVISIONAL` | [A deletion that cannot finish](deletion-cannot-finish.md) |
| A copy of an order's media turns up after its `FINAL` receipt | [A copy found after a `FINAL` receipt](copy-found-after-final.md) |
| Failing webhooks, a paid order not marked, a refunded or disputed card still playing | [Webhook backlog](webhook-backlog.md) |
| A storage key is leaked, expiring or rejected | [Storage credential rotation](storage-credential-rotation.md) |
| A secret was printed into a log, commit, chat or screen | [A secret was printed into a log](leaked-secret.md) |
| `Payload authentication failed`, or the payload key leaked, is lost or is due | [Ledger payload key](payload-key-rotation.md) |
| A checkpoint signing key question, `Decision signing key required`, or `Full audit required after ...` after a settings change | [Checkpoint signing key](checkpoint-key-rotation.md) |
| An edge manifest key or the edge R2 token (`rapt-private` #5) | [Edge manifest keys](edge-manifest-key-rotation.md) |
| A Stripe API key or webhook secret | [Payment keys](payment-key-rotation.md) |
| A Resend API key or webhook secret | [Mail keys](mail-key-rotation.md) |
| A red "Staging drills" run | [A failed staging drill](failed-staging-drill.md) |
| The staging drills are about to run for the first time | [First staging drill day](first-staging-drill-day.md) |

## Inspecting the ledger

No protected workflow for this exists yet, so a live ledger cannot be inspected
today. Keep the affected operation frozen and escalate. The planned route is the
read-only operator CLI in PR #10 (its code is PR #11). It is not available yet.
Do not write a script to stand in for it.

**A CLI run does not clear anyone to reconcile or write**, not even one that
reports `ok`. Only a full inspection, as listed below, counts. Treat each item
in the CLI's `unchecked` list as not checked. If it reports
`audit_fence_present`, keep grants frozen and escalate (confirm after merge).

The list below is what a full inspection must do before anyone reconciles or
writes. It must:

1. Run in the protected environment of that ledger, with read-only keys for both
   stores, and write nothing.
2. Verify the configured ledger identity and both storage destinations
   independently. An empty ledger where records are expected fails the
   inspection.
3. Read the witness head (`witnessB.getHead()`: `epoch`, `seq`, `head_hash`).
   **Any failed witness read fails the inspection.** It exits nonzero and keeps a
   sanitized error classification. A later successful `reconstruct()` does not
   turn it into a pass.
4. Run `reconstruct()` with the production cipher.
5. For a signed ledger: take the provisioned ledger ID and the trusted public
   verification key (never the signing key) and run `await ledger.audit()` from
   a fresh reader. Require full-history success before incident repair,
   takeover, key cutover or reopening. A reader built without those settings
   can fail on a signed ledger with `Invalid baseline checkpoint` or
   `Atomic decision mutex mismatch for ...`. Neither proves damage by itself. If
   a read-only inspection of a signed ledger throws
   `StorageAuthError`, treat it as possible damage, not as a key fault.
6. Report a lock only after validating it. Read the shell lease with
   `coordinator.readLease()`: `null` means that no lease is held, and it throws
   on a malformed one. Validate the reconcile lock the same way. Judge a
   lock only by that validation. Never write or copy a lock by hand. Never print
   a raw lock body, or infer from one that a lock is valid or free.
7. Report `witnessedSeq`, `logASeq`, and whether `pendingLogACommits` or
   `orphanedDecisions` hold anything. Report every `decision-proof` event from
   `onCacheEvent` too. Compare each withdrawal and deletion inside
   protected storage. Set sizes are not enough.
8. Keep payloads, raw object bodies and identifiers that could name a customer or
   an order out of its output. Exit nonzero if anything could not be checked.
9. Save the witness head as a record. Run after each release. Several pages
   compare against the last record. Unless you already hold one, treat the latest
   verified height as unknown.
