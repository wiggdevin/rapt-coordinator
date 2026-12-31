# Ledger payload key rotation and recovery

For `WAL_AES_GCM_KEY_HEX`, the AES-256-GCM key that encrypts ledger payloads,
its label `WAL_AES_GCM_KEY_ID` (`default` when unset), and the earlier keys in
`WAL_AES_GCM_HISTORICAL_KEYS_JSON` (a secret JSON object of label to hex key).
Checked against `main` at `ef5476e`.

Live values and live operations stay inside a protected GitHub Actions
environment (see [who runs live operations](README.md#who-runs-live-operations)).
The one exception is setting up this key ([the ledger keys](README.md#the-ledger-keys)):
the Lead makes it, saves it in the owner's password vault first and only then in
the GitHub environment.

**No workflow rotates or checks this key yet.** Do not start a rotation until one
can run the checks in steps 1, 3 and 5. Keep things as they are and escalate to
the owner. The steps below are the order a rotation must follow. GitHub never
shows a saved secret again, so the old keys come from the vault. Never trust a
vault value you have not compared with the one in use.

## Know this first

- Each encrypted object stores the label of its key. A reader needs the right key
  under that exact label.
- Payload objects and cache bundles are encrypted. Once #9 lands, checkpoint
  segments are too. Log entries, decisions, locks and witness records are not.
- Nothing re-encrypts old objects. **Keep every old key for good.**
- Start-up checks only the format. A process with a wrong key starts, and on
  `main` it can publish. It can usually record withdrawals and deletions too, so
  a successful one shows nothing about the key. While a proposal in the log is
  still unwitnessed, the same call fails with `Payload authentication failed` on
  `main`, and returns `witnessed: false` once #9 lands: send it again with the
  same `op_id` once the key is right.
- **Once #9 lands,** a process on a signed ledger that cannot open a record it has
  to read fails its reads and publications with `Payload authentication failed`,
  and refuses publications until it is restarted. It does not open closed records
  behind the last checkpoint, so a missing old key can go unseen until `audit()`.
- A process that holds a new key the others lack can still publish records they
  cannot read.
- **The second copy of this key lives in the owner's vault,** with its label. A
  key that exists only in GitHub is a setup fault: tell the owner before real
  data depends on it. Keep every old key there too. A workflow must never print
  or upload a key: this repository is public.

## When to rotate

- At once when the key may have leaked.
- When someone who could read it leaves.
- On the owner's schedule. None is set. Every rotation adds one more key that you
  must keep for good.

## Order of steps

The rule: every process can read the new key before any process writes with it.

**Every save of `WAL_AES_GCM_HISTORICAL_KEYS_JSON` goes through a temporary
name,** because GitHub drops whatever a new object leaves out. Save the new object
under a temporary name. Have a run confirm, without printing anything, that every
label in the real object is there with the same value, except a label you mean to
remove. Only then save it under the real name, check that the two match, and
delete the temporary one.

1. Run a full read of the ledger (see [Check it worked](#check-it-worked)). If it
   fails now, stop: [witness fork or gap](witness-fork-or-gap.md). Save a
   [record of the witness head](README.md#inspecting-the-ledger).
2. The Lead makes a new random 32-byte key and a label that was never used
   before (letters, digits, `_`, `.`, `-`), and saves both in the owner's
   password vault before anything is saved in GitHub.
3. **Add, do not switch.** Add the new key to `WAL_AES_GCM_HISTORICAL_KEYS_JSON`
   under the new label. Leave the active key and label as they are.
4. Restart every process that opens the ledger: publisher, reconciler, takeover,
   checkpoint job, every reader, and whatever records withdrawals and deletions.
   Do not go on while one of them still runs the old settings.
5. **Switch.** Secrets are saved one at a time and GitHub never shows them
   again. A wrong mix can write a record that nothing can ever read. Do exactly
   this:
   1. `WAL_AES_GCM_HISTORICAL_KEYS_JSON`: add the old key under its old label
      (`default` if no label was set). Before the real save, the run must also
      confirm that this entry is the same as `WAL_AES_GCM_KEY_HEX`. If it is not,
      the vault does not hold the key in use: delete the temporary secret, change
      nothing else and escalate. Never change the value under a label that is
      already there.
   2. `WAL_AES_GCM_KEY_ID`: the new label.
   3. `WAL_AES_GCM_KEY_HEX`: the new key.
   4. In a new run, check without printing anything that the active label is the
      new one and that the object holds the active key under it.
   5. Only when that passes, `WAL_AES_GCM_HISTORICAL_KEYS_JSON`: remove the
      active label.

   From the first save until the last, a process that starts refuses its
   settings. Send again, with the same `op_id`, any withdrawal or deletion that
   failed meanwhile.
6. Restart every process. They may restart one at a time: after step 4 each of
   them already holds both keys.
7. [Check it worked](#check-it-worked). Check again after the first publication,
   from a fresh process. It is the first record under the new key.

Set each key from one source. If two processes use one label for two different
keys, no setting can read both sets of records, and aborting the record does not
help. Stop all publishing, keep both keys and escalate: it needs a code change.

## If it leaked

You cannot revoke this key. What it has already encrypted stays readable to
whoever holds it and a copy of the storage.

1. Find out who could read the Log A bucket. If in doubt, rotate the storage keys
   ([storage credential rotation](storage-credential-rotation.md)).
2. Treat the payload contents as exposed: release pointers, reinstatements, and
   print batch and card credential records. Checkpoints hold all of these, plus
   withdrawn cards, deleted orders and used approvals. Tell the owner.
3. If the same person could also **write** to the storage, do not trust the
   ledger. Write nothing and do not reconcile until it is checked
   ([witness fork or gap](witness-fork-or-gap.md#before-you-reconcile)).
4. Hold publications and the checkpoint job until the new key is active. Each run
   adds data the holder can read. Unless step 3 applies, keep recording
   withdrawals: they are not encrypted. If it applies, block cards where they are
   served ([safe to do](witness-fork-or-gap.md#safe-to-do)).
5. Changing the key is a separate change that the owner approves. It is not part
   of incident work ([rules for every incident](README.md#rules-for-every-incident)).
   No protected workflow exists, so escalate. When one does, it follows the steps
   above, and step 3 comes first.

## If it is lost

1. Stop all publishing and the checkpoint job.
2. If anything may have been published while GitHub held another value, save
   nothing over it and escalate: that value may be the only key for those
   records.
3. Otherwise the Lead or the owner saves the key again from the owner's password
   vault, straight into GitHub, under the same label.
4. Keep publishing stopped until a full read passes
   ([check it worked](#check-it-worked)). Nothing runs one on a live ledger yet,
   so escalate.

If the vault has no copy either, every record under that label is unreadable for
good and the ledger fails closed. Never make a new key and give it the old label.

Until the key is back, reads fail. If the secret is missing, no process starts, so
withdrawals and deletions are not recorded either: keep them, and send each one
with its `op_id` once the key is back. Do not save another key to get processes
running. Block the card or order where it is served
([safe to do](witness-fork-or-gap.md#safe-to-do); nothing does that for you yet),
give the owner the list, and send again, with the same `op_id`, every call that
failed or returned `witnessed: false`.

## Check it worked

A full read decrypts every payload the log refers to. From a fresh process inside
the environment:

- `reconstruct()` succeeds. Nothing runs this on a live ledger yet. The operator
  CLI (once #11 lands) cannot: in `staging` and `production` it refuses `--replay`
  and takes no payload key, so its `ok` says nothing about this key. A CLI run
  does not clear anyone to reconcile or write.
- **Once #9 lands,** a ledger with signed checkpoints skips closed records behind
  the checkpoint. Only `audit()` proves that all of them still decrypt. No
  workflow or command runs it yet.
- The head still matches your
  [record of the witness head](README.md#inspecting-the-ledger).

| Error | Meaning |
| --- | --- |
| `Invalid WAL_AES_GCM_KEY_HEX` | Not 64 hex characters. |
| `Invalid WAL_AES_GCM_KEY_ID` | A character that is not allowed. |
| `Invalid WAL_AES_GCM_HISTORICAL_KEYS_JSON` | Bad JSON or value, or the active label is listed. Expected half way through the switch. |
| `PayloadDecryptionError: Payload authentication failed` | A key or label is missing or wrong, or `RAPT_ENVIRONMENT` differs from the writer's. The message names no object. |

## Roll back

Always keep the new key, for good. A record may already use it.

- **After step 3 or 4:** nothing to undo.
- **Part way through step 5:** once part 1 is saved, the object holds both keys.
  To go back, do parts 2 to 5 with the old label and the old key. To go on, do
  them with the new ones. Then do steps 6 and 7.
- **After step 5:** do all five parts with old and new swapped, then steps 6 and
  7. Until step 6, processes still use the new key.

The same rules hold if a roll back stops part way.

## Never

- Save a key in GitHub that is not already in the owner's vault.
- Remove a key from the historical object, except the active one in step 5,
  part 5.
- Overwrite `WAL_AES_GCM_KEY_HEX` while the historical object does not hold its
  current value.
- Reuse a label for a different key, or write one label twice in the JSON
  object. `main` silently keeps the last one.
- Write with a new key before every process can read it.
- Change `RAPT_ENVIRONMENT` for an existing ledger. The encryption is bound to it.
- Change this key during a storage key rotation, or to get past a read error.
- Put the key or the JSON object in a file, chat, ticket, pull request, command
  line or log.
