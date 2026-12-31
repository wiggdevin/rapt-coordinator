# Checkpoint signing key rotation and recovery

**Everything on this page applies once #9 lands.** Checked at #9 `4837d64`.
`main` signs nothing.

| Setting | What it is |
| --- | --- |
| `WAL_CHECKPOINT_LEDGER_ID` | A fixed name for this ledger. Not a secret. |
| `WAL_CHECKPOINT_PUBLIC_KEY_PEM` | Ed25519 public key. Every reader and writer has it. |
| `WAL_CHECKPOINT_PRIVATE_KEY_PEM` | Secret. Only the one process that issues checkpoints has it. |

Live values and live operations stay inside a protected GitHub Actions
environment: see [who runs live operations](README.md#who-runs-live-operations).
**No workflow creates, installs or rotates these keys yet.** Do not do it by
hand. Keep things as they are and escalate to the owner. The steps below are
what that workflow must do.

## Know this first

- **You cannot rotate after the first signed checkpoint.** A checkpoint has no
  key label and a reader trusts one public key. A full audit checks every
  checkpoint in the log with that key, including one that never committed. A new
  key pair or ledger ID then breaks full recovery and blocks new checkpoints.
  Rotation needs a code change first.
- **One wrong process stops the others.** A process with a different public key
  or ledger ID, on a ledger that has a checkpoint, raises a shared marker as soon
  as it reads. After that, correctly set up processes refuse `reconstruct()`,
  reconciliation, takeover, emergency rollback and new publications, with
  `Full audit required after ledger integrity failure`. Only `audit()` still
  runs. They still record withdrawals, but get `witnessed: false`.
- **The wrong process loses withdrawals too.** Before the marker is up, its
  withdrawal calls fail and write nothing. After it is up, they reach Log A and
  return `witnessed: false`.
- Turn signing on only for a ledger with no checkpoint of any kind. Never mix
  signed checkpoints with the unsigned ones that `main` writes.
- With all three settings unset, a process runs **unsigned**. It cannot read a
  signed ledger (`Invalid baseline checkpoint`), but it can still write to it.
  Treat it as a wrong process and stop it. Before the first signed checkpoint it
  can write an unsigned one. Signed processes then fail on the ledger for good:
  no audit clears the marker.

## When to rotate

Only while no signed checkpoint has ever been issued. Treat the ledger as having
one if anyone ever ran `writeBaselineCheckpoint` on it, even if the call failed.
If you cannot show that nobody did, do not rotate. A missing
`checkpoint-index/latest.json` does not show it. Never try another key "to see":
that raises the marker.

After the first checkpoint there is no scheduled rotation.

## Order of steps (before the first checkpoint)

1. Stop the checkpoint issuer.
2. Create a new Ed25519 key pair. The job must not print the private key. Write
   down the ledger ID and public key: they are not secrets. There is no agreed
   backup of the private key. The owner decides that before the first checkpoint,
   because afterwards a lost key cannot be replaced.
3. Set the ledger ID and public key on every process, and the private key on the
   one issuer only. Restart every process.
4. After all of them have restarted, issue one checkpoint.
5. [Check it worked](#check-it-worked).

Start-up refuses a private key that does not match the public key
(`Invalid WAL_CHECKPOINT_PRIVATE_KEY_PEM`).

## If the private key leaked

It does nothing without the payload key and write access to Log A. Check both
first ([payload key](payload-key-rotation.md),
[storage credentials](storage-credential-rotation.md)).

1. Remove the private key from the issuer, so it stops issuing.
2. After the first checkpoint, **do not change the pair or the ledger ID.**
   Escalate. A replacement needs a code change.
3. If the holder may have had storage write access, write nothing and follow
   [witness fork or gap](witness-fork-or-gap.md).

## If a key is lost

- **Public key:** derive it again from the private key.
- **Private key:** reads still work. No new checkpoints can be issued. Do not
  make a new pair after the first checkpoint: escalate.
- **Both:** only another copy of a key brings back a signed ledger. The code has
  no other way.

## If the marker is up

The sign is `Full audit required after ...`.

1. Find the process that was last changed or restarted with these settings. Stop
   it.
2. If the message says `Witness B fork`, `Witness B regressed`, or no setting was
   wrong, treat it as damage:
   [witness fork or gap](witness-fork-or-gap.md).
3. Restore the original three settings.
4. Run `audit()` from a correctly set up process. A clean audit clears the
   marker. No workflow or CLI command does this yet, so escalate. If it fails
   after someone tried a new pair, see [Roll back](#roll-back).
5. Send again, with the same `op_id`, every withdrawal and deletion that returned
   `witnessed: false` **or failed with an error**, until it returns `true`.

If the log already held an unsigned checkpoint when the keys were set, no audit
can ever pass. Do not keep trying: escalate. Removing all three settings gets
processes working as before, and that is the owner's call.

## Check it worked

- A process that holds the public key only runs `audit()` successfully.
- `checkpoint-index/latest.json` exists. An audit of a ledger with no checkpoint
  also succeeds, so check both.
- No marker is up. A successful write proves nothing about the key.

## Roll back

- Before a checkpoint was issued or tried with the new pair: restore the old
  settings and restart every process.
- After an attempt: restore the old settings and run `audit()` with them first.
  A failed attempt often writes nothing, and then the old pair still passes.
- If the old pair fails, the log holds a checkpoint made with the new pair. If
  there were no earlier checkpoints, keep the new pair. If there were, neither
  pair can recover the log: escalate. That is why there is exactly one issuer.
- Do not roll the code back past #9 after the first signed checkpoint. Older code
  cannot read the ledger.

## Never

- Change the key pair or ledger ID after a checkpoint exists.
- Run two issuers.
- Start a process without all the settings it needs on a signed ledger.
- Delete `checkpoint-segments/`, pending markers or `audit/fence.json`.
- Put the private key in a file, chat, ticket, pull request, command line or log.
