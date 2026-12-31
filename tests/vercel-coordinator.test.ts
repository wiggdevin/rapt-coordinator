import { PlaintextTestCipher } from "./storage/plaintext.js";
import { createStoresFromEnv } from "../src/config/index.js";
import { releaseLease } from "../src/ledger/lease.js";
import { fakeStores, runtime } from "./storage/fakes.js";
import { describe, expect, it, vi } from "vitest";
import {
  IncompatibleShellError, SHELL_LEASE_KEY,
  PrimaryPublicationAdapter,
  PublicationRejectedError,
  RevokedTokenError,
  SerializedShellCoordinator,
  SettlementFreezeError,
  VercelApiClient,
  VercelProjectSettlementInfo,
  compareSemver,
} from "../src/coordinator/vercel.js";
import {
  InMemoryObjectStore, PreconditionFailedError,
  InMemoryWitnessStore, StorageUnavailableError,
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
  public rollbackOutcome: "succeeded" | "failed" | "skipped" = "succeeded";
  public neverSettle = false;
  public rollbackCalls: string[] = [];
  private reqCounter = 1000;

  private checkToken(token: string) {
    if (!this.validTokens.has(token)) {
      throw new RevokedTokenError(403, "invalidToken");
    }
  }

  async promote(_projectId: string, deploymentId: string, token: string): Promise<{ status: number }> {
    this.checkToken(token);
    const prev = this.productionDeploymentId;
    this.productionDeploymentId = deploymentId;
    this.reqCounter += 1000;
    this.lastAliasRequest = {
      fromDeploymentId: prev,
      toDeploymentId: deploymentId,
      jobStatus: "succeeded",
      requestedAt: this.reqCounter,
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
    const prev = this.productionDeploymentId;
    this.reqCounter += 1000;
    if (this.rollbackOutcome === "succeeded") {
      this.productionDeploymentId = deploymentId;
    }
    this.lastAliasRequest = {
      fromDeploymentId: prev,
      toDeploymentId: deploymentId,
      jobStatus: this.rollbackOutcome,
      requestedAt: this.reqCounter,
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
          requestedAt: this.reqCounter + 500,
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

describe("compareSemver", () => {
  it.each([
    ["1.0.0-2", "1.0.0-10"], ["1.0.0-1", "1.0.0--"],
    ["1.01.0", "1.2.0"], ["1.0.01", "1.0.2"], ["1.2", "1.2.1"],
    ["1.2.3-01", "1.2.3-2"], ["1.0.0-010", "1.0.0-99"],
    ["1.2.3-", "1.2.3"], ["1.2.3-+b", "1.2.3"], ["1.2.0", "1.2.3."],
    ["1.0.0-rc-1", "1.0.0-rc-2"],
    ["1.0.0-rc-1", "1.0.0"],
    ["1.0.0+build.1", "1.0.1"],
    ["1.0.0-rc.1+build.7", "1.0.0-rc.2"],
    ["1.0.0-Z", "1.0.0-a"],
    ["1.0.0-9007199254740992", "1.0.0-9007199254740993"],
    ["1.0.9007199254740992", "1.0.9007199254740993"],
  ])("orders %s before %s", (earlier, later) => {
    expect(compareSemver(earlier, later)).toBeLessThan(0);
    expect(compareSemver(later, earlier)).toBeGreaterThan(0);
  });

  it.each([["1.2", "1.2.0"], ["1", "1.0.0"], ["1.2.3-1", "1.2.3-01"]])(
    "compares legacy equivalents %s and %s both ways", (a, b) => {
      expect(compareSemver(a, b)).toBe(0);
      expect(compareSemver(b, a)).toBe(0);
    },
  );

  it.each([
    ["1.0.0+build.1", "1.0.0+build.2"],
    ["1.0.0+build-1", "1.0.0"],
    ["1.0.0-rc-1.2+build.3", "1.0.0-rc-1.2"],
  ])("ignores build metadata in %s and %s", (a, b) => {
    expect(compareSemver(a, b)).toBe(0);
  });
});

describe.each([
  { name: "memory", stores: () => ({ logA: new InMemoryObjectStore(), witnessB: new InMemoryWitnessStore() }) },
  { name: "R2 + B2", stores: () => fakeStores() },
])("SerializedShellCoordinator $name", ({ stores }) => {
  it("executes coordinated forward publication and auto-reverts shell on concurrent withdrawal", async () => {
    const { logA: store, witnessB: witness } = stores();
    const ledger = new TwoPhaseLedger(store, witness, { cipher: new PlaintextTestCipher() });
    const vercel = new FakeVercelApiClient();
    const coord = new SerializedShellCoordinator("prj_rapt", vercel, store, ledger);

    let checkCount = 0;
    const activated: string[] = [];
    const primary: PrimaryPublicationAdapter = {
      async validatePreconditions() {
        checkCount += 1;
        return checkCount === 2 ? { ok: false, reason: "concurrent_withdrawal" } : { ok: true };
      },
      async activatePointerAndConsumeApproval(p) {
        activated.push(p.approvalId);
      },
      async isPointerActivatedAndApprovalConsumed(id) {
        return activated.includes(id);
      },
      async revertEditionPointersBeforeShellRollback() {},
    };

    await expect(
      coord.executeForwardPublication({
        holderId: "ci-pub",
        tokenId: "tok-new",
        token: "tok-new",
        opId: "op-fwd-1",
        intentId: "int-fwd-1",
        minShellVersion: "1.0.0",
        publicationRev: 1,
        pollIntervalMs: 0,
        retryBackoffMs: 0,
        primary,
        approval: Object.freeze({
          approval_id: "appr-fwd-1",
          edition_id: "date-book-v1",
          release_epoch: 1,
          git_sha: "abc1234",
          deployment_id: "dpl-B",
          env_config_digest: sha256Hex("env"),
          bundle_sha256: sha256Hex("bundle"),
          release_rev: 1,
          rights_rev: 1,
          receipt_id: "rcpt-1",
          proposer_id: "ci-bot",
          approver_id: "devin-passkey",
          pre_signed_rollback_targets: ["dpl-A"],
          nonce: "n1",
          issued_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          signature: "sig-ok",
        }),
      }),
    ).rejects.toBeInstanceOf(PublicationRejectedError);

    expect(vercel.productionDeploymentId).toBe("dpl-A"); // Cleanly reverted!
    expect(await coord.readLease()).toBeNull();
    expect(JSON.parse((await store.get(SHELL_LEASE_KEY))!.body).state).toBe("released");
    expect((await ledger.getDecision("op-fwd-1"))?.record.decision).toBe("ABORT");
  });

  it("handles pre-PROPOSE vs post-PROPOSE ABORT accurately and refuses unwitnessed EPOCH_INCREMENT or failed rollback", async () => {
    const { logA: store, witnessB: witness } = stores();
    const ledger = new TwoPhaseLedger(store, witness, { cipher: new PlaintextTestCipher() });
    const vercel = new FakeVercelApiClient();
    const coord = new SerializedShellCoordinator("prj_rapt", vercel, store, ledger);

    const baseline = await vercel.getSettlementInfo("prj_rapt", "tok-old");
    await coord.acquireLease({
      holderId: "ci-1",
      tokenId: "tok-old",
      intent: {
        intent_id: "int-100",
        op_id: "op-post-propose-100",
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

    // Write a PROPOSE so recovery MUST use ref_seq (not ref_intent_id!)
    const prop = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-post-propose-100",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "date-book-v1",
        bundle_sha256: sha256Hex("b"),
        min_shell_version: "1.0.0",
        publication_rev: 5,
        release_epoch: 1,
      },
    });

    // If rollback terminates as 'failed', MUST retain lease and throw SettlementFreezeError!
    vercel.rollbackOutcome = "failed";
    await expect(
      coord.recoverOrEmergencyRollback({
        newHolderId: "emergency-owner",
        newTokenId: "tok-new",
        newToken: "tok-new",
        rollbackTargetDeploymentId: "dpl-A",
        rollbackTargetShellVersion: "1.2.0",
        primaryDbRecovered: false,
        activeEditionMinShellVersions: ["1.0.0"],
        pollIntervalMs: 0,
        retryBackoffMs: 0,
      }),
    ).rejects.toBeInstanceOf(SettlementFreezeError);

    expect(await coord.readLease()).not.toBeNull(); // Lease RETAINED on failed rollback!
    const dec = await ledger.getDecision("op-post-propose-100");
    expect(dec?.record.decision).toBe("ABORT");
    expect(dec?.record.ref_seq).toBe(prop.entry.seq); // Correctly referenced PROPOSE ref_seq!
  });

  it("blocks rollback even when primaryDbRecovered=true unless primaryPointerActivatedAndApprovalConsumed=true", async () => {
    const { logA: store, witnessB: witness } = stores();
    const ledger = new TwoPhaseLedger(store, witness, { cipher: new PlaintextTestCipher() });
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
        bundle_sha256: sha256Hex("b2"),
        min_shell_version: "2.0.0",
        publication_rev: 6,
        release_epoch: 1,
        approval_id: "appr-200",
      },
    });
    await ledger.commitGrant({ epoch: 1, op_id: "op-committed-200", ref_seq: prop.entry.seq });

    const res = await coord.recoverOrEmergencyRollback({
      newHolderId: "emergency-owner",
      newTokenId: "tok-new",
      newToken: "tok-new",
      rollbackTargetDeploymentId: "dpl-A",
      rollbackTargetShellVersion: "2.0.0",
      primaryDbRecovered: true,
      primaryPointerActivatedAndApprovalConsumed: false, // NOT yet activated!
      activeEditionMinShellVersions: ["2.0.0"],
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    });

    expect(res.status).toBe("blocked_pending_primary_activation");
    expect(vercel.rollbackCalls).toEqual([]);
    expect(await coord.readLease()).not.toBeNull();
  });

  it("handles semver prerelease ordering and incompatible shell refusal correctly", async () => {
    expect(compareSemver("1.0.0-alpha", "1.0.0")).toBeLessThan(0);
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareSemver("2.0.0", "1.9.9")).toBeGreaterThan(0);

    const { logA: store, witnessB: witness } = stores();
    const ledger = new TwoPhaseLedger(store, witness, { cipher: new PlaintextTestCipher() });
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
        rollbackTargetShellVersion: "1.0.0-rc.1",
        primaryDbRecovered: true,
        activeEditionMinShellVersions: ["1.0.0"],
        pollIntervalMs: 0,
        retryBackoffMs: 0,
      }),
    ).rejects.toBeInstanceOf(IncompatibleShellError);
  });

  it("aborts post-PROPOSE and rolls back shell if withdrawal occurs between PROPOSE and COMMIT", async () => {
    const { logA: store, witnessB: witness } = stores();
    const ledger = new TwoPhaseLedger(store, witness, { cipher: new PlaintextTestCipher() });
    const vercel = new FakeVercelApiClient();
    const coord = new SerializedShellCoordinator("prj_rapt", vercel, store, ledger);

    let checkCount = 0;
    const primary: PrimaryPublicationAdapter = {
      async validatePreconditions() {
        checkCount += 1;
        // 1 = pre-check, 2 = post-shell check, 3 = post-PROPOSE pre-COMMIT check!
        if (checkCount === 3) {
          await ledger.recordRestriction({
            epoch: 1,
            op_id: "op-wd-during-propose",
            op_type: "WITHDRAW_EDITION",
            payload: { edition_id: "date-book-v1" },
          });
          return { ok: false, reason: "withdrawn_after_propose" };
        }
        return { ok: true };
      },
      async activatePointerAndConsumeApproval() {
        throw new Error("MUST NOT activate withdrawn edition!");
      },
      async isPointerActivatedAndApprovalConsumed() {
        return false;
      },
      async revertEditionPointersBeforeShellRollback() {},
    };

    await expect(
      coord.executeForwardPublication({
        holderId: "ci-pub",
        tokenId: "tok-new",
        token: "tok-new",
        opId: "op-fwd-postprop",
        intentId: "int-fwd-postprop",
        minShellVersion: "1.0.0",
        publicationRev: 2,
        pollIntervalMs: 0,
        retryBackoffMs: 0,
        primary,
        approval: Object.freeze({
          approval_id: "appr-postprop",
          edition_id: "date-book-v1",
          release_epoch: 1,
          git_sha: "def5678",
          deployment_id: "dpl-B",
          env_config_digest: sha256Hex("env"),
          bundle_sha256: sha256Hex("bundle"),
          release_rev: 2,
          rights_rev: 1,
          receipt_id: "rcpt-2",
          proposer_id: "ci-bot",
          approver_id: "devin-passkey",
          pre_signed_rollback_targets: ["dpl-A"],
          nonce: "n2",
          issued_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          signature: "sig-ok",
        }),
      }),
    ).rejects.toBeInstanceOf(PublicationRejectedError);

    expect(vercel.productionDeploymentId).toBe("dpl-A"); // Shell rolled back cleanly!
    expect(await coord.readLease()).toBeNull();
    expect(JSON.parse((await store.get(SHELL_LEASE_KEY))!.body).state).toBe("released");
    const dec = await ledger.getDecision("op-fwd-postprop");
    expect(dec?.record.decision).toBe("ABORT");
    expect(dec?.record.ref_seq).toBeDefined();
  });

  it("orders numeric SemVer prereleases accurately (rc.2 < rc.10) and checks primary adapter directly for the exact op approval", async () => {
    expect(compareSemver("1.0.0-rc.2", "1.0.0-rc.10")).toBeLessThan(0);
    expect(compareSemver("1.0.0-rc.10", "1.0.0-rc.2")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0-1", "1.0.0-alpha")).toBeLessThan(0);

    const { logA: store, witnessB: witness } = stores();
    const ledger = new TwoPhaseLedger(store, witness, { cipher: new PlaintextTestCipher() });
    const vercel = new FakeVercelApiClient();
    const coord = new SerializedShellCoordinator("prj_rapt", vercel, store, ledger);

    // Earlier committed edition with a DIFFERENT approvalId
    const pEarlier = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-earlier-ed",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "earlier-ed",
        bundle_sha256: sha256Hex("b-earlier"),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 1,
        approval_id: "appr-earlier",
      },
    });
    await ledger.commitGrant({ epoch: 1, op_id: "op-earlier-ed", ref_seq: pEarlier.entry.seq });

    const baseline = await vercel.getSettlementInfo("prj_rapt", "tok-old");
    await coord.acquireLease({
      holderId: "ci-4",
      tokenId: "tok-old",
      intent: {
        intent_id: "int-400",
        op_id: "op-target-400",
        publication_rev: 2,
        expected_epoch: 1,
        action: "PROMOTE",
        prev_deployment_id: "dpl-A",
        target_deployment_id: "dpl-B",
        prev_last_alias_request: baseline.lastAliasRequest,
        started_at: new Date().toISOString(),
      },
    });
    await vercel.promote("prj_rapt", "dpl-B", "tok-old");

    const pTarget = await ledger.proposeGrant({
      epoch: 1,
      op_id: "op-target-400",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "target-ed",
        bundle_sha256: sha256Hex("b-target"),
        min_shell_version: "1.0.0",
        publication_rev: 2,
        release_epoch: 1,
        approval_id: "appr-target-400",
      },
    });
    await ledger.commitGrant({ epoch: 1, op_id: "op-target-400", ref_seq: pTarget.entry.seq });

    const queriedApprovals: string[] = [];
    const primary: PrimaryPublicationAdapter = {
      async validatePreconditions() {
        return { ok: true };
      },
      async activatePointerAndConsumeApproval() {},
      async isPointerActivatedAndApprovalConsumed(id) {
        queriedApprovals.push(id);
        return id === "appr-earlier"; // Earlier is active, target is NOT!
      },
      async revertEditionPointersBeforeShellRollback() {},
    };

    const res = await coord.recoverOrEmergencyRollback({
      newHolderId: "emergency-owner",
      newTokenId: "tok-new",
      newToken: "tok-new",
      rollbackTargetDeploymentId: "dpl-A",
      rollbackTargetShellVersion: "1.0.0",
      primaryDbRecovered: true,
      primaryPointerActivatedAndApprovalConsumed: true, // Caller lied — primary adapter MUST override!
      primary,
      activeEditionMinShellVersions: ["1.0.0"],
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    });

    expect(queriedApprovals).toEqual(["appr-target-400"]);
    expect(res.status).toBe("blocked_pending_primary_activation");
  });
});

