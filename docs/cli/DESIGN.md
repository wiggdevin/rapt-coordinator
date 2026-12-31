# Operator CLI design (`rapt-ops`)

A read-only command-line tool for incidents. "PR 5" and similar mean pull
requests in this repository. Written against `main` `ef5476e`, which has PR 4,
PR 5 and PR 6. PR 8 (`c68e703`) and PR 9 (`53e8829`) are unmerged. Everything
here that depends on PR 9 is provisional and is checked again when it merges.
The runbooks named below arrive with PR 8, in `docs/runbooks/`.

## Where it runs

The CLI follows the same rule as everything else, with no exception. It is a
library plus a `bin` that runs in two places only:

1. Locally, against the in-memory fakes or an S3-compatible store on this
   machine. There is no local live mode.
2. Inside a `workflow_dispatch` workflow, in the protected `staging` or
   `production` environment, with read-only storage keys that exist only there.
   The output passes the same evidence scan as the drill results before anyone
   sees it.

The library and the `bin` enforce this before either store client is built.

- Local mode takes its own `RAPT_OPS_LOCAL_*` settings. It refuses to start if
  any live setting is present. The endpoint must be a literal loopback address,
  and redirects are not followed. It also refuses `NODE_USE_ENV_PROXY` and
  `--use-env-proxy`, which would send loopback requests through a proxy.
- `staging` and `production` are refused unless `GITHUB_ACTIONS` is `true` and
  `GITHUB_EVENT_NAME` is `workflow_dispatch`. Anyone can set those in a shell,
  so this is a check against mistakes, not proof of where the CLI runs. The
  boundary is that the keys exist only in the protected environments.

The library also exports `inspect`, which runs a command over stores the caller
has built, as the tests do with the fakes. It builds no client, reads no settings
or keys and applies no target policy.

This repository is public, so **treat every byte of output as public**.

