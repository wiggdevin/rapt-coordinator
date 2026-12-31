# Operator CLI design (`rapt-ops`)

A read-only command-line tool for incidents. "PR 4" and similar mean pull
requests in this repository. Written against `main` `99f9321`, which has PR 4 and
PR 6. PR 5 (`b52a8d2`), PR 8 (`6652c99`) and PR 9 (`61abba8`) are unmerged, so
check each fact from them again after they land. The runbooks named below arrive
with PR 8, in `docs/runbooks/`.

## Where it runs

The Lead has ruled. The CLI never runs with live keys on a person's machine, and
`AGENTS.md` rule 2 stands unchanged. It is a library plus a `bin` that runs in
two places only:

1. Locally, against the in-memory fakes or a local S3-compatible store.
2. Inside a `workflow_dispatch` workflow, in the protected `staging` or
   `production` environment, with read-only storage keys that exist only there.
   The output passes the same evidence scan as the drill results before anyone
   sees it.

This repository is public, so **treat every byte of output as public**.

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
```

All of them read only the two stores. `queue depth` comes later; see
[Later](#later).

## Read-only, enforced three times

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
   `fetch`. The S3 client reports any `fetch` error as "storage unavailable", so
   the guard also records what it refused, and a run with a refusal fails.
3. **No write calls.** Commands get wrappers around both stores whose writes
   throw.

The CLI never reconciles, releases, takes over, withdraws, promotes or rolls
back, and never calls Vercel. Vercel has no read-only token, and the workflow
holds storage keys only.

## Settings

The target comes from the environment. There is no flag for it.

| Variable | For |
| --- | --- |
| `RAPT_ENVIRONMENT` | `staging`, `production` or `local` |
| `R2_BUCKET_WAL`, `WITNESS_B_BUCKET` | The buckets |
| `CLOUDFLARE_ACCOUNT_ID`, `WITNESS_B_ENDPOINT`, `WITNESS_B_REGION` | The runtime's targets, for `staging` and `production` |
| `RAPT_STORE_PREFIX` | Optional, as in the runtime |
| `RAPT_OPS_R2_ACCESS_KEY_ID`, `RAPT_OPS_R2_SECRET_ACCESS_KEY` | Read-only Log A key |
| `RAPT_OPS_WITNESS_B_ACCESS_KEY_ID`, `RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY` | Read-only Witness B key |
| `RAPT_OPS_LOCAL_ENDPOINT`, optional `RAPT_OPS_LOCAL_REGION` | `local` only. A loopback address |
| `WAL_AES_GCM_KEY_HEX`, optional `WAL_AES_GCM_KEY_ID` and `WAL_AES_GCM_HISTORICAL_KEYS_JSON` | `--replay` only |

The credentials have their own names, so the CLI never picks up the runtime's
read-write keys. For `staging` and `production` it reuses `readStorageConfig`,
whose bucket-name check refuses a mismatched environment. Without `--replay` it
passes a random payload key, so it cannot decrypt anything. A `local` store is
read with the `staging` cipher context, and its keys are parsed as the runtime
parses them.

The `bin` refuses `staging` and `production` unless `GITHUB_ACTIONS` is `true`
and `GITHUB_EVENT_NAME` is `workflow_dispatch`. That stops a mistake. It is not a
security boundary; the keys are.

## Output

One JSON object on stdout. It has `tool`, `command`, `environment`, `status`,
`exit_code`, `data`, `findings`, `unknowns`, `unchecked` and `summary`. The
`summary` is a few short lines for a person, also written to stderr. It is inside
the JSON so the evidence scan covers it.

| Exit | `status` | Meaning |
| --- | --- | --- |
| 0 | `ok` | Every check ran and found nothing. |
| 1 | `finding` | Something a person should look at, including every integrity failure. |
| 2 | `unknown` | Something could not be checked. |
| 64 | `usage` | Wrong usage or settings. |

A finding comes from a check that failed on bytes the CLI read, or from a known
integrity error. An outage, a refused key, a wrong bucket or a wrong payload key
is `unknown`. These share `RecoveryFailClosedError` with real damage, so the
class alone decides nothing. A finding already made stands: exit 1.

**No ledger is not a healthy ledger.** A wrong bucket or prefix reads as empty.
No command says `ok` unless entry 1 exists. With an empty log and an empty
witness the answer is `unknown`.

### Never printed

- Object keys. `decisions/` and `payloads/` keys contain the operation ID.
- Any identifier a caller chose: operation, edition, copy, order, approval,
  intent, holder and token IDs. A caller may put a customer or order number in
  any of them. Hashing them is not enough, because order numbers are guessable.
- Payloads, settings, bucket names, provider responses and error messages.

Entries are named by sequence number. A Vercel deployment ID is printed only when
it looks like one (`dpl_…`). Every list stops at 50 rows and gives the total.

## The checks

Every `ledger` command except `head` (and `verify` with a range), and
`freeze explain`, walks the whole ledger first, so each of them exits non-zero on
any integrity failure. The walk reports every bad entry. `reconstruct()` stops at
the first.

The witness comes first, from `witnessB.getHistory()`, which verifies forks,
gaps, delete markers and record form. It stops at the first witness problem, and
then the log is still checked on its own.

| Check | Applies to |
| --- | --- |
| Object key, `seq` and position agree, with no gap | Every entry |
| Passes the schema, `checkIds`, `checkEpoch` and `RestrictPayloadSchemas`, and `entry_hash` recomputes | Every entry |
| `prev_hash` is the previous `entry_hash`, or zeros at 1 | Every entry |
| `epoch` does not go down | Every entry |
| The witness record matches `seq`, `epoch`, `head_hash` and `updated_at` | Every witnessed entry |
| The witness is not longer than the log | The whole ledger |
| The payload object exists and matches `payload_sha256` | `PROPOSE` |
| Points to its own operation's earlier `PROPOSE`, and a `COMMIT`'s epoch is not below it | `COMMIT`, `ABORT` with `ref_seq` |
| The decision object exists, matches `decision_hash`, and agrees on value and reference | `COMMIT`, `ABORT` |
| One `PROPOSE` and one sequenced decision per operation | Full run |
| Every object in `decisions/` parses and matches its key | Full run |

A full run also reports a decision object with no sequenced entry (**orphaned**),
an entry above the witness head (**not witnessed**) and an empty witness under a
non-empty log. Decisions are listed before the log. Before the CLI reports either
of the first two, it waits five seconds and reads again, so a write in progress
is not flagged. What is still there is printed with a note that a slower write
can look like this.

`--from` and `--to` limit the entry checks. A range run still needs entry 1 and
the entry below the range, and reports a gap without them. Duplicates, orphans
and everything else outside the range are then listed as unchecked. A range that
checks no entry is `unknown`.

`--replay` then runs `TwoPhaseLedger.reconstruct()` on the same guarded stores.
It adds decryption, payload contents and baselines, and prints counts only. A
write that lands between its own reads can fail it on a healthy ledger, so a
failure is reported only if a second try, five seconds later, fails too.

A pass does not show who wrote an entry. After a leaked key, compare with your
own record.

### When something cannot be read

- One object that cannot be read does not stop the run. It is `unknown`, with a
  sequence number for an entry or a payload. After 20 such failures the rest are
  not tried (`reads_abandoned`). A listing that fails does stop the run, and the
  output says so.
- What depends on an entry that is lost, unusable or unread is not guessed.
  Orphaned decisions, open proposals, the latest baseline and the lease's
  operation come out as `null`, "not checked". So does anything that needs a
  witness that could not be read, including how far behind it is.
- An object whose bytes are not text is a finding for that object. One that is
  too large is `unknown`.
- A log shorter than the witness is reported before any entry is read.

## Each command

**`ledger head`** reads the witness history, then the log listing, the last entry
and the entry at the witness sequence. It prints both heads, how far apart they
are, and a `record` line, `SEQ:HASH`. `--expect` takes a saved `record` line and
fails unless the log still has that hash there and the witness is not older. That
is check 1 of "Before you reconcile" in `witness-fork-or-gap.md`. It checks only
those entries, and says so.

**`ledger proposals`** lists each `PROPOSE` with no sequenced decision: `seq`,
`epoch`, operation type, time, whether it is witnessed and whether a decision
object exists. An open proposal is normal during a publication, so it is not a
finding by itself.

**`ledger pending`** lists orphaned decisions (value, `ref_seq`, time), entries
that are not witnessed, and `pending/` markers. PR 9 writes the markers; before
it there are none. Markers are counted, never named.

**`ledger checkpoint`** gives the latest witnessed, committed
`BASELINE_CHECKPOINT`: its sequences, time and the entries since. It also checks
the cache bundles under `checkpoints/` against the log without decrypting them. A
bundle past the end of the log, or with the wrong hash, is a finding. The bundles
are listed before the walk, so one written during the run is not taken for a lost
one.

**`lease show`** reports each lock as `absent`, `released`, `held`, `malformed`
or `unread`. For a held shell lease: generation, times and the intent (`action`,
`expected_epoch`, deployment IDs, `started_at`, the previous alias request). It
always adds that expiry is not enforced, so waiting does not free the lease. A
held or malformed shell lease is a finding, and so is a reconcile lock that is
malformed or held and unexpired. It does not walk the ledger, so it works when
the witness does not; `freeze explain` gives the operation's entries.

**`freeze explain`** reads both locks, walks the ledger, then reads the locks and
the operation's decision object again. If the lease or the decision changed, the
verdict is `unclear`. The first row that fits wins:

| Verdict | When | Says |
| --- | --- | --- |
| `ledger_fail_closed` | Damage, or `--expect` fails. Unwitnessed entries and orphans are not damage | `witness-fork-or-gap.md`. Do not reconcile, take over or release. |
| `unclear` | The lease or its operation's decision changed during the run | Run again. |
| `malformed_lease` | The shell lease does not parse | Do not edit it. Escalate. |
| `no_lease` | No shell lease is held | Lists orphans and unwitnessed entries. |
| `wait` | Acquired under 3 minutes ago | The publisher may still be working. Run again. |
| `committed` | A promote lease, and a `COMMIT` for its operation decided at or after `started_at` | `stuck-shell-lease.md`. Do not run a takeover only to free the lease. |
| `check_console` | Any other held lease | The alias request to look for, then the table below. |

A request matches when it has the lease's type, `from` and `to`, and is newer
than the previous request. `check_console` prints those four facts and these
rows:

| In the Vercel console | Go to |
| --- | --- |
| Matching request still pending | Wait and run again. |
| Matching promote succeeded | `emergency-rollback.md`. If `expected_epoch` is below the ledger's, roll back by hand and use the manual release, not a takeover. |
| Matching promote failed or was skipped, production unchanged | `stuck-shell-lease.md`, manual release |
| Matching rollback succeeded | `stuck-shell-lease.md`, manual release. Do not run the takeover again. |
| Matching rollback failed or was skipped | `emergency-rollback.md` |
| No matching request | `stuck-shell-lease.md`. No code clears this. |

**A publication that rolled itself back.** When its checks fail after the
promote, the publisher seals an `ABORT` and rolls the shell back itself. If that
rollback does not succeed it keeps the `PROMOTE` lease, and no takeover can
settle it. So for a promote lease with an `ABORT` decided at or after
`started_at`, the output says to look first for a rollback from the target to the
previous deployment:

| That rollback | Do |
| --- | --- |
| Still pending | Wait and run again. |
| Succeeded | `stuck-shell-lease.md`, manual release. Do not run a takeover. |
| Failed or was skipped | Freeze. Revert the primary pointers, then the shell, by hand. Then the manual release. |
| Not there | Take the matching promote row above. |

The decision object's `decided_at` says when a decision was made; the entry's time
counts only when there is no object. A `COMMIT` older than `started_at` means the
operation ID was reused. The output says so, says the old `COMMIT` does not count, and warns that PR 4's takeover
looks a `COMMIT` up by operation ID alone, so it still counts it. For a takeover
lease it also gives the sequences of the original operation.

It always lists what it did not check: the holder process, its token, the
primary database, Vercel and, without `--replay`, decryption and baselines. With
a held lease the summary also says that any write first needs a passing
`--replay` and `--expect`.

Exit 0 only for `no_lease` with nothing orphaned or unwitnessed and no malformed
or unexpired held reconcile lock. If anything could not be read or checked (a
lock, an entry, `--replay`, `--expect`) and no damage was found, it prints the
lock facts it has and no verdict.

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
      replay: { type: boolean, default: false }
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
          COMMAND: ${{ inputs.command }}
          FROM: ${{ inputs.from }}
          TO: ${{ inputs.to }}
          EXPECT: ${{ inputs.expect }}
          REPLAY: ${{ inputs.replay }}
          RAPT_ENVIRONMENT: ${{ vars.RAPT_ENVIRONMENT }}
          RAPT_STORE_PREFIX: ${{ vars.RAPT_STORE_PREFIX }}
          WAL_AES_GCM_KEY_ID: ${{ vars.WAL_AES_GCM_KEY_ID }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          R2_BUCKET_WAL: ${{ secrets.R2_BUCKET_WAL }}
          WITNESS_B_ENDPOINT: ${{ secrets.WITNESS_B_ENDPOINT }}
          WITNESS_B_BUCKET: ${{ secrets.WITNESS_B_BUCKET }}
          WITNESS_B_REGION: ${{ secrets.WITNESS_B_REGION }}
          RAPT_OPS_R2_ACCESS_KEY_ID: ${{ secrets.RAPT_OPS_R2_ACCESS_KEY_ID }}
          RAPT_OPS_R2_SECRET_ACCESS_KEY: ${{ secrets.RAPT_OPS_R2_SECRET_ACCESS_KEY }}
          RAPT_OPS_WITNESS_B_ACCESS_KEY_ID: ${{ secrets.RAPT_OPS_WITNESS_B_ACCESS_KEY_ID }}
          RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY: ${{ secrets.RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY }}
          WAL_AES_GCM_KEY_HEX: ${{ inputs.replay && secrets.WAL_AES_GCM_KEY_HEX || '' }}
          WAL_AES_GCM_HISTORICAL_KEYS_JSON: ${{ inputs.replay && secrets.WAL_AES_GCM_HISTORICAL_KEYS_JSON || '' }}
        run: |
          [[ "$RAPT_ENVIRONMENT" == "$TARGET" ]]
          read -r -a args <<< "$COMMAND"
          [[ -n "$FROM" ]] && args+=(--from "$FROM")
          [[ -n "$TO" ]] && args+=(--to "$TO")
          [[ -n "$EXPECT" ]] && args+=(--expect "$EXPECT")
          [[ "$REPLAY" == true ]] && args+=(--replay)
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
          WAL_AES_GCM_KEY_HEX: ${{ inputs.replay && secrets.WAL_AES_GCM_KEY_HEX || '' }}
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

- Inputs reach the script through `env` only, never by interpolation.
- Nothing from the CLI is printed before the scan passes.
- The scan (`docs/ops/staging-guard.mjs`, from PR 5) reads
  `$RUNNER_TEMP/results` and requires `summary.json`, so the CLI's file takes
  that name. It looks only for the settings it lists, such as
  `R2_ACCESS_KEY_ID`, so the scan step must pass the `RAPT_OPS_*` values under
  those names. Without that the scan would check nothing secret.
- The scan does not look for historical payload keys. It matches whole values, so
  it would have to parse that setting to check for one.
- Give both environments a required reviewer and their own read-only keys.

## Code and tests

```
src/cli/bin.ts        the executable
src/cli/index.ts      the library entry
src/cli/*.ts          settings, guard, walk, report, commands
tests/cli/*.test.ts   in-memory fakes only
```

Tests cover each command on healthy and damaged ledgers, show that no run sends
anything but `GET`, and put a marker in the identifiers and settings to show
none reaches the output.

## Needed from outside `src/cli`

| Change | Owner | Until then |
| --- | --- | --- |
| The workflow file above | Lead | The CLI runs only locally. |
| `bin` and a `./cli` export in `package.json` | Lead | Run `node dist/cli/bin.js`. |
| Read-only keys in both environments | Owner | The workflow cannot run. |

## Later

- `queue depth`: counts only, in a read-only transaction. It must not call
  `PostgresPrintQueue.open`, which writes. It needs a database role with `SELECT`
  only in the same environments, which the Lead has not ruled on.
- After PR 9: `ledger head` can use range reads, `--replay` should call `audit()`
  so it stays a full check, and `ledger checkpoint` should report the signed
  checkpoint. That needs the public key and ledger ID, never the private key.
- Not planned: anything that writes, deploy workflows and printing payloads.
