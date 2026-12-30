import { describe, expect, it } from "vitest";
import {
  IncompatibleShellError,
  RevokedTokenError,
  SerializedShellCoordinator,
  SettlementFreezeError,
  VercelApiClient,
  VercelProjectSettlementInfo,
} from "../src/coordinator/vercel.js";
import {
  InMemoryObjectStore,
  InMemoryWitnessStore,
  TwoPhaseLedger,
  sha256Hex,
} from "../src/ledger/wal.js";

class FakeVercelApiClient implements VercelApiClient {
  public productionDeploymentId: string | null = "dpl-A";
  public lastAliasRequest: VercelProjectSettlementInfo["lastAliasRequest"] = {
    fromDeploymentId: "dpl-0",
    toDeploymentId: "dpl-A",
    jobStatus: "succeeded",
    requestedAt: 1000,
    type: "promote",
  };
  public validTokens = new Set<string>(["tok-old", "tok-new"]);
  public rollback409Count = 0;
  public settlePollsBeforeDone = 0;
  public neverSettle = false;
  public rollbackCalls: string[] = [];

  private checkToken(token: string) {
    if (!this.validTokens.has(token)) {
      throw new RevokedTokenError(403, "invalidToken");
    }
  }

  async promote(_projectId: string, deploymentId: string, token: string): Promise<{ status: 201 | 202 }> {
    this.checkToken(token);
    this.productionDeploymentId = deploymentId;
    this.lastAliasRequest = {
      fromDeploymentId: "dpl-A",
      toDeploymentId: deploymentId,
      jobStatus: "succeeded",
      requestedAt: 2000,
      type: "promote",
    };
    return { status: 202 };
  }

  async rollback(_projectId: string, deploymentId: string, token: string): Promise<{ status: number }> {
    this.checkToken(token);
    this.rollbackCalls.push(deploymentId);
    if (this.rollback409Count > 0) {
      this.rollback409Count -= 1;
      return { status: 409 };
    }
    this.productionDeploymentId = deploymentId;
    this.lastAliasRequest = {
      fromDeploymentId: "dpl-B",
      toDeploymentId: deploymentId,
      jobStatus: "succeeded",
      requestedAt: 3000,
      type: "rollback",
    };
    return { status: 201 };
  }

  async getSettlementInfo(_projectId: string, token: string): Promise<VercelProjectSettlementInfo> {
    this.checkToken(token);
    if (this.neverSettle) {
      return {
        productionDeploymentId: "dpl-A",
        lastAliasRequest: {
          fromDeploymentId: "dpl-A",
          toDeploymentId: "dpl-B",
          jobStatus: "in-progress",
          requestedAt: 2000,
          type: "promote",
        },
      };
    }
    if (this.settlePollsBeforeDone > 0) {
      this.settlePollsBeforeDone -= 1;
      return {
        productionDeploymentId: "dpl-A",
        lastAliasRequest: {
          fromDeploymentId: "dpl-A",
          toDeploymentId: "dpl-B",
          jobStatus: "pending",
          requestedAt: 2000,
          type: "promote",
        },
      };
    }
    return {
      productionDeploymentId: this.productionDeploymentId,
      lastAliasRequest: this.lastAliasRequest,
    };
  }
}