it("recovers a lost lease ACK and fences a stale release without DELETE", async () => {
  const { fake, env } = fakeStores();
  const { logA, witnessB, cipher } = createStoresFromEnv(env, {
    ...runtime, fetch: async (req) => {
      const result = await fake.fetch(req);
      if (req.method === "PUT" && result.ok) throw new Error("lost ACK");
      return result;
    },
  });
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  const coord = new SerializedShellCoordinator("fixture", new FakeVercelApiClient(), logA, ledger, runtime.now);
  const args = { holderId: "holder", tokenId: "fixture", intent: {
    intent_id: "attempt", op_id: "op", publication_rev: 1, expected_epoch: 1,
    action: "PROMOTE" as const, prev_deployment_id: "a", target_deployment_id: "b",
    prev_last_alias_request: null, started_at: runtime.now().toISOString(),
  } };
  const first = await coord.acquireLease(args);
  await expect(coord.acquireLease({ ...args, holderId: "other" })).rejects.toBeInstanceOf(PreconditionFailedError);
  await releaseLease(logA, SHELL_LEASE_KEY, 1, first.etag);
  expect(await coord.readLease()).toBeNull();
  const second = await coord.acquireLease(args);
  expect(second.lease.lease_generation).toBe(2);
  await expect(releaseLease(logA, SHELL_LEASE_KEY, 1, first.etag)).rejects.toBeInstanceOf(PreconditionFailedError);
  expect(await coord.readLease()).toEqual(second);
  expect(fake.requests.some((r) => r.method === "DELETE")).toBe(false);
});

