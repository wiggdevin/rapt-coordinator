# Operator runbooks

One page per incident. Each page says how you notice, what is safe to do, what
is never safe, and how to confirm recovery.

Written from `main` at `508f6fc` and Target Architecture v2.7. A step marked
**confirm after merge** depends on an unmerged pull request. Check that the pull
request merged, then check the step, before you rely on it. "PR 4" means a pull
request in this repository. Pull requests in `rapt-private` are named as such.
Pull request steps were checked at PR 4 `92fd553`, PR 5 `b3a97b6`, PR 6
`46b0651` and PR 7 `ab00636`.

## What you have today

- No operator CLI, server or script. "Call X" means a library call that you run
  from a short script of your own.
- No logs, metrics or alerts in `src/`. You learn from a thrown error or a
  return value.
- The only ledger stores on `main` are in memory. Real R2 and B2 stores arrive
  with PR 4 (confirm after merge: PR 4). So on `main` alone, no script can reach
  a real ledger or lease.
- The Vercel and Prodigi clients on `main` are real. A script with a live token
  or key changes production. So do the Vercel console, the Vercel CLI and Stripe.
- No primary database adapter (`PrimaryPublicationAdapter`,
  `PrimaryDurableHook`) exists in this repository.

## Rules for every incident

1. Stop the writers before you change anything. Revoking a Vercel token does not
   stop a process from writing the ledger. Stop the process.
2. Read first. Record what you saw, then act.
3. Do not edit or delete objects under `log/`, `decisions/`, `payloads/`,
   `witness/` or `locks/` unless a page tells you to.
4. An error does not mean nothing was written. Read the state before you retry.
5. Never change the payload key, `WAL_AES_GCM_KEY_HEX`, as part of incident work
   (the variable arrives with PR 4: confirm after merge: PR 4).
6. Keep credentials, bucket names, account IDs and customer data out of tickets,
   pull requests and chat.

## Which page

| You see | Page |
| --- | --- |
| `RecoveryFailClosedError`, a witness, hash-chain or sequence message | [Witness fork or gap](witness-fork-or-gap.md) |
| `SettlementFreezeError`, a publication refused because a lease is held, a reconcile that does nothing | [Stuck shell lease](stuck-shell-lease.md) |
| A bad release is live | [Emergency rollback](emergency-rollback.md) |
| `Prodigi ... failed`, `Print provider ...` (confirm after merge: PR 6), dead or stuck print jobs | [Print vendor outage](print-vendor-outage.md) |
| An order stays `DELETING`, a receipt stays `PROVISIONAL` | [A deletion that cannot finish](deletion-cannot-finish.md) |
| Failing webhooks, a paid order not marked, a refund still playing | [Webhook backlog](webhook-backlog.md) |
| A storage key is leaked, expiring or rejected | [Storage credential rotation](storage-credential-rotation.md) |
| A red "Staging drills" run | [A failed staging drill](failed-staging-drill.md) |

## Read-only look at the ledger

**Confirm after merge: PR 4.** The script below only reads.

**Who runs it.** Only a person, on a machine the owner has approved and that no
agent can reach. `AGENTS.md` keeps live credentials in GitHub Actions protected
environments, and no workflow runs this script, so ask the owner first. Use
read-only keys for both stores. Never give these values to an agent.

**Keep a record.** Run it after each release and keep the output. Several pages
compare against your last record.

Put it in a scratch file at the repository root, set the storage variables
listed in [storage credential rotation](storage-credential-rotation.md), then run
`npm run build && node inspect.mjs`. Do not commit it or share its output
outside the team.

```js
// inspect.mjs
import { createStoresFromEnv } from "./dist/config/index.js";
import { TwoPhaseLedger } from "./dist/index.js";

const { logA, witnessB, cipher } = createStoresFromEnv();

try {
  const head = await witnessB.getHead();
  console.log("witness head", head && { epoch: head.epoch, seq: head.seq, head_hash: head.head_hash });
} catch (err) {
  console.log("witness head unreadable:", err.name, err.message);
}

// Assumes the coordinator keeps its lease in the Log A store (the PR 4 design).
for (const key of ["locks/shell-mutation.json", "locks/wal-reconcile.json"]) {
  console.log(key, (await logA.get(key))?.body ?? "absent");
}

const state = await new TwoPhaseLedger(logA, witnessB, { cipher }).reconstruct();
console.log({
  epoch: state.epoch,
  logASeq: state.logASeq,
  witnessedSeq: state.witnessedSeq,
  pendingLogACommits: [...state.pendingLogACommits],
  orphanedDecisions: [...state.orphanedDecisions.keys()],
  withdrawnEditions: [...state.withdrawnEditions],
  withdrawnCopies: state.withdrawnCopies.size,
  deletedOrders: state.deletedOrders.size,
});
```

A lock object that says `"state":"released"` is free.
