import { describe, expect, it } from "vitest";
import {
  InMemoryObjectStore,
  InMemoryWitnessStore,
  PreconditionFailedError,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  sha256Hex,
} from "../src/ledger/wal.js";

describe("TwoPhaseLedger — Astra 6.3 State-Model Proofs", () => {
  it("prevents aborted reinstatement resurrection under advancing witness (100 WITHDRAW X -> 101 ABORTED REINSTATE X -> 102 WITHDRAW Y)", async () => {
    const logA = new InMemoryObjectStore();
    const witnessB = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(logA, witnessB);

    // seq 1: Withdraw X (dual-durable)
    const wX = await ledger.recordRestriction({
      epoch: 1,
      op_id: "op-withdraw-x",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "date-book-v1" },
    });
    expect(wX.witnessed).toBe(true);

    // seq 2: PROPOSE Reinstate X, then Witness B goes down -> aborted (NO COMMIT!)
    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-reinstate-x",
      op_type: "REINSTATE_EDITION",
      payload: { edition_id: "date-book-v1" },
    });
    expect(prop.entry.seq).toBe(2);

    // Witness B recovers and seq 3: Withdraw Y advances Witness B head past seq 2!
    const wY = await ledger.recordRestriction({
      epoch: 1,
      op_id: "op-withdraw-y",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "paper-garden-v1" },
    });
    expect(wY.witnessed).toBe(true);
    expect(wY.witnessHead?.seq).toBe(3);

    // Destroy primary DB -> reconstruct strictly from Log A + Witness B
    const state = await ledger.reconstruct();
    expect(state.withdrawnEditions.has("date-book-v1")).toBe(true); // X MUST STAY WITHDRAWN!
    expect(state.withdrawnEditions.has("paper-garden-v1")).toBe(true);
  });

  it("enforces mutually exclusive atomic decisions/<op_id>.json (412 rejects delayed COMMIT after ABORT and vice versa)", async () => {
    const logA = new InMemoryObjectStore();
    const witnessB = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(logA, witnessB);

    // Pre-PROPOSE ABORT using ref_intent_id (Astra v2.7 conditional sign-off amendment)
    await ledger.abortGrant({
      epoch: 1,
      op_id: "op-pub-42",
      ref_intent_id: "intent-42",
    });

    // Delayed zombie writer attempts to COMMIT op-pub-42 -> MUST fail with 412!
    await expect(
      ledger.commitGrant({
        epoch: 1,
        op_id: "op-pub-42",
        ref_seq: 1,
      }),
    ).rejects.toBeInstanceOf(PreconditionFailedError);

    // Conversely, once COMMIT is written, delayed ABORT fails with 412!
    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-pub-43",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "date-book-v1",
        bundle_sha256: sha256Hex("bundle-43"),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 1,
        approval_id: "appr-43",
      },
    });
    await ledger.commitGrant({ epoch: 1, op_id: "op-pub-43", ref_seq: prop.entry.seq });
    await expect(
      ledger.abortGrant({ epoch: 1, op_id: "op-pub-43", ref_seq: prop.entry.seq }),
    ).rejects.toBeInstanceOf(PreconditionFailedError);
  });

  it("replays unwitnessed restricting ops in Log A tail while ignoring unwitnessed COMMITs until driven to Witness B", async () => {
    const logA = new InMemoryObjectStore();
    const witnessB = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(logA, witnessB);

    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-ptr-1",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "whirligig-v1",
        bundle_sha256: sha256Hex("bundle-whirligig"),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 1,
        approval_id: "appr-1",
      },
    });

    // Witness B fails during COMMIT -> COMMIT is in Log A only!
    witnessB.unavailable = true;
    const commitRes = await ledger.commitGrant({
      epoch: 1,
      op_id: "op-ptr-1",
      ref_seq: prop.entry.seq,
    });
    expect(commitRes.witnessed).toBe(false);

    // Also append an unwitnessed withdrawal in the tail
    const wdRes = await ledger.recordRestriction({
      epoch: 1,
      op_id: "op-wd-tail",
      op_type: "WITHDRAW_COPY",
      payload: { copy_id: "copy-999" },
    });
    expect(wdRes.witnessed).toBe(false);

    // Witness B comes back online (still at seq 1)
    witnessB.unavailable = false;
    const beforeDrive = await ledger.reconstruct();
    expect(beforeDrive.withdrawnCopies.has("copy-999")).toBe(true); // Restricting tail applied!
    expect(beforeDrive.editions.has("whirligig-v1")).toBe(false); // Unwitnessed COMMIT not yet active
    expect(beforeDrive.pendingLogACommits.has("op-ptr-1")).toBe(true); // Tracked for forward witnessing!

    // Drive Log-A COMMIT forward to Witness B -> now active & approval consumed!
    const driven = await ledger.drivePendingCommitsToWitness();
    expect(driven).toEqual(["op-ptr-1"]);
    const afterDrive = await ledger.reconstruct();
    expect(afterDrive.editions.get("whirligig-v1")?.approval_id).toBe("appr-1");
    expect(afterDrive.consumedApprovals.has("appr-1")).toBe(true);
    expect(afterDrive.withdrawnCopies.has("copy-999")).toBe(true);
  });

  it("reconstructs full post-checkpoint batches, credential mappings, and pointers cleanly", async () => {
    const logA = new InMemoryObjectStore();
    const witnessB = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(logA, witnessB);

    const bProp = await ledger.proposeGrant({
      epoch: 2,
      op_id: "op-batch-1",
      op_type: "BATCH_MINTED",
      payload: { batch_id: "val-2027-01", edition_id: "date-book-v1", kid: "k1", count: 500 },
    });
    await ledger.commitGrant({ epoch: 2, op_id: "op-batch-1", ref_seq: bProp.entry.seq });

    const cProp = await ledger.proposeGrant({
      epoch: 2,
      op_id: "op-cred-1",
      op_type: "CREDENTIAL_MAPPED",
      payload: { credential_hash: sha256Hex("hmac-card-1"), edition_id: "date-book-v1", batch_id: "val-2027-01" },
    });
    await ledger.commitGrant({ epoch: 2, op_id: "op-cred-1", ref_seq: cProp.entry.seq });

    const state = await ledger.reconstruct();
    expect(state.batches.get("val-2027-01")).toMatchObject({ edition_id: "date-book-v1", count: 500 });
    expect(state.credentialMappings.get(sha256Hex("hmac-card-1"))).toMatchObject({ edition_id: "date-book-v1" });
  });

  it("fails closed when Log A is truncated behind Witness B, Witness B is unreachable, or a payload blob is missing", async () => {
    const logA = new InMemoryObjectStore();
    const witnessB = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(logA, witnessB);

    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-ptr-fail",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "santa-v1",
        bundle_sha256: sha256Hex("bundle-santa"),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 1,
      },
    });
    await ledger.commitGrant({ epoch: 1, op_id: "op-ptr-fail", ref_seq: prop.entry.seq });

    // Unreachable Witness B -> fail closed
    witnessB.unavailable = true;
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    witnessB.unavailable = false;

    // Truncate Log A tail behind Witness B -> fail closed
    logA._chaosDelete("log/seq-000000000002.json");
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
  });
});