describe("SerializedShellCoordinator — Astra 6.3 Criterion 1 Proofs", () => {
  it("handles pre-PROPOSE crash + primary-DB-down emergency takeover via ABORT(op_id, ref_intent_id) and 409 backoff", async () => {
    const store = new InMemoryObjectStore();
    const witness = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(store, witness);
    const vercel = new FakeVercelApiClient();
    const coord = new SerializedShellCoordinator("prj_rapt", vercel, store, ledger);

    const baseline = await vercel.getSettlementInfo("prj_rapt", "tok-old");
    await coord.acquireLease({
      holderId: "ci-1",
      tokenId: "tok-old",
      intent: {
        intent_id: "int-100",
        op_id: "op-pre-propose-100",
        publication_rev: 5,
        expected_epoch: 1,
        action: "PROMOTE",
        prev_deployment_id: "dpl-A",
        target_deployment_id: "dpl-B",
        prev_last_alias_request: baseline.lastAliasRequest,
        started_at: new Date().toISOString(),
      },
    });
    await vercel.promote("prj_rapt", "dpl-B", "tok-old");

    // Coordinator crashes BEFORE PROPOSE reaches Log A; operator revokes tok-old & runs takeover
    vercel.validTokens.delete("tok-old");
    await expect(vercel.promote("prj_rapt", "dpl-Z", "tok-old")).rejects.toBeInstanceOf(RevokedTokenError);

    vercel.rollback409Count = 2; // Simulate 2× 409 responses while earlier alias drains
    const res = await coord.recoverOrEmergencyRollback({
      newHolderId: "emergency-owner",
      newTokenId: "tok-new",
      newToken: "tok-new",
      rollbackTargetDeploymentId: "dpl-A",
      rollbackTargetShellVersion: "1.2.0",
      primaryDbRecovered: false,
      activeEditionMinShellVersions: ["1.0.0", "1.2.0"],
    });

    expect(res).toEqual({
      status: "rolled_back",
      opId: "op-pre-propose-100",
      newEpoch: 2,
      productionDeploymentId: "dpl-A",
    });
    expect(vercel.rollbackCalls).toEqual(["dpl-A", "dpl-A", "dpl-A"]);
    expect(await coord.readLease()).toBeNull();
    const dec = await ledger.getDecision("op-pre-propose-100");
    expect(dec?.decision).toBe("ABORT");
    expect(dec?.ref_intent_id).toBe("int-100");
  });

  it("enforces Global §2.2 irrevocability: blocks primary-down rollback & lease release when Log-A COMMIT exists", async () => {
    const store = new InMemoryObjectStore();
    const witness = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(store, witness);
    const vercel = new FakeVercelApiClient();
    const coord = new SerializedShellCoordinator("prj_rapt", vercel, store, ledger);

    const baseline = await vercel.getSettlementInfo("prj_rapt", "tok-old");
    await coord.acquireLease({
      holderId: "ci-2",
      tokenId: "tok-old",
      intent: {
        intent_id: "int-200",
        op_id: "op-committed-200",
        publication_rev: 6,
        expected_epoch: 1,
        action: "PROMOTE",
        prev_deployment_id: "dpl-A",
        target_deployment_id: "dpl-B",
        prev_last_alias_request: baseline.lastAliasRequest,
        started_at: new Date().toISOString(),
      },
    });
    await vercel.promote("prj_rapt", "dpl-B", "tok-old");

    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-committed-200",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "date-book-v1",
        bundle_sha256: sha256Hex("bundle-b"),
        min_shell_version: "2.0.0",
        publication_rev: 6,
        release_epoch: 1,
        approval_id: "appr-200",
      },
    });

    // COMMIT hits Log A, then Witness B & primary DB fail!
    witness.unavailable = true;
    await ledger.commitGrant({ epoch: 1, op_id: "op-committed-200", ref_seq: prop.entry.seq });
    witness.unavailable = false;

    // Primary-DB-down bypass attempts rollback to dpl-A -> MUST BLOCK & RETAIN LEASE!
    const res = await coord.recoverOrEmergencyRollback({
      newHolderId: "emergency-owner",
      newTokenId: "tok-new",
      newToken: "tok-new",
      rollbackTargetDeploymentId: "dpl-A",
      rollbackTargetShellVersion: "1.0.0",
      primaryDbRecovered: false,
      activeEditionMinShellVersions: ["1.0.0"],
    });

    expect(res).toEqual({
      status: "blocked_pending_primary_activation",
      opId: "op-committed-200",
      drivenToWitness: ["op-committed-200"],
    });
    expect(vercel.rollbackCalls).toEqual([]); // NEVER rolled back shell B!
    expect(await coord.readLease()).not.toBeNull(); // Lease RETAINED!
  });

  it("refuses rollback to an incompatible pre-min_shell_version shell", async () => {
    const store = new InMemoryObjectStore();
    const witness = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(store, witness);
    const vercel = new FakeVercelApiClient();
    const coord = new SerializedShellCoordinator("prj_rapt", vercel, store, ledger);

    const baseline = await vercel.getSettlementInfo("prj_rapt", "tok-old");
    await coord.acquireLease({
      holderId: "ci-3",
      tokenId: "tok-old",
      intent: {
        intent_id: "int-300",
        op_id: "op-300",
        publication_rev: 7,
        expected_epoch: 1,
        action: "PROMOTE",
        prev_deployment_id: "dpl-A",
        target_deployment_id: "dpl-B",
        prev_last_alias_request: baseline.lastAliasRequest,
        started_at: new Date().toISOString(),
      },
    });
    await vercel.promote("prj_rapt", "dpl-B", "tok-old");

    await expect(
      coord.recoverOrEmergencyRollback({
        newHolderId: "emergency-owner",
        newTokenId: "tok-new",
        newToken: "tok-new",
        rollbackTargetDeploymentId: "dpl-A",
        rollbackTargetShellVersion: "1.0.0",
        primaryDbRecovered: true,
        activeEditionMinShellVersions: ["1.0.0", "2.1.0"],
      }),
    ).rejects.toBeInstanceOf(IncompatibleShellError);
  });

  it("freezes and retains locks on 3-minute stale Vercel job without positive settlement", async () => {
    const store = new InMemoryObjectStore();
    const witness = new InMemoryWitnessStore();
    const ledger = new TwoPhaseLedger(store, witness);
    const vercel = new FakeVercelApiClient();
    vercel.neverSettle = true;
    const nowMs = Date.UTC(2027, 0, 10, 12, 5, 0);
    const coord = new SerializedShellCoordinator("prj_rapt", vercel, store, ledger, () => new Date(nowMs));

    await expect(
      coord.waitForPositiveSettlement({
        token: "tok-new",
        intent: {
          intent_id: "int-stale",
          op_id: "op-stale",
          publication_rev: 1,
          expected_epoch: 1,
          action: "PROMOTE",
          prev_deployment_id: "dpl-A",
          target_deployment_id: "dpl-B",
          prev_last_alias_request: null,
          started_at: new Date(nowMs - 4 * 60 * 1000).toISOString(),
        },
      }),
    ).rejects.toBeInstanceOf(SettlementFreezeError);
  });
});
