# Checkpoint signing key rotation and recovery

Checked against `main` at `7df7d2d`.

| Setting | What it is |
| --- | --- |
| `WAL_CHECKPOINT_LEDGER_ID` | A fixed name for this ledger. Not a secret. |
| `WAL_CHECKPOINT_PUBLIC_KEY_PEM` | Ed25519 public key. Every reader and writer has it. |
| `WAL_CHECKPOINT_PRIVATE_KEY_PEM` | Secret. Signs checkpoints and every COMMIT and ABORT. Only the checkpoint issuer and the authorized processes that write a COMMIT or ABORT have it. |

Live values and live operations stay inside a protected GitHub Actions
environment (see [who runs live operations](README.md#who-runs-live-operations)).
The one exception is setting up this pair ([the ledger keys](README.md#the-ledger-keys)):
the Lead makes it, saves it in the owner's password vault first and only then in
the GitHub environment.

**The checkpoint job is part of the card worker** (`dist/cards/worker.js`, see
[checkpoints](../cards/README.md#checkpoints)). To stop it, stop that worker. No
workflow issues or checks a checkpoint, and none changes a pair. Keep
things as they are and escalate to the owner. Apart from the Lead making and
saving the pair, the steps below are what a protected workflow must do. Do not
write a script to do them.

## Know this first

- **Never rotate after the first signed checkpoint, COMMIT or ABORT.** If a
  rotation seems needed, escalate.
- **The second copy of the private key lives in the owner's vault.** A key that
  exists only in GitHub is a setup fault: tell the owner before anything is
  signed with it.
- **Set the ledger ID and public key the same on every process,** from one
  source. Judge them only by `audit()`, never by whether a write succeeds.
- `Invalid signed checkpoint`, `Atomic decision mutex mismatch for ...` or
  `Full audit required after ...` means stop publishing and follow
  [If the marker is up](#if-the-marker-is-up). Keep every
  withdrawal and deletion that arrives meanwhile. Send again, with the same
  `op_id`, every withdrawal or deletion that returned `witnessed: false` or
  failed.
- **Every ledger opened by the storage settings signs, `local` included.**
  Without the ledger ID and public key a process does not start
  (`Missing WAL_CHECKPOINT_...`). Start signing only on a new, empty ledger. If
  the ledger already holds a checkpoint, COMMIT or ABORT made without this pair,
  do not: escalate.
- **Never run code from before #20** on a ledger that uses, or will use, signed
  checkpoints. If any did, stop it and escalate.

## When to rotate

Only while no checkpoint, COMMIT or ABORT has ever been signed. Treat the ledger
as having one if anyone ever ran `writeBaselineCheckpoint`, a publication, a
rollback or any other call that writes a COMMIT or ABORT on it, even if the call
failed. If you cannot show that nobody did, do not rotate. A missing
`checkpoint-index/latest.json` does not show it. Never try another key "to see".

After anything is signed there is no scheduled rotation.

## Order of steps (before anything is signed)

1. Stop the checkpoint issuer, publishing, rollback and every other new grant.
2. The Lead creates a new Ed25519 key pair and saves it, with the ledger ID, in
   the owner's vault before anything is saved in GitHub.
3. Set the ledger ID and public key on every process. Set the private key only
   on the issuer and the authorized COMMIT and ABORT writers. Restart every
   process.
4. After all of them have restarted, issue one checkpoint.
5. [Check it worked](#check-it-worked).

Start-up refuses a private key that does not match the public key
(`Invalid WAL_CHECKPOINT_PRIVATE_KEY_PEM`).

## If the private key leaked

Check first whether the payload key or write access to Log A leaked too
([payload key](payload-key-rotation.md), [storage
credentials](storage-credential-rotation.md)).

1. Block publishing and every other new grant. Remove the private key from every
   process that has it, so none of them signs with it again.
2. After the first signed checkpoint, COMMIT or ABORT, **do not change the pair
   or the ledger ID.** Escalate.
3. If the holder may have had storage write access, write nothing and follow
   [witness fork or gap](witness-fork-or-gap.md).

## If a key is lost

Stop the issuer, publishing and every other new grant first. If a checkpoint,
COMMIT or ABORT may have been signed or tried while GitHub held another pair or
ledger ID, save nothing over it and escalate.
Otherwise the Lead or the owner saves it again from the owner's password vault,
and you then check [If the marker is up](#if-the-marker-is-up).

Without the public key or ledger ID no process that opens the ledger starts,
so withdrawals and deletions are not recorded either. Keep them, and block
([safe to do](witness-fork-or-gap.md#safe-to-do)).

If the vault has no copy either:

- **Public key:** derive it again from the private key.
- **Private key:** reads, withdrawals and deletions still work. No new
  checkpoint, COMMIT or ABORT can be signed, so keep publishing and every other
  new grant frozen. Do not make a new pair once anything is signed: escalate.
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
4. Establish which pair and ledger ID signed the checkpoint and the COMMIT and
   ABORT records. Do not guess from a failed audit.
5. Restore those three settings. If that means saving over a GitHub secret whose
   value is not in the owner's password vault, save nothing and escalate: it may
   be the only pair that signed a checkpoint, COMMIT or ABORT.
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

- Before anything was signed or tried with the new pair: restore the old
  settings and restart every process.
- After an attempted checkpoint, COMMIT or ABORT, freeze writers and preserve
  both pairs. Establish which pair and ledger ID signed each one before
  restoring settings. If uncertain, escalate. Require a fresh full audit and
  verified witness history before resuming.
- Do not roll the code back past #20 after the first signed checkpoint, COMMIT
  or ABORT. Older code cannot read the ledger.

## Never

- Change the key pair or ledger ID after a signed checkpoint, COMMIT or ABORT
  exists.
- Save a key in GitHub that is not already in the owner's vault.
- Run a second kind of issuer beside the card worker.
- Start a process without all the settings it needs on a signed ledger.
- Delete `checkpoint-segments/`, pending markers or `audit/fence.json`.
- Put the private key in a file, chat, ticket, pull request, command line or log.