function publication() {
  const { fake, logA, witnessB, cipher } = fakeStores();
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  const provider = new FakeVercelApiClient();
  const coord = new SerializedShellCoordinator("fixture", provider, logA, ledger);
  let consumed = false;
  const primary: PrimaryPublicationAdapter = {
    async validatePreconditions() { return { ok: true }; },
    async activatePointerAndConsumeApproval(p) {
      expect(await coord.readLease()).not.toBeNull();
      consumed = p.approvalId === "approval" && p.editionId === "ed" && p.bundleSha256 === sha256Hex("bundle");
    },
    async isPointerActivatedAndApprovalConsumed() { return consumed; },
    async revertEditionPointersBeforeShellRollback() {},
  };
  const forward = (minShellVersion = "1.0.0") => coord.executeForwardPublication({
    holderId: "owner", tokenId: "tok-old", token: "tok-old", opId: "forward", intentId: "intent",
    minShellVersion, publicationRev: 1, pollIntervalMs: 0, retryBackoffMs: 0, primary,
    approval: {
      approval_id: "approval", edition_id: "ed", release_epoch: 1, git_sha: "abc1234", deployment_id: "dpl-B",
      env_config_digest: sha256Hex("env"), bundle_sha256: sha256Hex("bundle"), release_rev: 1, rights_rev: 1,
      receipt_id: "receipt", proposer_id: "author", approver_id: "owner", pre_signed_rollback_targets: ["dpl-A"],
      ...{ issued_at: new Date().toISOString() },
      nonce: "nonce", expires_at: new Date(Date.now() + 3600000).toISOString(), signature: "fixture",
    },
  });
  const recover = (adapter?: PrimaryPublicationAdapter, recovered = true) => coord.recoverOrEmergencyRollback({
    newHolderId: "owner", newTokenId: "tok-new", newToken: "tok-new", rollbackTargetDeploymentId: "dpl-A",
    rollbackTargetShellVersion: "1.0.0", primary: adapter, primaryDbRecovered: recovered, primaryPointerActivatedAndApprovalConsumed: true,
    activeEditionMinShellVersions: [], pollIntervalMs: 0, retryBackoffMs: 0,
  });
  return { fake, ledger, provider, coord, primary, forward, recover, consumed: () => consumed };
}

it.each(["success", "throws", "unconfirmed"])("holds the lease through withdrawn COMMIT activation (%s)", async mode => {
  const { fake, ledger, provider, coord, primary, forward, consumed } = publication();
  const commit = ledger.commitGrant.bind(ledger);
  ledger.commitGrant = async params => {
    const result = await commit(params);
    await ledger.recordRestriction({ op_type: "WITHDRAW_EDITION", epoch: 1, op_id: "withdraw", payload: { edition_id: "ed" } });
    return result;
  };
  if (mode !== "success") primary.activatePointerAndConsumeApproval = async () => {
    if (mode === "throws") throw new Error("primary unavailable");
  };
  await expect(forward()).rejects.toThrow();
  expect(consumed()).toBe(mode === "success");
  expect((await coord.readLease()) !== null).toBe(mode !== "success");
  expect((await ledger.reconstruct()).withdrawnEditions.has("ed")).toBe(true);
  expect(provider.productionDeploymentId).toBe("dpl-B");
  expect(fake.requests.some(r => r.method === "DELETE")).toBe(false);
});

