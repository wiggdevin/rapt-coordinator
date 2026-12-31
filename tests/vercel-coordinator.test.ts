import { ShellJournal } from "../src/coordinator/dispatch.js";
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
  const request = (minShellVersion = "1.0.0") => ({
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
  const forward = (minimum?: string) => coord.executeForwardPublication(request(minimum));
  const recover = (adapter?: PrimaryPublicationAdapter, recovered = true) => coord.recoverOrEmergencyRollback({
    newHolderId: "owner", newTokenId: "tok-new", newToken: "tok-new", rollbackTargetDeploymentId: "dpl-A",
    rollbackTargetShellVersion: "1.0.0", primary: adapter, primaryDbRecovered: recovered, primaryPointerActivatedAndApprovalConsumed: true,
    activeEditionMinShellVersions: [], pollIntervalMs: 0, retryBackoffMs: 0,
  });
  return { fake, ledger, provider, coord, primary, forward, recover, logA, request, consumed: () => consumed };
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

describe("conditional shell dispatch journal", () => {
  async function fixture() {
    const store = new InMemoryObjectStore();
    const journal = new ShellJournal(store, "project", () => new Date());
    const intent = {
      intent_id: "intent", op_id: "op", action: "PROMOTE" as const,
      publication_rev: 1, expected_epoch: 1, started_at: new Date().toISOString(),
      prev_deployment_id: "before", target_deployment_id: "after", prev_last_alias_request: null,
    };
    const owner = { holderId: "owner", tokenId: "label" };
    const start = () => journal.acquire(journal.vacancy(null), owner, intent, {
      kind: "publication", approval_hash: sha256Hex("approval"),
    });
    return { store, journal, start, owner, intent };
  }

  it("recovers lost acknowledgements by exact readback on every lease write", async () => {
    const { store, journal, start, owner, intent } = await fixture();
    const create = store.putIfAbsent.bind(store);
    const update = store.putIfMatch.bind(store);
    store.putIfAbsent = async (...args) => { await create(...args); throw new StorageUnavailableError(); };
    store.putIfMatch = async (...args) => { await update(...args); throw new StorageUnavailableError(); };
    const initial = await start();
    const sending = await journal.advance(initial, "DISPATCHING");
    const refused = await journal.advance(sending, "REJECTED", { refusals: [409] });
    const claimed = await journal.claim(refused, { ...owner, holderId: "operator" });
    expect(claimed.lease.lease_generation).toBe(2);
    await expect(journal.advance(refused, "DISPATCHING")).rejects.toBeInstanceOf(PreconditionFailedError);
    const accepted = await journal.advance(await journal.advance(claimed, "DISPATCHING"), "ACCEPTED");
    const settled = await journal.advance(accepted, "SETTLED", {
      settlement: { outcome: "succeeded", productionDeploymentId: "after" },
    });
    const rollback = await journal.rollback(settled, {
      ...intent, action: "ROLLBACK", target_deployment_id: "before", prev_deployment_id: "after", expected_epoch: 2,
    }, { kind: "takeover", source_op_id: "op", shell_version: "1.0.0", epoch_op_id: "epoch" }, owner);
    expect(() => journal.advance(rollback, "DISPATCHING")).toThrow(PreconditionFailedError);
    const pending = await journal.advance(rollback, "EPOCH_PENDING");
    const witnessed = await journal.advance(pending, "EPOCH_WITNESSED", { epoch_seq: 2 });
    const dispatched = await journal.advance(witnessed, "DISPATCHING");
    const terminal = await journal.advance(dispatched, "SETTLED", {
      settlement: { outcome: "succeeded", productionDeploymentId: "before" },
    });
    await journal.release(terminal);
    expect(await journal.read()).toBeNull();
  });

  it("retains uncertain leases and refuses cancellation after dispatch", async () => {
    const { start, journal } = await fixture();
    const sending = await journal.advance(await start(), "DISPATCHING");
    expect(() => journal.advance(sending, "CANCELLING")).toThrow(PreconditionFailedError);
    expect(() => journal.release(sending)).toThrow(PreconditionFailedError);
    expect(await journal.read()).toEqual(sending);
  });

  it("does not treat another writer's successor as proof of a lost write", async () => {
    const { start, journal, store, owner } = await fixture();
    const held = await start();
    const update = store.putIfMatch.bind(store);
    store.putIfMatch = async (...args) => {
      await update(...args);
      store.putIfMatch = update;
      await journal.claim((await journal.read())!, owner);
      throw new StorageUnavailableError();
    };
    await expect(journal.advance(held, "CANCELLING")).rejects.toBeInstanceOf(StorageUnavailableError);
    expect((await journal.read())?.lease.lease_generation).toBe(2);
  });
});

describe("fenced promotion retries", () => {
  function setup() {
    const f = publication();
    const alerts = vi.fn();
    const open = () => new SerializedShellCoordinator("fixture", f.provider, f.logA, f.ledger,
      () => new Date(), { onUncertainDispatch: alerts });
    const request = f.request();
    const publish = () => open().executeForwardPublication(request);
    const resume = () => open().executeForwardPublication({
      ...request, resume: true, holderId: "fresh", tokenId: "operator", token: "tok-new",
    });
    return { ...f, alerts, open, request, publish, resume };
  }

  it("persists five refusals before backoff and retries only the same approved intent", async () => {
    const f = setup();
    const promote = f.provider.promote.bind(f.provider);
    let calls = 0;
    f.provider.promote = async (...args) => {
      const lease = (await f.coord.readLease())!.lease;
      expect(lease.dispatch).toMatchObject({ phase: "DISPATCHING", refusals: Array(calls).fill(409) });
      expect(lease.lease_generation).toBe(calls === 5 ? 2 : 1);
      return ++calls <= 5 ? { status: 409 } : promote(...args);
    };
    await expect(f.publish()).rejects.toThrow(/repeatedly returned 409/);
    const held = await f.coord.readLease();
    expect(held?.lease.dispatch).toMatchObject({ phase: "REJECTED", refusals: Array(5).fill(409) });
    f.provider.productionDeploymentId = "other";
    await expect(f.resume()).rejects.toThrow(/baseline changed/);
    f.provider.productionDeploymentId = "dpl-A";
    f.request.minShellVersion = "1.0.1";
    await expect(f.resume()).rejects.toBeInstanceOf(PreconditionFailedError);
    f.request.minShellVersion = "1.0.0";
    expect(await f.coord.readLease()).toEqual(held);
    await expect(f.resume()).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
    expect(calls).toBe(6);
    expect(await f.coord.readLease()).toBeNull();
  });

  it("only treats a revoked mutation credential as proof of refusal", async () => {
    const f = setup();
    const send = f.provider.promote.bind(f.provider);
    const promote = vi.spyOn(f.provider, "promote")
      .mockRejectedValueOnce(new RevokedTokenError(403, "private response"))
      .mockImplementationOnce(async (...args) => {
        const result = await send(...args);
        vi.spyOn(f.provider, "getSettlementInfo").mockRejectedValueOnce(new RevokedTokenError(401, "private response"));
        return result;
      });
    await expect(f.publish()).rejects.toBeInstanceOf(RevokedTokenError);
    expect((await f.coord.readLease())?.lease.dispatch).toMatchObject({ phase: "REJECTED", refusals: [403] });
    await expect(f.resume()).rejects.toBeInstanceOf(RevokedTokenError);
    expect((await f.coord.readLease())?.lease.dispatch).toMatchObject({ phase: "ACCEPTED", refusals: [403] });
    expect((await f.logA.get(SHELL_LEASE_KEY))!.body).not.toContain("private response");
    expect(f.alerts).toHaveBeenCalledTimes(1);
    await expect(f.resume()).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(promote).toHaveBeenCalledTimes(2);
    await expect(f.recover(f.primary)).resolves.toMatchObject({ status: "rolled_back" });
  });

  it("fences the old publisher if a new generation claims PREPARED", async () => {
    const f = setup();
    const send = vi.spyOn(f.provider, "promote");
    const save = f.logA.putIfMatch.bind(f.logA);
    f.logA.putIfMatch = async (key, body, etag) => {
      if (key === SHELL_LEASE_KEY && JSON.parse(body).dispatch?.phase === "DISPATCHING") {
        f.logA.putIfMatch = save;
        await f.resume();
      }
      return save(key, body, etag);
    };
    await expect(f.publish()).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await f.coord.readLease()).toBeNull();
  });

  it("finishes a fenced cancellation even if ABORT was interrupted", async () => {
    const f = setup();
    const promote = vi.spyOn(f.provider, "promote").mockResolvedValue({ status: 401 });
    await expect(f.publish()).rejects.toBeInstanceOf(RevokedTokenError);
    vi.spyOn(f.ledger, "abortGrant").mockRejectedValueOnce(new StorageUnavailableError());
    await expect(f.recover()).rejects.toBeInstanceOf(StorageUnavailableError);
    expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("CANCELLING");
    await expect(f.resume()).rejects.toBeInstanceOf(PreconditionFailedError);
    await expect(f.recover()).resolves.toMatchObject({ status: "cancelled" });
    expect((await f.ledger.getDecision("forward"))?.record.decision).toBe("ABORT");
    expect(promote).toHaveBeenCalledTimes(1);
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  it("freezes without resending when dispatch is ambiguous", async () => {
    const f = setup();
    const promote = vi.spyOn(f.provider, "promote").mockRejectedValueOnce(new Error("timeout"));
    await expect(f.publish()).rejects.toThrow("timeout");
    await expect(f.resume()).rejects.toBeInstanceOf(PreconditionFailedError);
    await expect(f.recover()).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(f.alerts).toHaveBeenCalledWith({ action: "PROMOTE", generation: 1 });
    expect(promote).toHaveBeenCalledTimes(1);
    expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("DISPATCHING");
  });

  it("sweeps crashes and lost acknowledgements at each observed promotion lease write", async () => {
    function instrument(stop?: number, when?: "before" | "after" | "lost") {
      const f = setup();
      const trace: string[] = [];
      const send = vi.spyOn(f.provider, "promote").mockResolvedValueOnce({ status: 409 });
      for (const method of ["putIfAbsent", "putIfMatch"] as const) {
        const write = f.logA[method].bind(f.logA);
        f.logA[method] = async (key: string, body: string, etag = "") => {
          if (key !== SHELL_LEASE_KEY) return write(key, body, etag);
          const lease = JSON.parse(body);
          const fire = trace.push(lease.dispatch?.phase ?? lease.state) - 1 === stop;
          if (fire && when === "before") throw new Error("stopped");
          const result = await write(key, body, etag);
          if (fire && when === "lost") throw new StorageUnavailableError();
          if (fire && when === "after") throw new Error("stopped");
          return result;
        };
      }
      return { ...f, trace, send };
    }
    const control = instrument();
    await control.publish();
    expect(control.trace).toContain("REJECTED");
    expect(control.trace.at(-1)).toBe("released");
    for (const index of control.trace.keys()) {
      for (const when of ["before", "after", "lost"] as const) {
        const f = instrument(index, when);
        if (when === "lost") await expect(f.publish()).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
        else await expect(f.publish()).rejects.toThrow("stopped");
        expect(f.trace[index]).toBe(control.trace[index]);
        const held = await f.coord.readLease();
        const phase = held?.lease.dispatch?.phase;
        if (phase === "PREPARED" || phase === "REJECTED") await f.resume();
        else if (phase === "DISPATCHING" && f.provider.productionDeploymentId === "dpl-A") {
          await expect(f.recover(f.primary)).rejects.toBeInstanceOf(SettlementFreezeError);
          expect(await f.coord.readLease()).toEqual(held);
        } else if (held) {
          await f.recover(f.primary);
          expect(await f.coord.readLease()).toBeNull();
        }
        expect(f.send.mock.calls.length).toBeLessThanOrEqual(2);
      }
    }
  });
});
