# Operator CLI design (`rapt-ops`)

A read-only command-line tool for the person handling an incident. This is a
design. No code exists yet, and none starts until PR 4 merges.

"PR 4" means a pull request in this repository. Written against `main`
`508f6fc`, PR 4 `8a0fe77`, PR 5 `7dbcc82`, PR 6 `0e72d43`, PR 8 `6652c99` and
PR 9 `61abba8`. All of those PRs are unmerged. Check each fact from them again
before you build on it. The runbooks named below arrive with PR 8, in
`docs/runbooks/`.

## Commands

| Command | Question it answers | Reads | Needs |
| --- | --- | --- | --- |
| `ledger head` | Where is the ledger, and is the witness level with it? | R2, B2 | PR 4 |
| `lease show` | Who holds the shell lease and the reconcile lock? | R2 | PR 4 |
| `ledger verify` | Do these entries match the chain and the witness? | R2, B2 | PR 4 |
| `queue depth` | How much print work is waiting, stuck or dead? | Postgres | PR 6 |
| `freeze explain` | Why is publishing blocked, and which runbook applies? | R2, B2, optionally Vercel | PR 4 |

`main` has only in-memory ledger stores, so no command can reach a real ledger
before PR 4.

## Read-only, enforced three times

No command changes anything. It never reconciles, releases, redrives, withdraws
or rolls back.

