# Cards in the ledger

rapt-private makes the cards of a paid order and switches them on. A card may only be switched on once the ledger knows it:
committed in Log A and witnessed in B. `CardLedger` (`src/cards/ledger.ts`) does that, as the `CardLedgerPort` of rapt-private.
The same worker records [deleted orders](#a-deleted-order).

## Starting the worker

```sh
RAPT_PRIVATE_DIR=/srv/rapt-private node dist/cards/worker.js
```

`src/cards/worker.ts` makes the ledger and hands it to `runWorker` of rapt-private's built worker. That is the same worker with the same
jobs as `npm run start:worker` over there, so run it **instead of** that one. Running both for a while does no harm, as long as both are
of the same version and each has its own address to listen on.

| Setting | Meaning |
|---|---|
| `RAPT_PRIVATE_DIR` | Absolute path of a built rapt-private with its dependencies. Its worker must export `runWorker` |
| Storage and `WAL_*` | As for every ledger process, see `src/config/index.ts` |
| `WAL_CHECKPOINT_PRIVATE_KEY_PEM` | Required here, because each grant is a signed decision |
| `R2_BUCKET_MEDIA` | Required here. The private worker finds the account of Log A, and with only some of its storage settings it does not start. [Bind the bucket](https://github.com/wiggdevin/rapt-private/blob/main/docs/deletion/fence.md#which-bucket) once before |
| `MEDIA_R2_ACCESS_KEY_ID`, `MEDIA_R2_SECRET_ACCESS_KEY` | The key for `R2_BUCKET_MEDIA` alone. Set both in production, and give this key no access to `R2_BUCKET_WAL`. Without them the private worker takes the next one |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The key of Log A. It reads, writes and deletes in `R2_BUCKET_WAL`, because the ledger removes its own pending markers and the audit fence there. The [storage design](../storage/WITNESS-B-DESIGN.md) wants everything else in the log protected against deletion. This key alone does not do that |
| Everything else | The settings of rapt-private's worker. `CARD_MASTER_KEY` is required |

A wrong setting stops the start, and the message names it. Storage is not read before the first use, so an outage of R2 or B2 holds up
new cards, media deletions and the record of a withdrawal. Refunds go on, and a card goes off in the database at once.

**Not for production yet.** Two staging runs on 2027-01-01 measured the ledger calls of one process on real storage, from a GitHub
runner and with 84 records. The rest of the worker (Postgres, Stripe, mail) was not part of it:

| Step | Run 53156027684 | Run 53157458259 | Limit of the drills |
|---|---|---|---|
| Batch of an order | 7.0 s | 6.9 s | 10 s |
| One card, median of 40 | 4.9 s | 4.8 s | 5 s |
| One card, slowest of 40 | 6.0 s | 5.7 s | 10 s |
| Withdrawn card | 1.7 s | 1.4 s | 10 s |
| Deleted order | 1.3 s | 1.2 s | 10 s |
| Start without a checkpoint | 5.2 s | 6.0 s | 30 s |
| Checkpoint | 7.9 s | 8.4 s | 60 s |
| Start after it | 2.8 s | 3.0 s | 10 s |

- **Why.** In a test on fake storage a card took 33 requests, one after the other. Eleven of them read the audit fence.
- **Too slow for the launch peak.** An order with one card needs 10 to 12 s, so one worker records roughly 300 such orders an hour.
  The target is [1,500 an hour](../ops/STAGING-DRILLS.md). An even 1,000 orders a day, 42 an hour, would fill about a seventh of its
  time. An order of 100 cards takes about eight minutes, and its buyer's confirmation waits for that.
- **Close.** The median is near its limit, so slower storage can fail a drill run with `Ledger budget missed: card_p50_ms`. That limit was an
  estimate. Ten seconds is how long the private worker waits. If a grant takes longer, it goes on, and the worker asks again.
- **Not shown.** The times from where the worker will run, two workers at once, a log of thousands of records, a checkpoint after 500,
  and a separate key for the media bucket.
- **Before production.** Every process of one ledger shares its storage prefix, ledger id, encryption key and public checkpoint
  key. The signing key goes only to processes that sign, such as this worker, never to a reader. The drills make new ones for each
  run. Production needs lasting ones, and the private keys also kept safe outside the host. The prefix and the id never
  change once the ledger has records. Old encryption keys have to be kept after a change (`WAL_AES_GCM_HISTORICAL_KEYS_JSON`):
  without them the log cannot be read. The signing key follows [its runbook](../runbooks/checkpoint-key-rotation.md).

## Checkpoints

Each card adds two records to the log, and a new process reads everything since the last checkpoint. So this worker also issues them
(`src/cards/checkpoints.ts`), one every 500 records, as the [storage design](../storage/WITNESS-B-DESIGN.md) asks.

- **When.** It looks every five minutes, for the first time five minutes after the start, whether or not there were cards. That costs
  a few reads. If no card came first, the first look starts up the ledger: from the last checkpoint, or from the whole log if the locator
  is missing or wrong. After a failure it waits twice as long, up to an hour.
- **What counts.** The records that the newest checkpoint does not cover. The locator has to name a checkpoint that is in the verified
  log. If it does not, one is issued early, and that repairs the locator.
- **Cost.** Issuing one reads the whole log. In a new process that is about two requests for each record, and the log stays in memory.
  Each further try lists both stores and downloads the newest checkpoint again.
- **Cards meanwhile.** They go on during the first try. The ledger refuses a checkpoint while a card is halfway recorded, and
  Witness B cannot be read while records keep coming, not even to see whether one is due. For up to four more tries, new cards of
  this process wait, for a minute at most each time. Cards of another process do not wait, so two busy workers can hold a checkpoint
  up. Then it fails with `UnwitnessedPrefixError` or `WitnessBusyError`, and the next check goes on.
- **One issuer.** `locks/checkpoint-issuer.json` keeps a second worker from doing the same work. It ends by itself after 30 minutes and is
  not renewed. An issuer that was held up for longer stops before its next step. It can still have begun that step, so two issuers
  can meet. Then one aborts what the other has not committed, and the ledger stays sound.
- **Stopped anywhere.** The next one, in this process or another, aborts an undecided checkpoint and completes a decided one.
- **A fenced ledger.** It issues nothing while `audit/fence.json` is there, and never takes a fence down. Only an explicit `audit()` does.
  It goes on by itself once the fence is gone.
- **Pausing.** Stop this worker, and run rapt-private's own (`npm run start:worker`) instead. Refunds, mail and everything else
  continue. New cards and started media deletions wait.
- **Log.** `{"checkpoint":"issued","sequence":…,"ms":…}`, `{"checkpoint":"failed","failure":…,"records":…}`, or
  `{"checkpoint":"busy","records":…}` while the lock is taken. `records` counts those that no checkpoint covers. Alert if it goes over
  2,000 in either of the last two, and if none of the three was logged although cards were made.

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

## A deleted order

When the owner deletes the media of an order, rapt-private removes no file before the ledger has `DELETE_ORDER`. `deleteOrderIn`
(`src/cards/restrictions.ts`) records it, as the `AppendDeleteOrder` of rapt-private, under `delete-order-<order>-<generation>`.

- **Both logs.** `recordRestriction` gives Witness B about a second and then returns with the entry in Log A only. `deleteOrderIn` goes on
  with `witnessEntry`, which reads both logs from the last verified entry on and waits as long as a grant does. If B still does not have the entry, or the ledger is
  fenced when the call ends, that is an error, and the private worker asks again a minute later.
- **What the answer does not say.** That Log A still has the entry. It was checked there before B was asked to take it. If A loses it, a
  moment or a year later, the next full `audit()` finds that, and the ledger refuses to go on. Ordinary calls read from the last verified
  entry on and do not see a loss before it.
- **One entry.** A repeat finds the first one, also under a later epoch, and gives the same number and hash. So a crash after any write,
  and two workers at once, lead to one entry.
- **Before the first start with this version.** Every server and worker of rapt-private, also one started with `npm run start:worker`,
  must run the version that is pinned here or a later one. An older server gives out print links that no deletion knows about, and an
  older worker gives the buyer's provisional receipt up.
- **Log.** `{"ledger":"deletion_failed","opId":…,"failure":…}` with the class of the error. Until it succeeds, all files of the order stay.

## A withdrawn card

A refund or a dispute switches cards off in the database of rapt-private at once. The ledger has to know too, or a database that is
rebuilt from it would bring them back. `withdrawCopyIn` records `WITHDRAW_COPY` under `withdraw-copy-<copy>-<round>`, with both logs and
one entry as above.

- **Round.** 1, until a card is switched back on. `REINSTATE_COPY` ends the withdrawals before it, so the next one needs round 2. A repeat
  of round 1 finds its old entry and does nothing. Nothing records a reinstatement yet.
- **Order.** A grant that comes after the withdrawal does not bring the card back.
- **When.** The private worker looks every five seconds for cards that are off and not yet
  recorded. A restricted card, or a card of an order on hold, counts even if it was never on: its grant can be in the ledger already. After a failed
  run the next one waits longer, up to a minute.
- **Log.** `{"ledger":"withdrawal_failed","opId":…,"failure":…}`. The card is off already, and the worker asks again.
