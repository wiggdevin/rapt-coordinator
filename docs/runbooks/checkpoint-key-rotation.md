# Checkpoint signing key rotation and recovery

Checked against `main` at `2e1e823`.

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

- **Never rotate after the first signed checkpoint.** If a rotation seems
  needed, escalate.
- **The second copy of the private key lives in the owner's vault.** A key that
  exists only in GitHub is a setup fault: tell the owner before the first
  checkpoint.
- **Set the ledger ID and public key the same on every process,** from one
  source. Judge them only by `audit()`, never by whether a write succeeds.
- `Invalid signed checkpoint` or `Full audit required after ...` means stop
  publishing and follow [If the marker is up](#if-the-marker-is-up). Keep every
  withdrawal and deletion that arrives meanwhile. Send again, with the same
  `op_id`, every withdrawal or deletion that returned `witnessed: false` or
  failed.
- **`staging` and `production` must sign.** Without the ledger ID and public key a
  process there does not start (`Missing WAL_CHECKPOINT_...`). Only `local` runs
  unsigned. So turn signing on for the first time only on a ledger with no checkpoint
  of any kind. If the ledger already holds an unsigned one, do not: escalate.
- **Never run code from before #9** on a ledger that uses, or will use, signed
  checkpoints. If any did, stop it and escalate.

## When to rotate

Only while no signed checkpoint has ever been issued. Treat the ledger as having
one if anyone ever ran `writeBaselineCheckpoint` on it, even if the call failed.
If you cannot show that nobody did, do not rotate. A missing
`checkpoint-index/latest.json` does not show it. Never try another key "to see".

After the first checkpoint there is no scheduled rotation.

## Order of steps (before the first checkpoint)

1. Stop the checkpoint issuer.
2. The Lead creates a new Ed25519 key pair and saves it, with the ledger ID, in
   the owner's vault before anything is saved in GitHub.
3. Set the ledger ID and public key on every process, and the private key on the
   one issuer only. Restart every process.
4. After all of them have restarted, issue one checkpoint.
5. [Check it worked](#check-it-worked).

Start-up refuses a private key that does not match the public key
(`Invalid WAL_CHECKPOINT_PRIVATE_KEY_PEM`).

## If the private key leaked

Check first whether the payload key or write access to Log A leaked too
([payload key](payload-key-rotation.md), [storage
credentials](storage-credential-rotation.md)).

1. Remove the private key from the issuer, so it stops issuing.
2. After the first checkpoint, **do not change the pair or the ledger ID.**
   Escalate.
3. If the holder may have had storage write access, write nothing and follow
   [witness fork or gap](witness-fork-or-gap.md).

## If a key is lost

Stop the issuer first. If a checkpoint may have been issued or tried while
GitHub held another pair or ledger ID, save nothing over it and escalate.
Otherwise the Lead or the owner saves it again from the owner's password vault,
and you then check [If the marker is up](#if-the-marker-is-up).

Without the public key or ledger ID no `staging` or `production` process starts,
so withdrawals and deletions are not recorded either. Keep them, and block
([safe to do](witness-fork-or-gap.md#safe-to-do)).

If the vault has no copy either:

- **Public key:** derive it again from the private key.
- **Private key:** reads still work. No new checkpoints can be issued. Do not
  make a new pair after the first checkpoint: escalate.
- **Both:** stop and escalate.

## If the marker is up

The sign is `Full audit required after ...`, or `audit_fence_present` from the
operator CLI (once #11 lands).

1. The marker blocks ledger grants. Freeze every publisher before any recovery
   work, and check which shell is live against your last record.
2. Find the process that was last changed or restarted with these settings. Stop
   it, and keep the checkpoint job stopped.
3. Classify the failure. A `Witness B fork` or `Witness B regressed` message, a
   storage or authorization error, a missing object, or no wrong setting means
   possible damage: follow [witness fork or gap](witness-fork-or-gap.md).
4. Establish which pair and ledger ID signed the checkpoint. Do not guess from a
   failed audit.
5. Restore those three settings. If that means saving over a GitHub secret whose
   value is not in the owner's password vault, save nothing and escalate: it may
   be the only pair that signed a checkpoint.
6. Check that your retained record of the witness head is still in the ledger,
   and account for every entry after it.
7. Run a fresh full `audit()` from a correctly set up process that can write to
   storage. A clean audit clears the marker. No workflow or CLI command does
   this yet, so escalate. Keep writers frozen until it succeeds. If it fails
   after someone tried a new pair, see [Roll back](#roll-back).
8. Send again, with its original `op_id`, every withdrawal and deletion that
   returned `witnessed: false` **or failed with an error**, until it returns
   `true` and the primary shows it finalized.

If nobody tried a new pair and `audit()` still fails with the original settings,
do not keep trying and do not remove the settings: escalate.

## Check it worked

- A process that holds the public key only runs `audit()` successfully.
- `checkpoint-index/latest.json` exists. Check this as well as `audit()`.
- No marker is up. Do not count a successful write as proof.

## Roll back

- Before a checkpoint was issued or tried with the new pair: restore the old
  settings and restart every process.
- After an attempt: if the pair now in GitHub is also in the owner's password
  vault, restore the old settings and run `audit()` with them first. A failed
  attempt often writes nothing, and then the old pair still passes. If it is not
  in the vault, save nothing over it and escalate.
- If the old pair fails, do not assume why. Classify the failure and establish
  which pair signed each checkpoint ([If the marker is
  up](#if-the-marker-is-up)). Keep the new pair only if you can show that it
  signed the only checkpoints. Otherwise escalate. Keep writers frozen until a
  fresh full `audit()` succeeds.
- Do not roll the code back past #9 after the first signed checkpoint. Older code
  cannot read the ledger.

## Never

- Change the key pair or ledger ID after a checkpoint exists.
- Save a key in GitHub that is not already in the owner's vault.
- Run two issuers.
- Start a process without all the settings it needs on a signed ledger.
- Delete `checkpoint-segments/`, pending markers or `audit/fence.json`.
- Put the private key in a file, chat, ticket, pull request, command line or log.