1. **Credentials that cannot write.** This is the real boundary.
   - R2: an API token with
     [Object Read only](https://developers.cloudflare.com/r2/api/tokens/), scoped
     to the log bucket.
   - B2: an application key for the witness bucket with `listFiles` and
     `readFiles`
     ([capabilities](https://www.backblaze.com/docs/cloud-storage-application-key-capabilities)).
     Backblaze says a bucket-restricted S3 key also needs `listAllBucketNames`.
     This is untested here.
   - Postgres: a role with `SELECT` only.
   - Vercel: its docs show no read-only access token, so the token is opt-in (see
     [freeze explain](#freeze-explain)).
2. **A transport that refuses writes.** Every R2 and B2 store and client is built
   from `readStorageConfig(env)` with one shared `runtime.fetch` that sends only
   `GET`. The S3 client turns any error from `fetch` into "storage unavailable",
   so the guard also records each refused request, and the CLI fails the run if
   the record is not empty.
3. **No call to a function that writes.**

| Never call | Why |
| --- | --- |
| `reconcilePendingDecisions`, `acquireReconcileLock` | Takes a lock, then appends and witnesses entries. |
| `witnessEntry`, `commitHead`, `commitBatch` | Writes Witness B. |
| `recordRestriction`, `proposeGrant`, `commitGrant`, `abortGrant`, `writeAtomicDecision`, `writeBaselineCheckpoint` | Writes Log A. |
| `acquireLease`, `executeForwardPublication`, `recoverOrEmergencyRollback` | Writes the lease and can change production. |
| `PostgresPrintQueue.open` | Installs or migrates the schema, creates queues and a table, alters a table and starts queue maintenance. |
| `redrive`, `claimCallback`, `enqueue`, `schedule`, `cancel` | Changes the queue. |
| `promote`, `rollback` | Changes production. |

## Running it

```sh
npm run build
node dist/cli/main.js <noun> <verb> --env staging|production [--json]
```

**Who and where.** A person, on a machine the owner has approved and that no
agent can reach, as the runbooks already say. `AGENTS.md` rule 2 keeps live
credentials in GitHub Actions protected environments, so this needs the owner's
explicit exception. A workflow in this repository is not an option: the
repository is public, and anyone who can read it can read its Actions logs.

**Settings.** Credentials use `RAPT_OPS_` names, so the CLI never picks up the
runtime's read-write keys by accident.

| Variable | For |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL`, `WITNESS_B_ENDPOINT`, `WITNESS_B_BUCKET`, `WITNESS_B_REGION`, optional `RAPT_STORE_PREFIX` | Storage commands. The same values as the runtime. |
| `RAPT_OPS_R2_ACCESS_KEY_ID`, `RAPT_OPS_R2_SECRET_ACCESS_KEY` | Storage commands |
| `RAPT_OPS_WITNESS_B_ACCESS_KEY_ID`, `RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY` | Storage commands |
| `WAL_AES_GCM_KEY_HEX`, optional `WAL_AES_GCM_KEY_ID` and `WAL_AES_GCM_HISTORICAL_KEYS_JSON` | `--replay` only |
| `RAPT_OPS_DATABASE_URL_STAGING`, `RAPT_OPS_DATABASE_URL_PRODUCTION` | `queue depth`. `--env` picks one. |
| `RAPT_OPS_VERCEL_TOKEN`, `RAPT_OPS_VERCEL_PROJECT_ID` | `freeze explain --vercel` only |

The CLI maps these onto the names `readStorageConfig` expects and sets
`RAPT_ENVIRONMENT` from `--env`. The existing bucket-name check then refuses a
mismatched environment. That function also requires a payload key. Without
`--replay` the CLI passes a random one, made for that run. Nothing needs to
decrypt without `--replay`, and a mistaken decrypt fails authentication.

**Results.**

| Exit | `status` | Meaning |
| --- | --- | --- |
| 0 | `ok` | Every check ran and found nothing. |
| 1 | `finding` | Something a person should look at. |
| 2 | `unknown` | Something could not be checked. |
| 64 | | Wrong usage. |

`finding` comes only from a check that failed on bytes the CLI read, or from an
integrity error on the short list under [ledger verify](#ledger-verify). Every
other error is `unknown`: a missing setting, a refused credential, an outage, an
unexpected storage status (a wrong bucket name looks like this) or a wrong
payload key. These share `RecoveryFailClosedError` with real damage, so the class
alone decides nothing. A finding already made stands: exit 1, with what could not
be checked.

**No ledger is not a healthy ledger.** A wrong bucket or prefix reads as empty.
No storage command says `ok`, `absent` or `no_lease` unless
`log/seq-000000000001.json` exists and, for commands that read B2, the witness
has a head. It says `unknown` and asks you to check the bucket and prefix. A held
lease is still shown, and a log with an empty witness is a finding. A `verify`
range that checks no entry is `unknown` too.

**Output.** Plain text, or one JSON object with `--json`. Only named fields are
printed. Never payloads, environment values, connection strings, bucket names,
provider response bodies or raw `ZodError` text. Output holds operation,
deployment and token identifiers, so keep it inside the team.

## `ledger head`

```
ledger head --env E [--expect SEQ:HASH]
```

Reads the witness head with `witnessB.getHead()`, then lists Log A and reads its
last entry and the entry at the witness sequence. Witness first, because Log A
may move on between the two reads. If Log A is ahead, it reads the witness head
once more and reports only what is still missing.

```
witness  seq 41  epoch 2  2027-01-01T10:00:00.000Z
log A    seq 42  epoch 2  RESTRICT WITHDRAW_COPY
FINDING  1 entry is not witnessed (seq 42)
record   41:<64 hex head_hash>
```

`--expect` takes a saved `record` line. It checks that Log A still has that hash
at that sequence and that the witness head is not older. This is check 1 of
"Before you reconcile" in `witness-fork-or-gap.md`.

Findings: unwitnessed entries, a witness ahead of Log A, a hash mismatch, a
failed `--expect` and an empty witness with a non-empty log. If one store cannot
be read, print what the other returned.

This is a snapshot, not a verification. On B2 `getHead()` reads every witness
version, so it also catches forks, and its cost grows with the ledger.

## `lease show`

```
lease show --env E
```

Reads `locks/shell-mutation.json` and `locks/wal-reconcile.json`. This assumes
the coordinator keeps its lease in the Log A store (the PR 4 design; confirm when
it is wired). The output says so beside every `absent`.

Each lock is `absent`, `released` (with its generation), `held` or `malformed`.

- Shell lease: `holder_id`, `token_id` (a name, not the token),
  `lease_generation`, `acquired_at`, `expires_at` and the intent: `action`,
  `op_id`, `intent_id`, `prev_deployment_id`, `target_deployment_id`,
  `expected_epoch`, `started_at` and `prev_last_alias_request` (type, from, to,
  `requestedAt`, `jobStatus`, or "none"). It always adds: "Expiry is not
  enforced. Waiting does not free this lease."
- Reconcile lock: `holder_id`, `generation`, `expires_at`. An expired one is
  shown as expired, and the next reconcile takes it over.

A finding: a held or malformed shell lease, or a reconcile lock that is malformed
or held and not expired.

## `ledger verify`

```
ledger verify --env E [--from N] [--to M] [--replay]
```

The range defaults to the whole log. `reconstruct()` stops at the first problem.
This keeps going and lists every one (the first 50 in full, then a count).

It reads the witness first, then Log A. The CLI reads witness versions itself,
with the exported `S3Client`: list `witness/` with versions (delete markers come
back as rows), then `GET` each version by ID and check the reply names that
version. `B2WitnessStore` cannot do this, because its first bad version fails the
whole read. A range lists only the sequences from N to M.

| Check | Applies to |
| --- | --- |
| Object key, `seq` and position agree (no gap) | Every entry |
| Passes the schema, `checkIds` and `checkEpoch`, and `entry_hash` recomputes | Every entry |
| `prev_hash` is the previous `entry_hash`, or zeros at 1 | Every entry |
| `epoch` does not go down | Every entry |
| No delete marker, stray key or gap under `witness/` | Witness |
| All versions at a sequence are identical (no fork) | Witness |
| Canonical JSON, a valid record (`WitnessHeadSchema`, safe integers, hex hash), `seq` matches the key | Every witness version |
| The record matches `seq`, `epoch`, `head_hash` and `updated_at` | Every entry |
| The restriction payload has its required field (PR 4's `RestrictPayloadSchemas`) | `RESTRICT` |
| The payload object exists and matches `payload_sha256` | `PROPOSE` |
| One `PROPOSE` and one sequenced decision per `op_id` | Full run |
| Points to its own operation's earlier `PROPOSE`; a `COMMIT`'s epoch is not below it | `COMMIT`, `ABORT` with `ref_seq` |
| The decision object exists, matches `decision_hash`, and agrees on value and reference | `COMMIT`, `ABORT` |
| Every object in `decisions/` parses and matches its key | Full run |

A full run also:

- lists decisions with no sequenced entry as **orphaned**, which is a finding. It
  lists Log A again first, so a write in progress is not flagged. An orphan whose
  `ref_seq` is past the end of Log A is damage (likely truncation).
- calls `witnessB.getHistory()` once and reports what it throws, so the CLI is
  never more lenient than the runtime. This reads the witness twice.

Two cases need a second look before they are reported:

- A witness record past the end of Log A is truncation. List Log A again first. A
  range run probes the next sequence.
- An entry above the witness head is "not witnessed". Read the witness again for
  those sequences and report only the ones still missing.

**Integrity errors.** From the library, only these count as findings:
`Witness B fork`, `Witness B gap`, `Witness B delete marker`, any
`Invalid Witness B ...`, `Missing or hidden Witness B version`, and under
`--replay` also `Invalid proposal payload` and `Invalid baseline checkpoint`.

`--replay` then runs `TwoPhaseLedger.reconstruct()` through the same guarded
stores. It adds what needs the payload key: decryption, payload contents and
baselines. It prints pass or the error name, the counts of withdrawn editions,
withdrawn copies and deleted orders, and the pending and orphaned operation IDs.

The output always says what was not checked: decryption and baselines without
`--replay`; duplicates, orphans and everything outside N to M for a range. A pass
does not show who wrote an entry. After a leaked key, compare with your own
record.

## `queue depth`

```
queue depth --env E [--schema print_queue]
```

`PostgresPrintQueue.stats()` has the right numbers, but the only way to get a
queue object is `open()`, which writes. The CLI connects with `pg`, starts
`BEGIN TRANSACTION READ ONLY` with a statement timeout, and runs the same query.
The query should live in one place: PR 6 or a follow-up exports it from
`src/queue`, and `stats()` uses the export.

The role needs `USAGE` on the schema and `SELECT` on `job` and `vendor_rate`.
Check `--schema` against `^[a-z][a-z0-9_]{0,39}$`, the library's own rule. If
the variable for `--env` is unset, stop without connecting, so `pg` cannot fall
back to its own defaults.

It prints counts only, with no order IDs:

- `pending`, `active`, `retrying`, `dead`, `redriveConflicts`, `stuck`,
  `oldestPendingSeconds`, as `stats()` defines them
- the same work split by vendor and job type
- dead jobs by the `code` in `source_output` (`unknown` when there is none)
- any pause for `prodigi` or `cardly` from `vendor_rate.blocked_until`, with a
  note that `oldestPendingSeconds` reads 0 while a pause holds jobs

Findings: any `dead`, `stuck` or `redriveConflicts`, or `oldestPendingSeconds`
over 3600, which also catches stopped workers. A missing schema or table is
`unknown`, never a row of zeros. Nothing in the database names its environment.

## `freeze explain`

```
freeze explain --env E [--vercel] [--replay] [--expect SEQ:HASH]
```

A "freeze" here means publishing is blocked (the shell lease is held) or the
ledger refuses to proceed. The command gathers the facts the runbooks ask for,
names one verdict and points to the page. It never prints a command that writes.

Reads, in this order:

1. Both locks.
2. The full `ledger verify` walk, plus `--replay` if asked.
3. The proposal and sequenced decision for the lease's `op_id`, taken from the
   entries the walk read, and `getDecision(op_id)`.
4. With `--vercel`, one `getSettlementInfo` call.
5. The shell lease and the decision again. If either changed, the verdict is
   `unclear`: run again.

For a takeover lease (`op_id` starts `rb-op-`), it also shows the decision of the
original operation, with every such prefix removed. That is information only.

A request **matches** the intent when it is newer than `prev_last_alias_request`
and has the same type, `from` and `to`, which is the coordinator's own test.

The first row that fits wins:

| Verdict | When | Says |
| --- | --- | --- |
| `ledger_fail_closed` | The walk or replay finds damage, the witness is empty and Log A is not, or `--expect` fails. Unwitnessed entries, and orphans within the log, are not damage. | `witness-fork-or-gap.md`. Do not reconcile, take over or release. |
| `malformed_lease` | The shell lease does not parse | Do not edit it. Escalate. |
| `no_lease` | The shell lease is not held | No shell lease held. Lists orphans and unwitnessed entries, with "Safe to do" step 5 of `witness-fork-or-gap.md`. |
| `wait` | Acquired under 3 minutes ago (`VERCEL_STALE_JOB_MS`) | The publisher may still be working. Run again. |
| `committed` | A promote lease, and a `COMMIT` decision for its own `op_id` made at or after `started_at` | Witnessed or pending. In `stuck-shell-lease.md`: not activated, "A COMMIT the primary has not activated"; activated with production on the target, manual release. Do not run a takeover only to free the lease. |
| `needs_vercel` | No `--vercel`, or the Vercel read failed (say which) | The request to look for in the console: type, from, to and "newer than" its time. Then `stuck-shell-lease.md`. |
| `job_running` | The last alias request is `pending` or `in-progress`, matching or not | Wait and run again. |
| `stale_epoch` | Promote match succeeded, production is the target, and `expected_epoch` is below the ledger's | `emergency-rollback.md`, "Afterwards". Do not run a takeover. |
| `shell_live_unpublished` | Promote match succeeded and production is the target | `emergency-rollback.md` |
| `promote_failed` | Promote match failed or was skipped and production is unchanged | `stuck-shell-lease.md`, manual release |
| `rollback_done` | Rollback match succeeded and production is the target | `stuck-shell-lease.md`, manual release. Do not run the takeover again. |
| `rollback_failed` | Rollback match failed or was skipped | `emergency-rollback.md` |
| `no_match` | No request matches | `stuck-shell-lease.md`. No code clears this. Freeze and verify by hand. |
| `unclear` | Anything else | Verify by hand. |

A `COMMIT` older than `started_at` means the `op_id` was reused. Say so, and say
that the old `COMMIT` does not count in the `COMMIT` rows or release checks of
`stuck-shell-lease.md`. Warn that PR 4's takeover looks a `COMMIT` up by `op_id`
alone, so it still counts the old one. Then go on to the next rows.

A held or malformed reconcile lock is printed with any verdict, and points to
"The reconcile lock" in `stuck-shell-lease.md`.

It prints the lease's age and epoch, and the last alias request's type, from, to,
`jobStatus` and `requestedAt`, plus the live production deployment. A later
console action, or the publication's own reversion, replaces that request.

It always lists what it did not check: whether the holder process is alive,
whether its token is revoked, whether the primary database activated the
pointer (no adapter for the primary exists in this repository) and, without
`--replay`, decryption and baselines. With a held
lease, it also says that before any write you still need a passing
`reconstruct()` (`--replay`) and a comparison with your last recorded head
(`--expect`).

Exit 0 only for `no_lease` with nothing orphaned or unwitnessed, and no
malformed or unexpired held reconcile lock. If the walk could not finish and
found no ledger damage, print the lock facts and no verdict: exit 1 if a lock is
a finding, else 2.

`--vercel` needs a token that can also promote and roll back. Use one scoped to
this project with a short expiry, and revoke it after. The CLI wraps
`HttpVercelApiClient` in an object that has `getSettlementInfo` and nothing else.
That client sends no team ID, which is untested against a team project.

## Code and tests

```
src/cli/main.ts          arguments (node:util parseArgs), exit code
src/cli/env.ts           settings, guarded stores
src/cli/walk.ts          the ledger checks
src/cli/report.ts        text and JSON, named fields only
src/cli/commands/*.ts    one file per command
tests/cli/*.test.ts
```

Each command takes its readers, clock, database and Vercel reader as arguments,
so tests need no network. Storage tests use the fake S3 in
`tests/storage/fakes.ts` (PR 4). `npm test` already picks up `tests/cli`.

- No command sends a non-`GET` request, and the guard's record stays empty. A
  `PUT` and a `DELETE` handed to the guard never reach the store.
- Ledger fixtures: healthy, unwitnessed tail, a write between the two reads,
  truncation, fork, delete marker, stray witness key, noncanonical record, empty
  witness, wrong prefix, missing, orphaned and duplicate decisions.
- Freeze fixtures: every verdict, a reused `op_id`, a takeover lease whose
  original operation committed, a reversion in flight and a healthy publication
  in progress.
- For each damaged fixture that makes `reconstruct()` throw, a full
  `ledger verify` reports a finding. Any rule only replay checks is named in the
  test.
- `queue depth` on the CI Postgres from PR 6: numbers equal `stats()`, a
  `SELECT`-only role is enough, a missing schema exits 2.
- Marker values in every setting never appear in output, including error paths.

## Needed from outside `src/cli`

The CLI slice owns `src/cli/**` and `tests/cli/**` only.

| Change | Owner | If it does not happen |
| --- | --- | --- |
| Export the stats query from `src/queue` | Lead | Copy it, with the equality test above. |
| Export the request-match test from `src/coordinator/vercel.ts` | Lead | Repeat it in the CLI with a test on the same cases. |
| Export `decode` (PR 9 does) and the witness key format | Lead | Repeat both from exported pieces, with tests. |
| Move `pg` to `dependencies` (PR 6 has it in `devDependencies`), optionally add a `bin` | Lead | `pg` arrives with `pg-boss`; run the file with `node`. |
| Create the read-only keys and database role, and allow where this runs | Owner | The CLI cannot be used on live data. |

## Build order

1. After PR 4 merges: `ledger head`, `lease show`, `ledger verify`,
   `freeze explain`.
2. After PR 6 merges: `queue depth`.

PR 9 adds range reads and signed checkpoints. If it lands: `ledger head` can use
the range reads, and `--replay` should call `audit()` so it stays a full check.
With signed checkpoints it then needs the checkpoint public key and ledger ID,
never the private key.

## Not in the first version

Anything that writes. Deploy workflows, which stay on the Studio. Listing print
jobs by order. Printing ledger payloads.