it.each(["repaired", "pending", "inactive"])("rechecks a late COMMIT before rollback (%s)", async mode => {
  const { ledger, coord, fake, forward, recover, provider } = publication();
  ledger.commitGrant = async () => { throw new Error("pause"); };
  await expect(forward()).rejects.toThrow("pause");
  const reconcile = ledger.reconcilePendingDecisions.bind(ledger);
  let calls = 0;
  ledger.reconcilePendingDecisions = async epoch => {
    if (++calls === 1) {
      const result = await reconcile(epoch);
      await ledger.writeAtomicDecision({ op_id: "forward", decision: "COMMIT", ref_seq: 1 });
      return result;
    }
    return mode === "pending" ? { drivenCommits: [], drivenAborts: [] } : reconcile(epoch);
  };
  if (mode === "inactive") {
    const reconstruct = ledger.reconstruct.bind(ledger);
    ledger.reconstruct = async () => ({ ...await reconstruct(), editions: new Map() });
  }
  if (mode === "repaired") {
    expect((await recover()).status).toBe("rolled_back");
    expect(calls).toBe(2);
    expect((await ledger.reconstruct()).pendingLogACommits.size).toBe(0);
    expect(fake.requests.some(r => r.method === "DELETE")).toBe(false);
  } else {
    await expect(recover()).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(await coord.readLease()).not.toBeNull();
    expect(provider.rollbackCalls).toEqual([]);
  }
});

it("releases a live publication by a marker only", async () => {
  const { fake, forward } = publication();
  expect((await forward()).status).toBe("LIVE_VERIFIED");
  expect(JSON.parse(fake.r2.get(SHELL_LEASE_KEY)!.body).state).toBe("released");
});

describe.each(["failed", "skipped"] as const)("%s promotion", outcome => {
  function promoteWithLiveTarget(live: string | null) {
    const fixture = publication();
    const { provider } = fixture;
    const promote = provider.promote.bind(provider);
    provider.promote = async (...args) => {
      const result = await promote(...args);
      provider.lastAliasRequest!.jobStatus = outcome;
      provider.productionDeploymentId = live;
      return result;
    };
    return fixture;
  }

  it("releases the lease when production stays on the previous deployment", async () => {
    const { forward, fake } = promoteWithLiveTarget("dpl-A");
    await expect(forward()).rejects.toBeInstanceOf(PublicationRejectedError);
    expect(JSON.parse(fake.r2.get(SHELL_LEASE_KEY)!.body).state).toBe("released");
  });

  it.each(["dpl-B", "dpl-C", null])("freezes and retains the lease when production is %s", async live => {
    const { forward, coord, provider, consumed } = promoteWithLiveTarget(live);
    await expect(forward()).rejects.toBeInstanceOf(SettlementFreezeError);
    const held = await coord.readLease();
    expect(held?.lease.intent.intent_id).toBe("intent");
    expect(consumed()).toBe(false);
    expect(provider.rollbackCalls).toEqual([]);
  });
});

const legacyMinimums = [
  "v1.0.0", "01.0.0", "1.x", "unknown", ">=1.0.0", "", "1.2.3.", "１.０.０", " 1.0.0", "1.0.0 ",
];

it.each([...legacyMinimums, "1", "1.2", "1.0.0-01", "1.0.0-", "1.0.0-+b", "1.0.0-a..b", "1.0.0+b..c"])(
  "refuses malformed publication minimum %j before taking a lease", async minimum => {
    const { forward, provider, fake } = publication();
    const promote = vi.spyOn(provider, "promote");
    await expect(forward(minimum)).rejects.toThrow("Invalid minShellVersion " + JSON.stringify(minimum));
    expect(fake.r2.has(SHELL_LEASE_KEY)).toBe(false);
    expect(promote).not.toHaveBeenCalled();
  },
);

it.each(["1.0.0--", "1.0.0-rc-1.0+01", "1.0.0-01a+build.5"])("allows valid publication minimum %s", async minimum => {
  expect((await publication().forward(minimum)).status).toBe("LIVE_VERIFIED");
});

async function heldMutation(action: "PROMOTE" | "ROLLBACK") {
  const f = publication();
  const intent = {
    intent_id: "held", op_id: "held-op", publication_rev: 1, expected_epoch: 1, action,
    prev_deployment_id: "dpl-A", target_deployment_id: "dpl-B",
    prev_last_alias_request: f.provider.lastAliasRequest, started_at: new Date().toISOString(),
  };
  await f.coord.acquireLease({ holderId: "publisher", tokenId: "release", intent });
  await f.provider.promote("fixture", "dpl-B", "tok-old");
  f.provider.lastAliasRequest!.type = action === "PROMOTE" ? "promote" : "rollback";
  return { ...f, intent };
}