**The first version has no live replay.** In `staging` and `production` the CLI
never holds the payload key and refuses `--replay`. See
[Live replay, later](#live-replay-later).

## Commands

| Command | Question it answers |
| --- | --- |
| `ledger head` | Where is the ledger, and does the witness agree? |
| `ledger verify` | Do these entries match the chain and the witness? |
| `ledger proposals` | Which proposals have no sequenced decision? |
| `ledger pending` | Which decisions, entries and markers are waiting? |
| `ledger checkpoint` | Where is the last baseline checkpoint? |
| `lease show` | Is the shell lease or the reconcile lock held? |
| `freeze explain` | Why is publishing blocked, and which runbook applies? |

```
rapt-ops ledger head [--expect SEQ:HASH]
rapt-ops ledger verify [--from N] [--to M] [--replay]
rapt-ops ledger proposals | pending | checkpoint
rapt-ops lease show
rapt-ops freeze explain [--replay] [--expect SEQ:HASH]
--replay runs only against a local store.
```

All of them read only the two stores. `queue depth` comes later; see
[Later](#later).

## Read-only

1. **Keys that cannot write.** This is the real boundary.
   - R2: a token with
     [Object Read only](https://developers.cloudflare.com/r2/api/tokens/), scoped
     to the log bucket.
   - B2: an application key for the witness bucket with `listFiles` and
     `readFiles`
     ([capabilities](https://www.backblaze.com/docs/cloud-storage-application-key-capabilities)).
     Backblaze says a bucket-restricted S3 key also needs `listAllBucketNames`.
     This is untested here.
2. **A transport that sends only `GET`.** Both stores are built with one guarded
   `fetch`.
3. **Read interfaces only.** Commands get Log A `get` and `list`, and Witness B
   `getHistory` and `getHead`. The other methods refuse.

Every refused write is counted where it is refused, and a run with a count above
zero fails (`write_refused`), even if some caller caught the exception.

Each run builds fresh stores and a fresh ledger. The wrappers leave out the
optional listing, cache import, export and reset methods, so nothing is cached
between runs and replay imports no cached copy.

The CLI never reconciles, releases, takes over, withdraws, promotes or rolls
back, and never calls Vercel. Vercel has no read-only token, and the workflow
holds storage keys only.

## Settings

The target comes from the environment. There is no flag for it.

### `staging` and `production`

| Variable | For |
| --- | --- |
| `RAPT_ENVIRONMENT` | `staging` or `production` |
| `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_WAL` | Log A |
| `WITNESS_B_ENDPOINT`, `WITNESS_B_BUCKET`, `WITNESS_B_REGION` | Witness B |
| `RAPT_STORE_PREFIX` | The runtime's exact prefix. It must be present |
| `RAPT_OPS_PREFIX_IS_ROOT` | `true` exactly when the prefix is empty |
| `RAPT_OPS_R2_ACCESS_KEY_ID`, `RAPT_OPS_R2_SECRET_ACCESS_KEY` | Read-only Log A key |
| `RAPT_OPS_WITNESS_B_ACCESS_KEY_ID`, `RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY` | Read-only Witness B key |
| `RAPT_OPS_LEDGER_ANCHOR` | A head recorded earlier, `SEQ:HASH` |
| `WAL_CHECKPOINT_LEDGER_ID`, `WAL_CHECKPOINT_PUBLIC_KEY_PEM` | The runtime's ledger ID and public checkpoint key |

The last two are public values. PR 9 makes `readStorageConfig()` require them
outside `local`, so once it merges no command starts without them. Before that
they are ignored. The CLI passes them on and never prints them.
`WAL_CHECKPOINT_PRIVATE_KEY_PEM`, the signing key, is refused.

The CLI builds a fresh settings object from these names and nothing else, and
maps the four `RAPT_OPS_*` credentials to the names `readStorageConfig()` reads,
in memory only. It never falls back to the runtime's read-write names or to the
rest of the environment. `readStorageConfig()` checks the form of each value and
that both bucket names match the environment, before the first request. It also
requires a payload key, so it gets a random one that can decrypt nothing. A
payload key setting that is present is refused.

A workflow turns an unset variable into an empty string. So an empty prefix has
to be said twice, with `RAPT_OPS_PREFIX_IS_ROOT`.

**The anchor shows which ledger was reached.** A wrong prefix can select another
healthy ledger, and entry 1 alone does not tell them apart. Before anything else
the CLI reads the entry at the anchor's `SEQ` and compares its hash.

- It matches: the command runs.
- It is missing or different: finding `target_anchor_mismatch`, and nothing else
  is read.
- Both stores are empty: unknown `no_ledger` and `target_unverified`, and the
  command does not run.
- It cannot be read, or no anchor is set: unknown `target_unverified`. The
  command runs, but nothing comes out `ok` and `freeze explain` gives no
  all-clear.

Set it from the `record` line of `ledger head`, taken from a run you trust, and
refresh it after releases. A copy of the ledger made after the anchor looks the
same.

### `local`

`RAPT_ENVIRONMENT=local`, `RAPT_OPS_LOCAL_ENDPOINT`,
`RAPT_OPS_LOCAL_LOG_BUCKET`, `RAPT_OPS_LOCAL_WITNESS_BUCKET`, a key pair for
each (`RAPT_OPS_LOCAL_LOG_ACCESS_KEY_ID`,
`RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY`,
`RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID`,
`RAPT_OPS_LOCAL_WITNESS_SECRET_ACCESS_KEY`), and optionally
`RAPT_OPS_LOCAL_REGION` and `RAPT_OPS_LOCAL_PREFIX`. For `--replay`:
`RAPT_OPS_LOCAL_WAL_KEY_HEX` and optionally `RAPT_OPS_LOCAL_WAL_KEY_ID` and
`RAPT_OPS_LOCAL_WAL_HISTORICAL_KEYS_JSON`. Local mode takes no checkpoint
setting. A local store is read with the
`staging` cipher context.

## Output

One JSON object on stdout, on every exit path. It has `tool`, `command`,
`environment`, `status`, `exit_code`, `data`, `findings`, `unknowns`,
`unchecked` and `summary`. The `summary` is a few short lines for a person, also
written to stderr. It is inside the JSON so the evidence scan covers it.

| Exit | `status` | Meaning |
| --- | --- | --- |
| 0 | `ok` | Every check ran and found nothing. |
| 1 | `finding` | Something a person should look at, including every integrity failure. |
| 2 | `unknown` | Something could not be checked. |
| 64 | `usage` | Wrong usage or settings. |

A finding comes from a check that failed on bytes the CLI read, or from a known
integrity error. An outage, a refused key or a wrong payload key is `unknown`.
These share `RecoveryFailClosedError` with real damage, so the class alone
decides nothing. A finding already made stands: exit 1.

**No ledger is not a healthy ledger.** With an empty log and an empty witness
the answer is `unknown` (`no_ledger`), with or without an anchor.

### A closed list of values

Every value in the output is one of these, and nothing else:

- a fixed word from the source tree: command, environment, status, finding,
  unknown, verdict, action, entry kind, operation type, decision and state
- a safe integer or a boolean
- a timestamp, parsed and written again in one form, between 2000 and 2100.
  Anything else prints as `null`
- an entry hash that was recomputed and matched the witness, in `record` only

So the CLI never serializes an input, a stored object, an exception, a provider
response or an ETag. In particular it never prints:

- object keys, which carry operation IDs
- any identifier a caller chose: operation, edition, copy, order, approval,
  intent, holder or token IDs. Hashing them is not enough, because order numbers
  are guessable
- **deployment IDs, the previous alias request, or any part of either.** The
  contract accepts any non-empty string there, so a `dpl_` prefix proves nothing.
  The output says what kind of request to look for and after what time, and the
  operator compares the IDs with the lease privately
- payloads, settings, bucket names, prefixes, error messages, rejected arguments
  or the value given to `--expect`. An unknown command or option gets the usage
  text, with nothing echoed. `--from` and `--to` appear only as the bounds of a
  range that holds something, as safe integers

A stray error outside a command prints a fixed `internal_error` report. Entries
are named by sequence number. Every list stops at 50 rows and gives the total.

## The checks

Every `ledger` command except `head` (and `verify` with a range), and
`freeze explain`, walks the whole ledger, so each of them exits non-zero on any
integrity failure in the entries, decisions, payload digests and witness that can
be seen without the payload key. The walk reports
every bad entry. `reconstruct()` stops at the first.

**`ok` does not mean `reconstruct()` passes.** Payloads are not decrypted
without replay, so an invalid baseline, or a payload sealed with another key,
passes. `ledger verify` and a `no_lease` answer say this in their summary.

The witness comes first, from `witnessB.getHistory()`, which verifies forks,
gaps, delete markers and record form. It stops at the first witness problem, and
then the log is still checked on its own.

| Check | Applies to |
| --- | --- |
| Object key, `seq` and position agree, with no gap | Every entry |
| Passes `LogAEntrySchema`, `checkIds` and `checkEpoch`, and `entry_hash` recomputes | Every entry |
| Passes its operation's `RestrictPayloadSchemas` | `RESTRICT` only |
| `prev_hash` is the previous `entry_hash`, or zeros at 1 | Every entry |
| `epoch` does not go down | Every entry |
| The witness record matches `seq`, `epoch`, `head_hash` and `updated_at` | Every witnessed entry |
| The witness is not longer than the log | The whole ledger |
| The payload object exists and matches `payload_sha256` | `PROPOSE` |
| Points to its own operation's earlier `PROPOSE`, and a `COMMIT`'s epoch is not below it | `COMMIT`, `ABORT` with `ref_seq` |
| The decision object exists, matches `decision_hash`, and agrees on value and reference | `COMMIT`, `ABORT` |
| At most one `PROPOSE` and one sequenced decision per operation | Full run |
| Every object in `decisions/` parses and matches its key | Full run |

An open proposal is valid, and so is an `ABORT` that names only an intent.

A full run also reports a decision object with no sequenced entry (**orphaned**),
an entry above the witness head (**not witnessed**) and an empty witness under a
non-empty log. An orphaned `COMMIT` whose proposal the witness does not hold is
damage (`decision_unwitnessed_proposal`), because reconcile refuses it. Before it reports either of the first two, it waits five seconds
and reads again, so a write in progress is not flagged. What is still there is
printed with a note that a slower write can look like this.

**Two listings are not one snapshot.** When the second look differs from the
first (the witness or the log grew), the command waits and checks once more. A
second check that read everything replaces the first, except that a read that
failed and damage already seen still stand: only work in progress (an
unwitnessed entry, an orphaned decision) can go away. A second check that did
not read everything cannot take back what the first one found, and no list from
the first is then shown as complete. If the records still move, the result is
`unknown` (`changed_during_check`), and `freeze explain` says `unclear`. A write
can still land between any two reads.

`--from` and `--to` limit the entry checks. A range run still needs entry 1 and
the entry below the range, and reports a gap without them. Duplicates, orphans
and everything else outside the range are then listed as unchecked. A range that
checks no entry is `unknown`.

**The audit fence.** PR 9 leaves `audit/fence.json` when a check has failed, and
publishes nothing until a full `audit()` passes. Every command reads it before it
runs and reports `audit_fence_present`, so `freeze explain` says
`ledger_fail_closed`. A fence that cannot be read is `unknown`. Before PR 9 the
object never exists.

A replay of a ledger with signed checkpoints cannot load them, because the CLI
takes no checkpoint key for it. That is `unknown` (`replay_signed_checkpoint`),
not damage. Signed checkpoint segments count as baselines: no command checks
them, so a lost or altered segment passes here and is only found by the
runtime.

`--replay` (local only) then runs `TwoPhaseLedger.reconstruct()` on the same
read-only wrappers. It adds decryption, payload contents and baselines, and
prints counts only. A write that lands between its own reads can fail it on a
healthy ledger, so a failure is reported only if a second try, five seconds
later, fails too.

A pass does not show who wrote an entry. After a leaked key, compare with your
own record.

### When something cannot be read

- One object that cannot be read does not stop the run. It is `unknown`, with a
  sequence number for an entry or a payload. After 20 such failures the rest are
  not tried (`reads_abandoned`). A listing that fails stops the walk, and the
  output says so. `freeze explain` still reports the locks.
- What depends on an entry that is lost, unusable or unread is not guessed.
  Orphaned decisions, open proposals, the latest baseline and the lease's
  operation come out as `null`, "not checked". So does anything that needs a
  witness that could not be read, including how far behind it is.
- An object whose bytes are not text is a finding for that object. One that is
  too large is `unknown`.
- A log shorter than the witness is reported before any entry is read.

### Read budget

One run, both stores, every retry, second look and replay pass together:

| Limit | Value |
| --- | --- |
| `GET` attempts, listing pages included | 100,000 |
| Listing pages | 2,000 |
| Response bytes | 512 MiB |
| Requests in flight | 16 |
| Time from the first request | 15 minutes |

When one runs out no new request starts, the report carries
`read_budget_requests`, `_pages`, `_bytes` or `_time` as an unknown, and findings
already made stand. A list that was not completed is `null`, never a partial list shown
as complete. The limits are tested with each one set low, at every request count
on a small ledger, and against a ledger of several hundred entries.

The witness costs one `GET` per record, so the request limit is what a very long
ledger reaches first. PR 9 (provisional) bounds that cost.

## Each command

**`ledger head`** reads the witness history, then the log listing, the last
entry, entry 1 and the entry at the witness sequence. It prints both heads, how
far apart they are, and a `record` line, `SEQ:HASH`, only when the entry at the
witness head was read, recomputes and matches the witness. `--expect` takes a
saved `record` line and fails unless the log still has that hash there and the
witness is not older. That is check 1 of "Before you reconcile" in
`witness-fork-or-gap.md`. It checks only those entries, and says so.

**`ledger verify`** prints the range (`null` when it holds nothing), the log and
witness lengths, the number of entries checked and the findings.

**`ledger proposals`** lists each `PROPOSE` with no sequenced decision: `seq`,
`epoch`, operation type, time, whether it is witnessed and the value of its
decision object if there is one. An open proposal is normal during a
publication, so it is not a finding.

**`ledger pending`** lists orphaned decisions (value, `ref_seq`, time), entries
that are not witnessed, and counts `pending/` markers without naming them. PR 9
writes the markers (provisional). A marker is a candidate, not proof of a
pending decision.

**`ledger checkpoint`** reports witnessed metadata only: the latest committed
`BASELINE_CHECKPOINT`'s proposal and commit sequences, its commit time and the
entries since. For each cache bundle under `checkpoints/` it checks that the
sequence and hash in the file name match a `COMMIT` of a baseline in the log.
**What a baseline covers and what a bundle contains are inside encrypted bytes,
and are listed as unchecked.** If a bundle's entry was not read, the count of
inconsistent bundles is `null`, not zero. The bundles are listed before the
walk, so one written during the run is not taken for a lost one.

**`lease show`** reports each lock as `absent`, `released`, `held`, `malformed`
or `unread`. For a held shell lease: generation, acquired and expiry times, age,
action, whether it is a takeover, `expected_epoch`, `started_at` and whether a
previous alias request was recorded. It always adds that expiry is not enforced,
so waiting does not free the lease. A held or malformed shell lease is a finding,
and so is a reconcile lock that is malformed or held and unexpired. It does not
walk the ledger, so it works when the witness does not. It reads entry 1, so an
empty target is not reported as "no lease". Only the anchor catches another
ledger.

## `freeze explain`

It reads both locks and walks the ledger. Then, for the operation the lease
names (and for a takeover also the operation it took over), it reads the
decision object again, and reads the locks again.

**Any recorded `COMMIT` blocks rollback and lease release.** It looks in the
operation's decision object, its sequenced decision and every orphaned or
unwitnessed `COMMIT` in the ledger. No `COMMIT` is ever set aside because of its
time, and a waiting `COMMIT` counts whether or not a lease is held: a hand
rollback needs no lease. The first row that fits wins:

| Verdict | When | Says |
| --- | --- | --- |
| `ledger_fail_closed` | Damage, or `--expect` fails. Unwitnessed entries and orphans are not damage | `witness-fork-or-gap.md`. Do not reconcile, take over, roll back or release. |
| `unclear` | The lease, a decision, the log or the witness changed during the run; the operation's records disagree; or its decision is older than the lease | Do not roll back or release. Run again, then escalate. |
| `commit_pending_witness` | Any `COMMIT` in the ledger is unsequenced or unwitnessed, or the operation's own has no witnessed entry although every place was read | Do not roll back or release. "Before you reconcile" in `witness-fork-or-gap.md`. |
| `commit_requires_primary_confirmation` | The operation's `COMMIT` is witnessed | Do not roll back or release until the primary pointer and the approval are confirmed. `stuck-shell-lease.md`. |
| no verdict | Something could not be read or checked, including an unverified target | Do not roll back or release on this result. The lock facts, and the `COMMIT` warning if one was seen. |
| `malformed_lease` | The shell lease does not parse | Do not edit it. Escalate. |
| `no_lease` | No shell lease is held | That alone never shows a publication is safe to undo. Lists what is waiting to be reconciled. |
| `wait` | Acquired under 3 minutes ago | The publisher may still be working. Run again. |
| `check_console` | Any other held lease, and every place a `COMMIT` could be was read | The request to look for, then the rows below. |

Under any other verdict, a `COMMIT` that was seen still gets a line saying not
to roll back or release, also when the walk could not say which entry it belongs
to, and for a `COMMIT` entry the witness is not known to hold.
`waiting.commits` is `null` unless both lists behind it are complete.

**The CLI cannot prove that the primary database activated the pointer, or what
Vercel did.** It says so for every held lease, also after a passing replay.

`check_console` prints the request's type, the lease intent's `started_at` and
whether an earlier alias request was recorded. The coordinator matches a request
newer than that earlier one, whose time is part of the request object and is not
printed. The operator compares that time and the deployment IDs with the lease
privately.

The rows only say which page applies. PR 8 has no protected workflow for any of
them yet and allows nothing by hand, so the output starts them with: keep
production and publishing frozen, escalate, and change nothing by hand.

| In the Vercel console | Go to |
| --- | --- |
| Matching promote still pending | Wait and run again. |
| Matching promote succeeded | Check that production points to the intended deployment, then `emergency-rollback.md`. If `expected_epoch` is below the ledger's, do not run the takeover: keep frozen and escalate. |
| Matching promote failed or was skipped, production unchanged | `stuck-shell-lease.md`. The `ABORT` is sealed and verified before any release. |
| Matching rollback still pending | Wait and run again. |
| Matching rollback succeeded | Check that production points to the intended deployment, then `stuck-shell-lease.md`, manual release. Do not run the takeover again. |
| Matching rollback failed or was skipped | `emergency-rollback.md`, once production is confirmed unchanged |
| No matching request | `stuck-shell-lease.md`. No code clears this. Keep the locks. |

**A publication that rolled itself back.** When its checks fail after the
promote, the publisher seals an `ABORT` and rolls the shell back itself. If that
rollback does not succeed it keeps the `PROMOTE` lease. Once the rollback has
reached Vercel it is the last alias request, so nothing can settle that lease.
So for a promote lease with an `ABORT`, the output says to look first for a
rollback from the target to the previous deployment:

| That rollback | Do |
| --- | --- |
| Still pending | Wait and run again. |
| Succeeded, failed or was skipped | Keep the locks for human verification (`stuck-shell-lease.md`). No takeover and no release. |
| Not there | Take the matching promote row above. |

A decision older than `started_at` means the operation ID may have been used
before. That is a conflict to escalate, never a reason to ignore the decision.
The decision object's `decided_at` says when it was made; the entry's time counts
only when there is no object.

It always lists what it did not check: the holder process, its token, the
primary database, Vercel and, without a passing replay, payloads and baselines.
With a held lease the summary also says to run again with `--expect` before any
write, and that without replay this is not the inspection "Before you reconcile"
asks for.

Exit 0 only for `no_lease` with nothing orphaned or unwitnessed and no malformed
or unexpired held reconcile lock.

## Against the runbooks

PR 8's `README.md`, under "Inspecting the ledger", lists what a live inspection
must do.

| The runbooks ask | This version |
| --- | --- |
| A protected environment, read-only keys, no writes | Met. |
| Verify the ledger and both destinations | The settings are checked and the anchor checks Log A. Witness B is checked against the log, so an empty or foreign one shows as findings. `lease show` does not read it. |
| Any failed witness read fails the inspection | Met, also when a later read in the same run works. |
| `reconstruct()` with the production cipher | **Not met.** The Lead ruled that this version never holds the payload key. |
| A full `audit()` of a signed ledger, after PR 9 | Not in this version. |
| Report a lock only after validating it | Met. |
| Report both heights, pending commits and orphaned decisions | Met from the entries and decision objects, without replay. |
| Compare each withdrawal and deletion | **Not met.** It needs payloads. |
| No payload, object body or identifier in the output | Met. |
| Exit non-zero if anything could not be checked | Met for anything the CLI tries to read. What it never checks is listed in `unchecked` and does not change the exit code. |
| Save the witness head | `ledger head` prints the `record` line. |

**So a run of this CLI is not the inspection that "Before you reconcile" asks
for, and `ok` does not open the way to any write.** PR 8 should say so where it
points here.

## Live replay, later

Turning on `--replay` in `staging` or `production` is a separate step with its
own review. It needs at least:

- a decision on whether the payload key, its label and the historical keys may
  be given to this workflow at all;
- an evidence scan that covers them. PR 5's scan knows `WAL_AES_GCM_KEY_HEX`
  only, and matches whole values, so it would not find one historical key inside
  its JSON setting;
- tests that replay output carries counts and fixed words only.

Until then the CLI refuses the setting and the option.

## The workflow file

The file is the Lead's. It needs this shape:

```yaml
name: Operator CLI
on:
  workflow_dispatch:
    inputs:
      target: { type: choice, required: true, options: [staging, production] }
      command:
        type: choice
        required: true
        options: [ledger head, ledger verify, ledger proposals, ledger pending,
                  ledger checkpoint, lease show, freeze explain]
      from: { type: string, required: false }
      to: { type: string, required: false }
      expect: { type: string, required: false }
permissions:
  contents: read
concurrency:
  group: operator-cli-${{ inputs.target }}
  cancel-in-progress: false
jobs:
  ops:
    if: github.ref == 'refs/heads/main'
    environment: ${{ inputs.target }}
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0
        with: { persist-credentials: false }
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with: { node-version: 22.18.0, package-manager-cache: false }
      - run: npm ci --ignore-scripts
      - run: npm run build
      - id: cli
        env:
          TARGET: ${{ inputs.target }}
          RAPT_ENVIRONMENT: ${{ vars.RAPT_ENVIRONMENT }}
          RAPT_STORE_PREFIX: ${{ vars.RAPT_STORE_PREFIX }}
          RAPT_OPS_PREFIX_IS_ROOT: ${{ vars.RAPT_OPS_PREFIX_IS_ROOT }}
          RAPT_OPS_LEDGER_ANCHOR: ${{ vars.RAPT_OPS_LEDGER_ANCHOR }}
          WAL_CHECKPOINT_LEDGER_ID: ${{ vars.WAL_CHECKPOINT_LEDGER_ID }}
          WAL_CHECKPOINT_PUBLIC_KEY_PEM: ${{ vars.WAL_CHECKPOINT_PUBLIC_KEY_PEM }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          R2_BUCKET_WAL: ${{ secrets.R2_BUCKET_WAL }}
          WITNESS_B_ENDPOINT: ${{ secrets.WITNESS_B_ENDPOINT }}
          WITNESS_B_BUCKET: ${{ secrets.WITNESS_B_BUCKET }}
          WITNESS_B_REGION: ${{ secrets.WITNESS_B_REGION }}
          RAPT_OPS_R2_ACCESS_KEY_ID: ${{ secrets.RAPT_OPS_R2_ACCESS_KEY_ID }}
          RAPT_OPS_R2_SECRET_ACCESS_KEY: ${{ secrets.RAPT_OPS_R2_SECRET_ACCESS_KEY }}
          RAPT_OPS_WITNESS_B_ACCESS_KEY_ID: ${{ secrets.RAPT_OPS_WITNESS_B_ACCESS_KEY_ID }}
          RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY: ${{ secrets.RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY }}
        run: |
          [[ "$RAPT_ENVIRONMENT" == "$TARGET" ]]
          # Read from the event file, so an unchecked value is never in a step's logged environment.
          input() { jq -r --arg name "$1" '.inputs[$name] // ""' "$GITHUB_EVENT_PATH"; }
          command=$(input command) from=$(input from) to=$(input to) expected=$(input expect)
          [[ -z "$from" || "$from" =~ ^[1-9][0-9]{0,14}$ ]]
          [[ -z "$to" || "$to" =~ ^[1-9][0-9]{0,14}$ ]]
          [[ -z "$expected" || "$expected" =~ ^[1-9][0-9]{0,14}:[a-f0-9]{64}$ ]]
          read -r -a args <<< "$command"
          if [[ -n "$from" ]]; then args+=(--from "$from"); fi
          if [[ -n "$to" ]]; then args+=(--to "$to"); fi
          if [[ -n "$expected" ]]; then args+=(--expect "$expected"); fi
          mkdir -p "$RUNNER_TEMP/results"
          code=0
          node dist/cli/bin.js "${args[@]}" > "$RUNNER_TEMP/results/summary.json" 2>/dev/null || code=$?
          echo "code=$code" >> "$GITHUB_OUTPUT"
      - id: scan
        env: # the same values, under the names the scan knows
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          R2_BUCKET_WAL: ${{ secrets.R2_BUCKET_WAL }}
          WITNESS_B_ENDPOINT: ${{ secrets.WITNESS_B_ENDPOINT }}
          WITNESS_B_BUCKET: ${{ secrets.WITNESS_B_BUCKET }}
          WITNESS_B_REGION: ${{ secrets.WITNESS_B_REGION }}
          R2_ACCESS_KEY_ID: ${{ secrets.RAPT_OPS_R2_ACCESS_KEY_ID }}
          R2_SECRET_ACCESS_KEY: ${{ secrets.RAPT_OPS_R2_SECRET_ACCESS_KEY }}
          WITNESS_B_ACCESS_KEY_ID: ${{ secrets.RAPT_OPS_WITNESS_B_ACCESS_KEY_ID }}
          WITNESS_B_SECRET_ACCESS_KEY: ${{ secrets.RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY }}
        run: node docs/ops/staging-guard.mjs scan
      - run: jq -r '.summary[]' "$RUNNER_TEMP/results/summary.json" >> "$GITHUB_STEP_SUMMARY"
      - uses: actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f # v6.0.0
        with:
          name: operator-cli-${{ github.run_id }}-${{ github.run_attempt }}
          path: ${{ runner.temp }}/results/summary.json
          retention-days: 14
      - env:
          CODE: ${{ steps.cli.outputs.code }}
        run: exit "$CODE"
```

Rules for it:

- No input is interpolated into a script.
- Nothing from the CLI is printed before the scan passes.
- The scan (`docs/ops/staging-guard.mjs`) reads `$RUNNER_TEMP/results` and
  requires `summary.json`, so the CLI's file takes that name. It looks only for
  the settings it lists, such as `R2_ACCESS_KEY_ID`, so the scan step must pass
  the `RAPT_OPS_*` credentials under those names. Without that the scan would
  check nothing secret. It does not look for the prefix, which the CLI never
  prints.
- Give both environments a required reviewer, a `main`-only deployment rule and
  their own read-only keys.

## Code and tests

```
src/cli/bin.ts        the executable
src/cli/index.ts      the library entry
src/cli/*.ts          settings, budget, guards, walk, report, commands
tests/cli/*.test.ts   in-memory fakes only
```

Tests run each command through the real storage adapters over a fake `fetch`, on
healthy and damaged ledgers. They assert only `GET` requests and unchanged
objects and versions; put markers in identifiers, deployment fields, timestamps,
settings, arguments and provider responses and require that none reaches the
output; run the executable itself; and cover each way a `COMMIT` can exist, every
budget limit and another ledger behind a wrong setting.

## Needed from outside `src/cli`

| Change | Owner | Until then |
| --- | --- | --- |
| The workflow file above | Lead | The CLI runs only locally. |
| `bin` and a `./cli` export in `package.json` | Lead | Run `node dist/cli/bin.js`. |
| The prefix and anchor variables in both environments | Lead | Live runs are refused without a prefix, and unverified without an anchor. |
| The checkpoint ledger ID and public key variables in both environments | Lead | Once PR 9 merges, no live command starts without them. |
| Read-only keys in both environments | Owner | The workflow cannot run. |

## Later

- `queue depth`: counts only, in a read-only transaction with statement and lock
  timeouts. It must not call `PostgresPrintQueue.open`, which writes. It needs a
  database role with `SELECT` only in the same environments, which the Lead has
  not ruled on.
- After PR 9 (provisional): range reads for `ledger head`. Loading a signed
  checkpoint needs the payload cipher as well as the public key and ledger ID
  (never the signing key), so in `staging` and `production` that waits for the
  live replay review, and before it `ledger checkpoint` can add only unencrypted
  checkpoint metadata. `audit()` is not a drop-in for `reconstruct()`: in signed
  mode it writes its fence object, which the read-only wrappers refuse.
- Live replay, as above.
- Not planned: anything that writes, deploy workflows and printing payloads.
