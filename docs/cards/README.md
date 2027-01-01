# Cards in the ledger

rapt-private makes the cards of a paid order and switches them on. A card may only be switched on once the ledger knows it:
committed in Log A and witnessed in B. `CardLedger` (`src/cards/ledger.ts`) does that, as the `CardLedgerPort` of rapt-private.

## Starting the worker

```sh
RAPT_PRIVATE_DIR=/srv/rapt-private node dist/cards/worker.js
```

`src/cards/worker.ts` makes the ledger and hands it to `runWorker` of rapt-private's built worker. That is the same worker with the same
jobs as `npm run start:worker` over there, so run it **instead of** that one. Running both for a while does no harm, as long as each
has its own address to listen on.

| Setting | Meaning |
|---|---|
| `RAPT_PRIVATE_DIR` | Absolute path of a built rapt-private with its dependencies. Its worker must export `runWorker` |
| Storage and `WAL_*` | As for every ledger process, see `src/config/index.ts` |
| `WAL_CHECKPOINT_PRIVATE_KEY_PEM` | Required here, because each grant is a signed decision |
| Everything else | The settings of rapt-private's worker. `CARD_MASTER_KEY` is required |

A wrong setting stops the start, and the message names it. Storage is not read before the first grant, so an outage of R2 or B2 holds up
new cards, and no refund or withdrawal.

**Not for production yet.** Neither the time per card nor a checkpoint has been measured on real storage.

## Checkpoints

Each card adds two records to the log, and a new process reads everything since the last checkpoint. So this worker also issues them
(`src/cards/checkpoints.ts`), one every 500 records, as the [storage design](../storage/WITNESS-B-DESIGN.md) asks.

- **When.** It looks every five minutes, for the first time five minutes after the start. That costs a few reads. After a failure it
  waits twice as long, up to an hour.
- **Cost.** Issuing one is a full audit. In a new process that reads the whole log, about two requests for each record. Cards go on
  meanwhile. The ledger refuses a checkpoint while a card is halfway recorded, so it tries five times, and from the second on with
  the log in memory. Then it fails with `RecoveryFailClosedError`, and the next check goes on.
- **One issuer.** `locks/checkpoint-issuer.json` keeps a second worker from doing the same work. It ends by itself after 30 minutes. It
  protects nothing else: without it, two issuers would abort each other's undecided checkpoints, and the ledger would stay sound.
- **Stopped anywhere.** The next process aborts an undecided checkpoint and completes a decided one.
- **A fenced ledger.** It issues nothing while `audit/fence.json` is there. That matters, because the audit would take the fence down.
  It goes on by itself once the fence is gone.
- **Pausing.** Stop this worker, and run rapt-private's own (`npm run start:worker`) instead. Refunds, mail and everything else
  continue, and new cards wait.
- **Log.** `{"checkpoint":"issued","sequence":…,"ms":…}` or `{"checkpoint":"failed","failure":…,"records":…}`. `records` counts those since
  the last checkpoint. Alert if it goes over 2,000.

## One grant

1. `findGrant` reads the proposal, if there is one, and the epoch. Other contents under the same name are refused.
2. `proposeGrant` writes it, unless it is there and witnessed.
3. `commitGrant` seals the decision and appends it. Only a witnessed one counts.

Each step finds what an earlier attempt left behind. So a crash at any write, and two workers at once, give one grant.

- **Epochs.** A proposal is found again only under its own epoch, and is committed under the current one. A new proposal gets exactly the
  current epoch, because a higher one would raise the ledger's.
- **Void grants.** If the epoch changes between the sealing and the append, that operation is void forever. Only then the grant goes on as
  `<opId>.2`, then `.3`, and so on. Every worker comes to the same name. Witness B must have seen the epoch first: Log A could lose it
  otherwise, and the old decision would count next to the new one. One call gives up after losing ten decisions, and the next goes on.
- **Aborted grants.** Somebody decided that, so there is no next name. The private worker still asks again, and is refused each time
  without anything being written.
- **Time.** The private worker waits ten seconds for a grant and comes back later. The call goes on meanwhile, and the next one for the same
  grant joins it. Every request to the stores is cut off after 15 seconds and tried a fixed number of times, so a call always ends.
  Grants that are final are kept in memory (50,000), so a large order goes on where it was. No grant counts, kept or
  new, unless the ledger is free of a fence when the call returns.
- **Stopping.** A call may still be going on when the private worker reports that it has stopped. The process ends after it, and if it is
  killed, the next one finishes the grant.
- **Log.** A failed grant gives `{"ledger":"grant_failed","opId":…,"failure":…}` with the class of the error. What it said stays out. The
  ledger's own events (`payload-key`, `decision-proof` and so on) are logged by kind, sequence and, where
  there is one, size.
