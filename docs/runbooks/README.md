# Operator runbooks

One page per incident. Each page says how you notice, what is safe to do, what
is never safe, and how to confirm recovery.

Written against Target Architecture v2.7 and checked on 2026-12-31:

| Source | State | Checked at |
| --- | --- | --- |
| `main`, with PR 4 (real R2 and B2 stores), PR 5 (contract and staging drill workflow) and PR 6 (print queue) | Merged | `ef5476e` |
| PR 7, simulated drills | Open | `2a85457` |
| PR 9, bounded reads and signed checkpoints | Open | `4837d64` |
| PR 10 (design) and PR 11 (code), read-only operator CLI | Open | `caa0f50`, `3a9655c` |

"PR 4" means a pull request in this repository. Pull requests in `rapt-private`
are named as such. A step marked **confirm after merge** depends on an open pull
request. Check that the pull request merged, then check the step, before you rely
on it. **Once #9 lands** marks what depends on PR 9.

There are two kinds of checkpoint. On `main`, `writeBaselineCheckpoint` writes an
ordinary one, an encrypted snapshot committed to the ledger, and `reconstruct()`
still checks the whole history. Once #9 lands, a ledger can instead be set up for
signed checkpoints, with its own ledger ID and Ed25519 keys. Its `reconstruct()`
can start at the last signed checkpoint, so damage below it can go unseen until a
full `audit()`.

## What you have today

- No operator CLI, server or script exists, and no workflow that operates the
  ledger, production or printing.
- Where a page names a library call, it says what a protected operation must do
  and what you must see in its result. It is not a command for you to run.
- Nothing in `src/` writes logs, metrics or alerts by itself. You learn from a
  thrown error or a return value. A host can pass callbacks (`onCacheEvent`, the
  print queue's `onError`) and read the queue's `stats()`.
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
production outside the coordinator. Cutting off access is different: where a page
says to, revoke a leaked secret or a stuck publisher's token at its provider at
once. Do not copy a replacement to your machine.

## Rules for every incident

1. **Block first.** Before you investigate, deny affected playback, printing,
   media access and new grants. Keep incoming withdrawals, deletion requests,
   refunds and disputes durably. If you cannot tell what is affected, block the
   whole scope. Never call a restriction durable until it is saved. Nothing in
   this repository serves playback or receives requests. If the service cannot
   block or keep them, escalate at once.
2. Freeze ledger writers while you investigate suspected damage. Revoking a
   Vercel token does not stop a process from writing the ledger. Stop the
   process. Freezing writers must not stop you keeping incoming requests.
3. After the block, read before you act. Record what you saw.
4. Do not edit or delete objects under `log/`, `decisions/`, `payloads/`,
   `witness/`, `locks/` or `checkpoints/` by hand. Once #9 lands, the same holds
   for `checkpoint-segments/`, `checkpoint-index/`, `pending/` and `audit/`.
5. An error does not mean nothing was written. Read the state before anything is
   retried.
6. Never change the payload key, `WAL_AES_GCM_KEY_HEX`, as part of incident work.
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
| Failing webhooks, a paid order not marked, a refunded or disputed card still playing | [Webhook backlog](webhook-backlog.md) |
| A storage key is leaked, expiring or rejected | [Storage credential rotation](storage-credential-rotation.md) |
| A secret was printed into a log, commit, chat or screen | [A secret was printed into a log](leaked-secret.md) |
| `Payload authentication failed`, or the payload key leaked, is lost or is due | [Ledger payload key](payload-key-rotation.md) |
| Once #9 lands: a checkpoint signing key question, or `Full audit required after ...` after a settings change | [Checkpoint signing key](checkpoint-key-rotation.md) |
| An edge manifest key or the edge R2 token (`rapt-private` #5) | [Edge manifest keys](edge-manifest-key-rotation.md) |
| A Stripe API key or webhook secret (`rapt-private` #6) | [Payment keys](payment-key-rotation.md) |
| A Resend API key or webhook secret (`rapt-private` #5) | [Mail keys](mail-key-rotation.md) |
| A red "Staging drills" run | [A failed staging drill](failed-staging-drill.md) |

## Inspecting the ledger

No protected workflow for this exists yet, so a live ledger cannot be inspected
today. Keep the affected operation frozen and escalate. The planned route is the
read-only operator CLI in PR #10 (its code is PR #11). It is not available yet.
Do not write a script to stand in for it.

The list below is a requirement on that tool. A live inspection must:

1. Run in the protected environment of that ledger, with read-only keys for both
   stores, and write nothing.
2. Verify the configured ledger identity and both storage destinations
   independently. A wrong bucket or prefix can read as an empty ledger, and an
   empty ledger passes the checks.
3. Read the witness head (`witnessB.getHead()`: `epoch`, `seq`, `head_hash`).
   **Any failed witness read fails the inspection.** It exits nonzero and keeps a
   sanitized error classification. A later successful `reconstruct()` does not
   turn it into a pass.
4. Run `reconstruct()` with the production cipher.
5. Once #9 lands, for a signed ledger: take the provisioned ledger ID and the
   trusted public verification key (never the signing key) and run
   `await ledger.audit()` from a fresh reader. Require full-history success
   before incident repair, takeover, key cutover or reopening. A reader without
   those settings fails on a signed checkpoint with
   `Invalid baseline checkpoint`, which by itself does not prove damage. Reads of
   a signed ledger can write: finding damage writes `audit/fence.json`, and a
   clean `audit()` deletes it. With a read-only key that write fails, and so does
   the inspection.
6. Report a lock only after validating it. `coordinator.readLease()` returns
   `null` when there is no shell lease object or it holds a released marker that
   passes the code's full check, and throws on a malformed one. The `state` field
   alone is not enough. The reconcile lock is checked the same way. Never write
   or copy a marker by hand. Never print a raw lock body, or infer from one that
   a lock is valid or free.
7. Report `witnessedSeq`, `logASeq`, and whether `pendingLogACommits` or
   `orphanedDecisions` hold anything. Compare each withdrawal and deletion inside
   protected storage. Set sizes are not enough.
8. Keep payloads, raw object bodies and identifiers that could name a customer or
   an order out of its output. Exit nonzero if anything could not be checked.
9. Save the witness head as a record. Run after each release. Several pages
   compare against the last record. Unless you already hold one, treat the latest
   verified height as unknown.