describe.each(["failed", "skipped"] as const)("%s terminal job", outcome => {
  it.each(["dpl-A", "dpl-B", "dpl-C", null])("allows operator rollback with live target %s", async live => {
    const { provider, recover, coord } = await heldMutation("PROMOTE");
    provider.lastAliasRequest!.jobStatus = outcome;
    provider.productionDeploymentId = live;
    // A missing production read still permits a POST. Its job reports the actual source.
    if (live === null) {
      const rollback = provider.rollback.bind(provider);
      provider.rollback = async (...args) => {
        provider.productionDeploymentId = "dpl-B";
        return rollback(...args);
      };
    }
    await expect(recover()).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-A" });
    expect(provider.rollbackCalls).toEqual(["dpl-A"]);
    expect(await coord.readLease()).toBeNull();
  });

  it.each(["dpl-C", null])("settles a held rollback on the first poll with live target %s", async live => {
    const { provider, coord, intent } = await heldMutation("ROLLBACK");
    provider.lastAliasRequest!.jobStatus = outcome;
    provider.productionDeploymentId = live;
    const read = vi.spyOn(provider, "getSettlementInfo");
    await expect(coord.waitForPositiveSettlement({ intent, token: "tok-new", maxPolls: 1 }))
      .resolves.toMatchObject({ settled: true, outcome, productionDeploymentId: live });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ...legacyMinimums.map(min => [min === "1.2.3." ? "1.2.3" : "1.2.0", min] as const),
  ["v2.0.0", "v1.0.0"], ["01.2.0", "1.0.0"], ["1.2.x", "1.2.0"],
] as const)("recovers target %j with legacy active minimum %j", async (target, minimum) => {
  const { coord, provider } = await heldMutation("PROMOTE");
  await expect(coord.recoverOrEmergencyRollback({
    newHolderId: "operator", newTokenId: "replacement", newToken: "tok-new", rollbackTargetDeploymentId: "dpl-A",
    rollbackTargetShellVersion: target, primaryDbRecovered: false, activeEditionMinShellVersions: [minimum],
    pollIntervalMs: 0, retryBackoffMs: 0,
  })).resolves.toMatchObject({ status: "rolled_back" });
  expect(provider.rollbackCalls).toEqual(["dpl-A"]);
});

it("recovers a witnessed pointer withdrawn between PROPOSE and COMMIT after a primary crash", async () => {
  const { ledger, coord, forward, primary, recover, provider } = publication();
  const commit = ledger.commitGrant.bind(ledger);
  ledger.commitGrant = async params => {
    await ledger.recordRestriction({ op_type: "WITHDRAW_EDITION", epoch: 1, op_id: "withdraw", payload: { edition_id: "ed" } });
    return commit(params);
  };
  primary.activatePointerAndConsumeApproval = async () => { throw new Error("primary down"); };
  await expect(forward()).rejects.toThrow("primary down");
  const checkDenied = async () => {
    const state = await ledger.reconstruct();
    expect(state.withdrawnEditions.has("ed")).toBe(true);
    expect(state.editions.has("ed")).toBe(false);
  };
  expect((await ledger.reconstruct()).witnessedSeq).toBe(3);
  await checkDenied();
  expect((await recover(primary)).status).toBe("blocked_pending_primary_activation");
  expect(provider.rollbackCalls).toEqual([]);
  expect(await coord.readLease()).not.toBeNull();
  await checkDenied();
  primary.isPointerActivatedAndApprovalConsumed = async id => id === "approval";
  expect((await recover(primary)).status).toBe("rolled_back");
  expect(await coord.readLease()).toBeNull();
  await checkDenied();
});

it.each(["bundle", "approval", "unconsumed", "missing", "unwitnessed"])("freezes on %s COMMIT evidence", async fault => {
  const { ledger, forward, primary, recover, coord, provider } = publication();
  primary.activatePointerAndConsumeApproval = async () => { throw new Error("pause"); };
  await expect(forward()).rejects.toThrow("pause");
  const reconstruct = ledger.reconstruct.bind(ledger);
  ledger.reconstruct = async () => {
    const state = await reconstruct();
    const pointer = state.editions.get("ed")!;
    if (fault === "bundle") pointer.bundle_sha256 = sha256Hex("different");
    if (fault === "approval") {
      pointer.approval_id = "other";
      state.consumedApprovals.add("other");
    }
    if (fault === "unconsumed") state.consumedApprovals.clear();
    if (fault === "unwitnessed") state.witnessedSeq = 1;
    return state;
  };
  if (fault === "missing") ledger.findSequencedDecisionForOp = async () => null;
  await expect(recover()).rejects.toBeInstanceOf(SettlementFreezeError);
  expect(provider.rollbackCalls).toEqual([]);
  expect(await coord.readLease()).not.toBeNull();
});

it("drives a COMMIT arriving between decision lookup and reconstruction and reports it while primary is down", async () => {
  const { ledger, forward, recover, provider } = publication();
  ledger.commitGrant = async () => { throw new Error("pause"); };
  await expect(forward()).rejects.toThrow("pause");
  const get = ledger.getDecision.bind(ledger);
  ledger.getDecision = async id => {
    const decision = await get(id);
    ledger.getDecision = get;
    await ledger.writeAtomicDecision({ decision: "COMMIT", op_id: id, ref_seq: 1 });
    return decision;
  };
  expect(await recover(undefined, false)).toMatchObject({
    status: "blocked_pending_primary_activation", drivenCommits: ["forward"],
  });
  expect(provider.rollbackCalls).toEqual([]);
});

it("rejects a release marker missing its nonce", async () => {
  const { coord, fake } = publication();
  fake.r2.set(SHELL_LEASE_KEY, { body: JSON.stringify({ state: "released", generation: 1 }), etag: '"marker"' });
  await expect(coord.readLease()).rejects.toMatchObject({ name: "RecoveryFailClosedError" });
});

it.each([
  ["orphan", false, true], ["sequenced", false, false], ["sequenced", false, true],
  ["orphan", true, true], ["sequenced", true, false],
] as const)("honours a late %s COMMIT (witness offline %s, activated %s)", async (mode, offline, activated) => {
  const { ledger, forward, fake, provider, coord } = publication();
  const commit = ledger.commitGrant.bind(ledger);
  ledger.commitGrant = async () => { throw new Error("pause"); };
  await expect(forward()).rejects.toThrow("pause");
  const reconstruct = vi.spyOn(ledger, "reconstruct");
  const abort = vi.spyOn(ledger, "abortGrant");
  const get = ledger.getDecision.bind(ledger);
  let reconstructedBeforeDecision = false;
  ledger.getDecision = async id => {
    const result = await get(id);
    ledger.getDecision = get;
    reconstructedBeforeDecision = reconstruct.mock.calls.length > 0;
    if (mode === "orphan") await ledger.writeAtomicDecision({ decision: "COMMIT", op_id: id, ref_seq: 1 });
    else await commit({ epoch: 1, op_id: id, ref_seq: 1 });
    fake.unavailable = offline;
    return result;
  };
  const recovery = coord.recoverOrEmergencyRollback({
    newHolderId: "owner", newTokenId: "tok-new", newToken: "tok-new", rollbackTargetDeploymentId: "dpl-A",
    rollbackTargetShellVersion: activated ? "1.0.0" : "0.9.0", primaryDbRecovered: activated,
    primaryPointerActivatedAndApprovalConsumed: activated, activeEditionMinShellVersions: ["1.0.0"],
    pollIntervalMs: 0, retryBackoffMs: 0,
  });
  if (offline) await expect(recovery).rejects.toBeInstanceOf(StorageUnavailableError);
  else expect((await recovery).status).toBe(activated ? "rolled_back" : "blocked_pending_primary_activation");
  expect(reconstructedBeforeDecision).toBe(true);
  expect(abort).not.toHaveBeenCalled();
  if (offline || !activated) {
    expect(provider.rollbackCalls).toEqual([]);
    expect(await coord.readLease()).not.toBeNull();
  } else expect(await coord.readLease()).toBeNull();
});

it("skips abortGrant when recovery observes an existing ABORT", async () => {
  const { ledger, forward, recover } = publication();
  ledger.commitGrant = async () => { throw new Error("pause"); };
  await expect(forward()).rejects.toThrow("pause");
  await ledger.abortGrant({ epoch: 1, op_id: "forward", ref_seq: 1 });
  const abort = vi.spyOn(ledger, "abortGrant");
  expect((await recover()).status).toBe("rolled_back");
  expect(abort).not.toHaveBeenCalled();
});

it("skips a late ABORT between the mutex and sequence reads", async () => {
  const { ledger, forward, recover } = publication();
  ledger.commitGrant = async () => { throw new Error("pause"); };
  await expect(forward()).rejects.toThrow("pause");
  const abort = ledger.abortGrant.bind(ledger);
  const find = ledger.findSequencedDecisionForOp.bind(ledger);
  vi.spyOn(ledger, "findSequencedDecisionForOp").mockImplementationOnce(async id => {
    await abort({ epoch: 1, op_id: id, ref_seq: 1 });
    return find(id);
  });
  const repeated = vi.spyOn(ledger, "abortGrant");
  expect((await recover()).status).toBe("rolled_back");
  expect(repeated).not.toHaveBeenCalled();
});

/** Record actual durable boundaries, including the provider and witness writes. */
function dispatchFixture() {
  const trace: string[] = [];
  const bodies: string[] = [];
  let fault: { index: number; when: "before" | "after" | "lost" } | undefined;
  let fired = false;
  async function write<T>(name: string, apply: () => Promise<T>): Promise<T> {
    const index = trace.push(name) - 1;
    const when = index === fault?.index ? fault.when : undefined;
    if (when) fired = true;
    if (when === "before") throw new Error("crash");
    const result = await apply();
    if (when === "after") throw new Error("crash");
    if (when === "lost") throw new StorageUnavailableError("lost acknowledgement");
    return result;
  }
  function label(key: string, body: string) {
    if (key !== SHELL_LEASE_KEY) return key.split("/")[0]!;
    bodies.push(body);
    const lease = JSON.parse(body);
    return "lease/" + (lease.dispatch?.phase ?? lease.state ?? "legacy");
  }
  class Log extends InMemoryObjectStore {
    override putIfAbsent(key: string, body: string) {
      return write(label(key, body), () => super.putIfAbsent(key, body));
    }
    override putIfMatch(key: string, body: string, etag: string) {
      return write(label(key, body), () => super.putIfMatch(key, body, etag));
    }
  }
  class Witness extends InMemoryWitnessStore {
    protected override append(seq: number, body: string) {
      return write("witness", () => super.append(seq, body));
    }
  }
  const log = new Log();
  const witness = new Witness();
  const api = new FakeVercelApiClient();
  const accepted: string[] = [];
  const alerts = vi.fn();
  const verify = vi.fn(async () => true);
  let time = Date.parse("2026-12-30T00:00:00Z");
  const now = () => new Date(time);
  const ledger = () => new TwoPhaseLedger(log, witness, { now, cipher: new PlaintextTestCipher() });
  const open = () => new SerializedShellCoordinator("project", api, log, ledger(), now, {
    onUncertainDispatch: alerts, verifyEmergencyAuthorization: verify,
  });
  for (const action of ["promote", "rollback"] as const) {
    const mutate = api[action].bind(api);
    api[action] = (...args) => write(action, async () => {
      const result = await mutate(...args);
      if (result.status < 300) accepted.push(action);
      return result;
    });
  }
  let activated = false;
  const primary: PrimaryPublicationAdapter = {
    async validatePreconditions() { return { ok: true }; },
    async activatePointerAndConsumeApproval() { await write("activate", async () => { activated = true; }); },
    async isPointerActivatedAndApprovalConsumed() { return activated; },
    async revertEditionPointersBeforeShellRollback() { await write("pointers", async () => {}); },
  };
  const options = { token: "tok-old", tokenId: "release", holderId: "publisher", pollIntervalMs: 0, retryBackoffMs: 0 };
  const publication = {
    ...options, opId: "op", intentId: "intent", publicationRev: 1, minShellVersion: "1.0.0", primary,
    approval: {
      approval_id: "approval", edition_id: "ed", release_epoch: 1, git_sha: "abc1234", deployment_id: "dpl-B",
      env_config_digest: sha256Hex("env"), bundle_sha256: sha256Hex("bundle"), release_rev: 1, rights_rev: 1,
      receipt_id: "receipt", proposer_id: "author", approver_id: "owner", pre_signed_rollback_targets: ["dpl-A"],
      issued_at: now().toISOString(), expires_at: new Date(time + 3600_000).toISOString(),
      nonce: "once", signature: "fixture-signature",
    },
  };
  const recovery = {
    newHolderId: "operator", newToken: "tok-new", newTokenId: "replacement", primary,
    primaryDbRecovered: true, rollbackTargetDeploymentId: "dpl-A", rollbackTargetShellVersion: "1.0.0",
    activeEditionMinShellVersions: ["1.0.0"], pollIntervalMs: 0, retryBackoffMs: 0,
  };
  const emergency = {
    ...options, primary, primaryDbRecovered: true,
    rollbackTargetDeploymentId: "dpl-C", rollbackTargetShellVersion: "1.0.0", activeEditionMinShellVersions: ["1.0.0"],
    authorization: {
      project_id: "project", source_deployment_id: "dpl-A", target_deployment_id: "dpl-C",
      target_shell_version: "1.0.0", lease_generation: 1, expected_epoch: 0,
      expires_at: publication.approval.expires_at, nonce: "once", signature: "fixture-signature",
    },
  };
  const publish = () => open().executeForwardPublication(publication);
  const resume = () => open().executeForwardPublication({
    ...publication, resume: true, holderId: "replacement", token: "tok-new", tokenId: "replacement",
  });
  const recover = () => open().recoverOrEmergencyRollback(recovery);
  const standalone = () => open().standaloneEmergencyRollback(emergency);
  const interrupt = async () => {
    const check = vi.spyOn(primary, "validatePreconditions");
    check.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error("pre-propose"));
    await expect(publish()).rejects.toThrow("pre-propose");
    check.mockRestore();
  };
  return {
    open, api, ledger, log, witness, alerts, verify, primary, accepted, trace, bodies,
    publish, resume, recover, standalone, interrupt, publication, recovery, emergency,
    advance: () => { time += 301_000; },
    arm(index: number, when: "before" | "after" | "lost") { fault = { index, when }; },
    fired: () => fired,
  };
}

async function pathToExercise(path: string) {
  const f = dispatchFixture();
  let run: () => Promise<unknown> = f.publish;
  if (path === "takeover") {
    await f.interrupt();
    f.api.rollback409Count = 1;
    run = f.recover;
  } else if (path === "emergency") {
    f.recovery.rollbackTargetDeploymentId = "dpl-C";
    run = f.standalone;
  } else if (path === "reversion" || path === "post-propose") {
    const validate = vi.spyOn(f.primary, "validatePreconditions").mockResolvedValueOnce({ ok: true });
    if (path === "post-propose") validate.mockResolvedValueOnce({ ok: true });
    validate.mockResolvedValueOnce({ ok: false });
    run = () => f.publish().catch(error => {
      if (!(error instanceof PublicationRejectedError)) throw error;
    });
  } else if (path === "cancel" || path === "resume") {
    vi.spyOn(f.api, "promote").mockRejectedValueOnce(new RevokedTokenError(401, "rejected"));
    await expect(f.publish()).rejects.toBeInstanceOf(RevokedTokenError);
    run = path === "cancel" ? f.recover : f.resume;
  } else {
    vi.spyOn(f.api, "promote").mockResolvedValueOnce({ status: 409 });
  }
  f.trace.length = 0;
  return { ...f, run };
}

it.each(["publish", "resume", "takeover", "emergency", "reversion", "post-propose", "cancel"])(
  "sweeps observed writes, crashes and lost acknowledgements for %s", async path => {
    const control = await pathToExercise(path);
    await control.run();
    expect(await control.open().readLease()).toBeNull();
    expect(control.trace.at(-1)).toBe("lease/released");
    for (const [index, name] of control.trace.entries()) {
      for (const when of ["before", "after", "lost"] as const) {
        const f = await pathToExercise(path);
        const label = `${path} ${name} ${index} ${when}`;
        f.arm(index, when);
        const error = await f.run().then(() => null, err => err);
        expect(f.fired(), label).toBe(true);
        if (when === "lost" && name.startsWith("lease/")) expect(error, label).toBeNull();
        if (when !== "lost") expect(error, label).toBeTruthy();
        f.advance(); // A crashed ledger reconciler's timed lock can expire.
        const held = await f.open().readLease();
        const before = f.trace.length;
        if (held) {
          const uncertain = held.lease.dispatch?.phase === "DISPATCHING" &&
            !f.accepted.includes(held.lease.intent.action.toLowerCase());
          if (uncertain) {
            await expect(f.recover(), label).rejects.toBeInstanceOf(SettlementFreezeError);
            expect(await f.open().readLease(), label).toEqual(held);
            expect(f.alerts, label).toHaveBeenCalled();
            expect(f.trace.slice(before), label).toEqual([]);
          } else {
            const result = await f.recover();
            if (result.status === "blocked_pending_primary_activation") {
              expect(f.accepted, label).not.toContain("rollback");
              expect((await f.ledger().reconstruct()).consumedApprovals.has("approval"), label).toBe(true);
              await f.primary.activatePointerAndConsumeApproval({
                editionId: "ed", bundleSha256: sha256Hex("bundle"), minShellVersion: "1.0.0",
                publicationRev: 1, releaseEpoch: 1, approvalId: "approval",
              });
              await f.recover();
            }
            expect(await f.open().readLease(), label).toBeNull();
          }
        }
        expect(new Set(f.accepted).size, label).toBe(f.accepted.length);
        expect(f.bodies.join(""), label).not.toMatch(/tok-old|tok-new|fixture-signature/);
        const state = await f.ledger().reconstruct();
        expect(state.witnessedSeq, label).toBe(state.logASeq);
      }
    }
  }, 30_000,
);

it.each(["promote", "rollback"] as const)("persists all five %s refusals before a fenced retry", async action => {
  const f = dispatchFixture();
  if (action === "rollback") await f.interrupt();
  const mutate = f.api[action].bind(f.api);
  let calls = 0;
  f.api[action] = async (...args) => {
    const d = (await f.open().readLease())!.lease.dispatch!;
    expect(d.phase).toBe("DISPATCHING");
    expect(d.refusals).toEqual(Array(calls).fill(409));
    return ++calls <= 5 ? { status: 409 } : mutate(...args);
  };
  await expect(action === "promote" ? f.publish() : f.recover()).rejects.toThrow(/repeatedly returned 409/);
  const held = (await f.open().readLease())!.lease;
  expect(held.dispatch).toMatchObject({ phase: "REJECTED", refusals: Array(5).fill(409) });
  const retry = action === "promote" ? f.resume : f.recover;
  f.api.productionDeploymentId = "dpl-C";
  await expect(retry()).rejects.toThrow(/baseline changed/);
  f.api.productionDeploymentId = held.intent.prev_deployment_id;
  if (action === "promote") {
    const previous = f.publication.approval.bundle_sha256;
    f.publication.approval.bundle_sha256 = sha256Hex("other");
    await expect(retry()).rejects.toBeInstanceOf(PreconditionFailedError);
    f.publication.approval.bundle_sha256 = previous;
  } else {
    f.recovery.rollbackTargetDeploymentId = "dpl-C";
    await expect(retry()).rejects.toBeInstanceOf(PreconditionFailedError);
    f.recovery.rollbackTargetDeploymentId = "dpl-A";
    f.recovery.activeEditionMinShellVersions = ["2.0.0"];
    await expect(retry()).rejects.toBeInstanceOf(IncompatibleShellError);
    f.recovery.activeEditionMinShellVersions = ["1.0.0"];
  }
  expect((await f.open().readLease())?.lease).toEqual(held);
  await retry();
  expect(calls).toBe(6);
  const accepted = f.bodies.map(b => JSON.parse(b)).findLast(l => l.dispatch?.phase === "ACCEPTED");
  expect(accepted.intent).toEqual(held.intent);
  expect(accepted.lease_generation).toBe(held.lease_generation + 1);
  expect(await f.open().readLease()).toBeNull();
});

it.each(["promote", "rollback"] as const)("separates revoked %s POSTs from revoked settlement reads", async action => {
  const f = dispatchFixture();
  if (action === "rollback") await f.interrupt();
  const retry = action === "promote" ? f.resume : f.recover;
  const mutate = f.api[action].bind(f.api);
  vi.spyOn(f.api, action)
    .mockRejectedValueOnce(new RevokedTokenError(403, "private response"))
    .mockImplementationOnce(async (...args: Parameters<FakeVercelApiClient["promote"]>) => {
      const result = await mutate(...args);
      vi.spyOn(f.api, "getSettlementInfo").mockRejectedValueOnce(new RevokedTokenError(401, "private response"));
      return result;
    });
  await expect(action === "promote" ? f.publish() : f.recover()).rejects.toBeInstanceOf(RevokedTokenError);
  expect((await f.open().readLease())?.lease.dispatch).toMatchObject({ phase: "REJECTED", refusals: [403] });
  await expect(retry()).rejects.toBeInstanceOf(RevokedTokenError);
  expect((await f.open().readLease())?.lease.dispatch).toMatchObject({ phase: "ACCEPTED", refusals: [403] });
  expect(f.bodies.join("")).not.toContain("private response");
  expect(f.alerts).toHaveBeenCalledTimes(1);
  await f.recover();
  expect(f.accepted).toEqual(["promote", "rollback"]);
  expect(await f.open().readLease()).toBeNull();
});

it("fences an old PREPARED publisher when a fresh process resumes its exact intent", async () => {
  const f = dispatchFixture();
  const save = f.log.putIfMatch.bind(f.log);
  let replaced = false;
  f.log.putIfMatch = async (key, body, etag) => {
    if (!replaced && key === SHELL_LEASE_KEY && JSON.parse(body).dispatch?.phase === "DISPATCHING") {
      replaced = true;
      await f.resume();
    }
    return save(key, body, etag);
  };
  await expect(f.publish()).rejects.toBeInstanceOf(PreconditionFailedError);
  expect(f.accepted).toEqual(["promote"]);
  expect(await f.open().readLease()).toBeNull();
});

it("cannot resume a promotion after cancellation was fenced but its ABORT was interrupted", async () => {
  const f = await pathToExercise("cancel");
  const save = f.log.putIfAbsent.bind(f.log);
  f.log.putIfAbsent = async (key, body) => {
    if (key.startsWith("decisions/")) throw new Error("stop");
    return save(key, body);
  };
  await expect(f.run()).rejects.toThrow("stop");
  expect((await f.open().readLease())?.lease.dispatch?.phase).toBe("CANCELLING");
  await expect(f.resume()).rejects.toBeInstanceOf(PreconditionFailedError);
  f.log.putIfAbsent = save;
  await expect(f.recover()).resolves.toMatchObject({ status: "cancelled" });
  expect((await f.ledger().getDecision("op"))?.record).toMatchObject({ decision: "ABORT", ref_intent_id: "intent" });
  expect(f.accepted).toEqual([]);
});

it("reuses the pending epoch operation and witnesses it before pointer changes or rollback", async () => {
  const f = dispatchFixture();
  await f.interrupt();
  const record = f.witness.commitHead.bind(f.witness);
  f.witness.commitHead = async (head, proof) => {
    if (head.epoch === 2) throw new StorageUnavailableError("witness offline");
    return record(head, proof);
  };
  await expect(f.recover()).rejects.toThrow(/NOT confirmed by Witness B/);
  const pending = (await f.open().readLease())!.lease;
  expect(pending.dispatch).toMatchObject({ phase: "EPOCH_PENDING", context: { epoch_op_id: "epoch-inc-2-intent" } });
  expect(f.trace).not.toContain("pointers");
  expect(f.api.rollbackCalls).toEqual([]);
  const before = await f.log.list("log/");
  f.witness.commitHead = record;
  await expect(f.recover()).resolves.toMatchObject({ newEpoch: 2 });
  expect(await f.log.list("log/")).toEqual(before);
  expect(f.trace.indexOf("lease/EPOCH_WITNESSED")).toBeGreaterThan(f.trace.lastIndexOf("witness"));
  expect(f.trace.indexOf("pointers")).toBeGreaterThan(f.trace.indexOf("lease/EPOCH_WITNESSED"));
  expect(f.trace.indexOf("rollback")).toBeGreaterThan(f.trace.indexOf("pointers"));
});

it("treats a phase-less lease as uncertain until a new operator positively settles it", async () => {
  const f = dispatchFixture();
  const baseline = f.api.lastAliasRequest;
  const lease = await f.open().acquireLease({
    holderId: "legacy", tokenId: "old", intent: {
      action: "PROMOTE", op_id: "op", intent_id: "intent", publication_rev: 1, expected_epoch: 1,
      prev_deployment_id: "dpl-A", target_deployment_id: "dpl-B", prev_last_alias_request: baseline,
      started_at: f.publication.approval.issued_at,
    },
  });
  f.advance();
  await expect(f.resume()).rejects.toBeInstanceOf(PreconditionFailedError);
  await expect(f.recover()).rejects.toBeInstanceOf(SettlementFreezeError);
  expect(await f.open().readLease()).toEqual(lease);
  expect(f.accepted).toEqual([]);
  await f.api.promote("project", "dpl-B", f.publication.token);
  await expect(f.recover()).resolves.toMatchObject({ status: "rolled_back" });
  expect(f.accepted).toEqual(["promote", "rollback"]);
});

it("consumes standalone authority exactly once even with concurrent claimants", async () => {
  const f = dispatchFixture();
  await expect(f.recover()).rejects.toThrow(/No active/);
  const results = await Promise.allSettled([f.standalone(), f.standalone()]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(f.accepted).toEqual(["rollback"]);
  expect(f.api.productionDeploymentId).toBe("dpl-C");
  expect(f.bodies.join("")).not.toContain("fixture-signature");
  f.api.productionDeploymentId = "dpl-A";
  await expect(f.standalone()).rejects.toBeInstanceOf(PublicationRejectedError);
  expect(f.trace.filter(n => n.startsWith("lease/"))).toEqual([
    "lease/PREPARED", "lease/PREPARED", // Both tried the same generation. One CAS won.
    "lease/EPOCH_PENDING", "lease/EPOCH_WITNESSED",
    "lease/DISPATCHING", "lease/ACCEPTED", "lease/SETTLED", "lease/released",
  ]);
});

it.each(["denied", "project", "source", "target", "version", "expired", "epoch", "incompatible", "pending"])(
  "refuses %s standalone authority before acquiring a lease", async reason => {
    const f = dispatchFixture();
    const auth = f.emergency.authorization;
    if (reason === "denied") f.verify.mockResolvedValue(false);
    if (reason === "project") auth.project_id = "other";
    if (reason === "source") auth.source_deployment_id = "other";
    if (reason === "target") auth.target_deployment_id = "other";
    if (reason === "version") auth.target_shell_version = "2.0.0";
    if (reason === "expired") auth.expires_at = f.publication.approval.issued_at;
    if (reason === "epoch") auth.expected_epoch = 5;
    if (reason === "incompatible") f.emergency.activeEditionMinShellVersions = ["1.1.0"];
    if (reason === "pending") f.api.lastAliasRequest!.jobStatus = "pending";
    await expect(f.standalone()).rejects.toThrow();
    expect(f.trace).toEqual([]);
  },
);

it("uses ledger compatibility even if the emergency caller supplies no minima", async () => {
  const f = dispatchFixture();
  await f.publish();
  const auth = f.emergency.authorization;
  auth.lease_generation = 2;
  auth.expected_epoch = 1;
  auth.source_deployment_id = "dpl-B";
  auth.target_shell_version = f.emergency.rollbackTargetShellVersion = "0.9.0";
  f.emergency.activeEditionMinShellVersions = [];
  await expect(f.standalone()).rejects.toBeInstanceOf(IncompatibleShellError);
  expect(f.api.rollbackCalls).toEqual([]);
  expect(await f.open().readLease()).toBeNull();
});

it("rejects an unsigned standalone request and a missing verifier", async () => {
  const f = dispatchFixture();
  const coordinator = new SerializedShellCoordinator("project", f.api, f.log, f.ledger(),
    () => new Date(f.publication.approval.issued_at));
  await expect(coordinator.standaloneEmergencyRollback(f.emergency)).rejects.toBeInstanceOf(PublicationRejectedError);
  await expect(f.open().standaloneEmergencyRollback({
    ...f.emergency, authorization: { ...f.emergency.authorization, signature: "" },
  })).rejects.toBeInstanceOf(PublicationRejectedError);
  expect(f.trace).toEqual([]);
});

it("keeps the emergency lease when the primary hook cannot mark the epoch pending", async () => {
  const f = dispatchFixture();
  const now = () => new Date(f.publication.approval.issued_at);
  const ledger = new TwoPhaseLedger(f.log, f.witness, {
    now, cipher: new PlaintextTestCipher(), primaryHook: {
      async markPendingDurable() { throw new Error("offline"); },
      async finalizeRestriction() { throw new Error("offline"); },
    },
  });
  const coordinator = new SerializedShellCoordinator("project", f.api, f.log, ledger, now, {
    verifyEmergencyAuthorization: f.verify,
  });
  await expect(coordinator.standaloneEmergencyRollback({ ...f.emergency, primaryDbRecovered: false }))
    .rejects.toMatchObject({ name: "PrimaryHookError" });
  expect((await coordinator.readLease())?.lease.dispatch?.phase).toBe("EPOCH_PENDING");
  expect(f.accepted).toEqual([]);
});

it("does not retry after an ambiguous mutation even when a response could be read later", async () => {
  const f = dispatchFixture();
  vi.spyOn(f.api, "promote").mockResolvedValueOnce({ status: 500 });
  await expect(f.publish()).rejects.toThrow(/500/);
  await expect(f.resume()).rejects.toBeInstanceOf(PreconditionFailedError);
  await expect(f.recover()).rejects.toBeInstanceOf(SettlementFreezeError);
  expect(f.api.promote).toHaveBeenCalledTimes(1);
  expect((await f.open().readLease())?.lease.dispatch).toMatchObject({ phase: "DISPATCHING", refusals: [] });
  expect(f.alerts).toHaveBeenCalledWith({ generation: 1, action: "PROMOTE" });
});
