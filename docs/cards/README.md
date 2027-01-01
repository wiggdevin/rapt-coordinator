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

**Not for production yet.** Nothing issues checkpoints by itself. Each card adds two entries to the log, and the
[storage design](../storage/WITNESS-B-DESIGN.md) asks for a checkpoint every 500 entries from one issuer.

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
