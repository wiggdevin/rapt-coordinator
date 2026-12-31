# Checkpoint signing key rotation and recovery

**Everything on this page applies once #9 lands.** Checked at #9 `9df9aad`.
`main` signs nothing.

| Setting | What it is |
| --- | --- |
| `WAL_CHECKPOINT_LEDGER_ID` | A fixed name for this ledger. Not a secret. |
| `WAL_CHECKPOINT_PUBLIC_KEY_PEM` | Ed25519 public key. Every reader and writer has it. |
| `WAL_CHECKPOINT_PRIVATE_KEY_PEM` | Secret. Only the one process that issues checkpoints has it. |

Live values and live operations stay inside a protected GitHub Actions
environment (see [who runs live operations](README.md#who-runs-live-operations)).
The one exception is setting up this pair ([the ledger keys](README.md#the-ledger-keys)):
the Lead makes it, saves it in the owner's password vault first and only then in
the GitHub environment.

**No workflow issues or checks a checkpoint yet,** and none changes a pair. Keep
things as they are and escalate to the owner. Apart from the Lead making and
saving the pair, the steps below are what a protected workflow must do. Do not
write a script to do them.

## Know this first

- **You cannot rotate after the first signed checkpoint.** A checkpoint has no
  key label and a reader trusts one public key. A full audit checks every
  checkpoint in the log with that key, including one that never committed. A new
  key pair or ledger ID then breaks full recovery and blocks new checkpoints.
  Rotation needs a code change first.
- **The second copy of the private key lives in the owner's vault.** A key that
  exists only in GitHub is a setup fault: tell the owner before the first
  checkpoint.
- **One wrong process stops the others.** A process with a different public key
  or ledger ID, on a ledger that has a checkpoint, fails its first read or
  publication with `Invalid signed checkpoint` and raises a shared marker. After
  that, correctly set up processes refuse `reconstruct()`, reconciliation,
  takeover, emergency rollback and new publications, with
  `Full audit required after ledger integrity failure`. Only `audit()` and the
  checkpoint job, which audits first, still run. Either clears the marker if the
  audit passes. Correctly set up processes still record withdrawals, but get
  `witnessed: false`.
- **A working withdrawal does not show that the settings are right.** Before the
  marker is up, a wrong process still records withdrawals, can return
  `witnessed: true` and does not raise the marker. After it is up, it gets
  `witnessed: false`.
- **`staging` and `production` must sign.** Without the ledger ID and public key a
  process there does not start (`Missing WAL_CHECKPOINT_...`). Only `local` runs
  unsigned. So turn #9 on for the first time only on a ledger with no checkpoint
  of any kind. If the ledger already holds an unsigned one, do not: escalate.
- Code from before #9 ignores these settings and runs **unsigned**. It cannot
  read a signed ledger (`Invalid baseline checkpoint`), but it can still write to
  it. Treat it as a wrong process and stop it. If it writes an unsigned checkpoint
  before the first signed one, signed processes fail on the ledger for good: no
  audit clears the marker.

## When to rotate

Only while no signed checkpoint has ever been issued. Treat the ledger as having
one if anyone ever ran `writeBaselineCheckpoint` on it, even if the call failed.
If you cannot show that nobody did, do not rotate. A missing
`checkpoint-index/latest.json` does not show it. Never try another key "to see":
that raises the marker.

After the first checkpoint there is no scheduled rotation.

## Order of steps (before the first checkpoint)

1. Stop the checkpoint issuer.
2. The Lead creates a new Ed25519 key pair and saves it, with the ledger ID, in
   the owner's vault before anything is saved in GitHub. After the first
   checkpoint a key with no second copy cannot be replaced.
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

Stop the issuer first. If a checkpoint may have been issued or tried while
GitHub held another pair or ledger ID, save nothing over it and escalate.
Otherwise the Lead or the owner saves it again from the owner's password vault.
A process that read with a wrong value will have raised a marker, which
restoring does not clear: see [If the marker is up](#if-the-marker-is-up).

Without the public key or ledger ID no `staging` or `production` process starts,
so withdrawals and deletions are not recorded either. Keep them, and block
([safe to do](witness-fork-or-gap.md#safe-to-do)).

If the vault has no copy either:

- **Public key:** derive it again from the private key.
- **Private key:** reads still work. No new checkpoints can be issued. Do not
  make a new pair after the first checkpoint: escalate.
- **Both:** nothing brings back a signed ledger.

## If the marker is up

The sign is `Full audit required after ...`, or `audit_fence_present` from the
operator CLI (once #11 lands).

1. Find the process that was last changed or restarted with these settings. Stop
   it.
2. If the message says `Witness B fork`, `Witness B regressed`, or no setting was
   wrong, treat it as damage:
   [witness fork or gap](witness-fork-or-gap.md).
3. Restore the original three settings. If that means saving over a GitHub secret
   whose value is not in the owner's password vault, save nothing and escalate:
   it may be the only pair that signed a checkpoint.
4. Run `audit()` from a correctly set up process. A clean audit clears the
   marker. No workflow or CLI command does this yet, so escalate. If it fails
   after someone tried a new pair, see [Roll back](#roll-back).
5. Send again, with the same `op_id`, every withdrawal and deletion that returned
   `witnessed: false` **or failed with an error**, until it returns `true`.

If the log already held an unsigned checkpoint when the keys were set, no audit
can ever pass. Do not keep trying: escalate. Removing the settings does not
help: a `staging` or `production` process does not start without them. Only code
from before #9 can run that ledger, and going back to it is the owner's call.

## Check it worked

- A process that holds the public key only runs `audit()` successfully.
- `checkpoint-index/latest.json` exists. An audit of a ledger with no checkpoint
  also succeeds, so check both.
- No marker is up. A successful write proves nothing about the key.

## Roll back

- Before a checkpoint was issued or tried with the new pair: restore the old
  settings and restart every process.
- After an attempt: if the pair now in GitHub is also in the owner's password
  vault, restore the old settings and run `audit()` with them first. A failed
  attempt often writes nothing, and then the old pair still passes. If it is not
  in the vault, save nothing over it and escalate.
- If the old pair fails, the log holds a checkpoint made with the new pair. If
  there were no earlier checkpoints, keep the new pair. If there were, neither
  pair can recover the log: escalate. That is why there is exactly one issuer.
- Do not roll the code back past #9 after the first signed checkpoint. Older code
  cannot read the ledger.

## Never

- Change the key pair or ledger ID after a checkpoint exists.
- Save a key in GitHub that is not already in the owner's vault.
- Run two issuers.
- Start a process without all the settings it needs on a signed ledger.
- Delete `checkpoint-segments/`, pending markers or `audit/fence.json`.
- Put the private key in a file, chat, ticket, pull request, command line or log.
