import { generateKeyPairSync } from "node:crypto";
import { entryKey } from "../src/ledger/protocol.js";
import { FakePrimaryDb } from "./chaos/support/primary.js";
import { ShellJournal } from "../src/coordinator/dispatch.js";
import { PlaintextTestCipher } from "./storage/plaintext.js";
import { createStoresFromEnv } from "../src/config/index.js";
import { releaseLease, writeLease } from "../src/ledger/lease.js";
import { fakeStores, runtime } from "./storage/fakes.js";
import { describe, expect, it, vi } from "vitest";
import {
  HttpVercelApiClient, IncompatibleShellError, SHELL_LEASE_KEY,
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

describe("Vercel provider diagnostics", () => {
  it.each([
    ["promote", 401, "denied", RevokedTokenError],
    ["rollback", 403, "invalid_token", RevokedTokenError],
    ["promote", 403, "forbidden", Error],
    ["read", 401, "denied", RevokedTokenError],
    ["read", 403, "invalidToken", RevokedTokenError],
    ["read", 500, "server error", Error],
    ["read", 200, "malformed JSON", Error],
    ["read", 200, '{"lastAliasRequest":{"jobStatus":"private-reply"}}', Error],
  ] as const)("keeps raw replies out of %s errors (%i, %s)", async (action, status, body, errorClass) => {
    const api = new HttpVercelApiClient("https://provider.invalid");
    const value = body.startsWith("{") ? body : "private-reply " + body;
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(value, { status }));
    try {
      const request = action === "read"
        ? api.getSettlementInfo("project", "fixture")
        : api[action]("project", "target", "fixture");
      const error = await request.then(() => null, e => e);
      expect(error?.constructor).toBe(errorClass);
      expect(error.message).not.toContain("private-reply");
      if (status >= 400) expect(error.message).toContain(String(status));
      if (errorClass === RevokedTokenError) expect(error.statusCode).toBe(status);
    } finally {
      fetch.mockRestore();
    }
  });
});

class FakeVercelApiClient implements VercelApiClient {
  public productionDeploymentId: string | null = "dpl-A";
  public lastAliasRequest: VercelProjectSettlementInfo["lastAliasRequest"] = null;
  public pendingReads = 0;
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

  async promote(_projectId: string, deploymentId: string, token: string): Promise<{ status: number; alreadyCurrent?: true }> {
    this.checkToken(token);
    if (deploymentId === this.productionDeploymentId) return { status: 409, alreadyCurrent: true };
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
    return { status: 201 };
  }

  async rollback(_projectId: string, deploymentId: string, token: string): Promise<{ status: number; alreadyCurrent?: true }> {
    this.checkToken(token);
    this.rollbackCalls.push(deploymentId);
    if (deploymentId === this.productionDeploymentId) return { status: 422, alreadyCurrent: true };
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
    if (this.lastAliasRequest && (this.neverSettle || this.pendingReads > 0)) {
      if (this.pendingReads > 0) this.pendingReads--;
      return {
        productionDeploymentId: this.productionDeploymentId,
        lastAliasRequest: { ...this.lastAliasRequest, jobStatus: "pending" },
      };
    }
    return {
      productionDeploymentId: this.productionDeploymentId,
      lastAliasRequest: this.lastAliasRequest,
    };
  }
}

describe("Vercel alias settlement", () => {
  it("polls 60 times at 500 ms intervals by default", async () => {
    const { provider, coord, intent } = await heldMutation("PROMOTE");
    provider.neverSettle = true;
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const times: number[] = [];
      const read = provider.getSettlementInfo.bind(provider);
      provider.getSettlementInfo = async (...args) => {
        times.push(Date.now() - start);
        return read(...args);
      };
      const result = expect(coord.waitForPositiveSettlement({ intent, token: "tok-new" }))
        .rejects.toBeInstanceOf(SettlementFreezeError);
      await vi.runAllTimersAsync();
      await result;
      expect(times).toEqual(Array.from({ length: 60 }, (_, i) => i * 500));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["promote", "rollback"] as const)("accepts an empty 201 for %s and checks the alias independently", async action => {
    const api = new HttpVercelApiClient("https://provider.invalid");
    const from = "dpl-A", to = "dpl-B";
    const alias = {
      fromDeploymentId: from, toDeploymentId: to, requestedAt: 1_800_000_000_000, type: action, jobStatus: "pending",
    };
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ targets: { production: { id: to } },
        lastAliasRequest: null, lastRollbackTarget: alias }))
      .mockResolvedValueOnce(Response.json({ targets: { production: { id: to } },
        lastAliasRequest: alias, lastRollbackTarget: alias }));
    try {
      expect(await api[action]("fixture", to, "fixture")).toEqual({ status: 201 });
      const version = action === "promote" ? "v10" : "v1";
      expect(fetch).toHaveBeenCalledWith(`https://provider.invalid/${version}/projects/fixture/${action}/${to}`,
        expect.objectContaining({ method: "POST" }));
      expect((await api.getSettlementInfo("fixture", "fixture")).lastAliasRequest).toBeNull();
      expect(await api.getSettlementInfo("fixture", "fixture")).toEqual({
        productionDeploymentId: to, lastAliasRequest: alias,
      });
    } finally {
      fetch.mockRestore();
    }
  });

  it.each(["promote", "rollback"] as const)("distinguishes a repeated %s from an unrelated conflict", async action => {
    const api = new HttpVercelApiClient("https://provider.invalid");
    const status = action === "promote" ? 409 : 422;
    const error = action === "promote"
      ? { code: "conflict", message: "Deployment is already the current production deployment" }
      : { code: "unprocessable_entity" };
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ error }, { status }))
      .mockResolvedValueOnce(Response.json({ error: { code: "conflict", message: "alias busy" } }, { status }))
      .mockResolvedValueOnce(Response.json({ error: { ...error, code: "other" } }, { status }));
    try {
      expect(await api[action]("fixture", "target", "fixture")).toEqual({ status, alreadyCurrent: true });
      expect(await api[action]("fixture", "target", "fixture")).toEqual({ status });
      expect(await api[action]("fixture", "target", "fixture")).toEqual({ status });
    } finally {
      fetch.mockRestore();
    }
  });

  it.each(["succeeded", "pending", "wrong type", "absent", "stale"])(
    "waits for the original alias after promote returns 409 (%s)", async evidence => {
      const { provider, forward, coord, ledger, consumed } = publication();
      const send = provider.promote.bind(provider);
      const propose = vi.spyOn(ledger, "proposeGrant");
      const promote = vi.spyOn(provider, "promote").mockImplementation(async (...args) => {
        // Apply the promotion once, then return the duplicate response to the coordinator.
        expect(await send(...args)).toEqual({ status: 201 });
        const reply = await send(...args);
        expect(reply).toEqual({ status: 409, alreadyCurrent: true });
        if (evidence === "pending") provider.neverSettle = true;
        if (evidence === "wrong type") provider.lastAliasRequest!.type = "rollback";
        if (evidence === "absent") provider.lastAliasRequest = null;
        if (evidence === "stale") provider.lastAliasRequest!.requestedAt = 0;
        provider.pendingReads = 12;
        return reply;
      });
      const read = provider.getSettlementInfo.bind(provider);
      provider.getSettlementInfo = async (...args) => {
        expect(propose).not.toHaveBeenCalled();
        return read(...args);
      };
      if (evidence === "succeeded") {
        await expect(forward()).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
        expect(provider.pendingReads).toBe(0);
        expect(propose).toHaveBeenCalledOnce();
        expect(await coord.readLease()).toBeNull();
      } else {
        await expect(forward()).rejects.toBeInstanceOf(SettlementFreezeError);
        expect(propose).not.toHaveBeenCalled();
        expect((await ledger.reconstruct()).logASeq).toBe(0);
        expect(consumed()).toBe(false);
        expect(await coord.readLease()).not.toBeNull();
      }
      expect(promote).toHaveBeenCalledOnce();
    },
  );

  it.each(["succeeded", "pending", "wrong type", "stale"])(
    "requires a matching alias after rollback returns 422 (%s)", async evidence => {
      const { provider, recover, coord, ledger } = await heldMutation("PROMOTE");
      const send = provider.rollback.bind(provider);
      const rollback = vi.spyOn(provider, "rollback").mockImplementation(async (...args) => {
        const prior = provider.lastAliasRequest!.requestedAt;
        await send(...args);
        const reply = await send(...args);
        expect(reply).toEqual({ status: 422, alreadyCurrent: true });
        if (evidence === "pending") provider.neverSettle = true;
        if (evidence === "wrong type") provider.lastAliasRequest!.type = "promote";
        if (evidence === "stale") provider.lastAliasRequest!.requestedAt = prior;
        provider.pendingReads = 12;
        return reply;
      });
      if (evidence === "succeeded") {
        await expect(recover()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 2 });
        expect(provider.pendingReads).toBe(0);
        expect(await coord.readLease()).toBeNull();
      } else {
        await expect(recover()).rejects.toBeInstanceOf(SettlementFreezeError);
        expect((await coord.readLease())?.lease.intent.action).toBe("ROLLBACK");
      }
      expect(rollback).toHaveBeenCalledOnce();
      expect((await ledger.reconstruct()).epoch).toBe(2);
    },
  );

  it("keeps backoff for ordinary rollback conflicts", async () => {
    const { provider, recover } = await heldMutation("PROMOTE");
    provider.rollback409Count = 2;
    await expect(recover()).resolves.toMatchObject({ status: "rolled_back" });
    expect(provider.rollbackCalls).toHaveLength(3);
  });

  it.each(["PROMOTE", "ROLLBACK"] as const)("does not skip a required POST after a failed %s", async action => {
    const { provider, coord } = await heldMutation(action);
    provider.lastAliasRequest!.jobStatus = "failed";
    provider.productionDeploymentId = "dpl-A";
    provider.rollbackOutcome = "failed";
    const target = action === "PROMOTE" ? "dpl-C" : "dpl-B";
    await expect(coord.recoverOrEmergencyRollback({
      newHolderId: "operator", newTokenId: "replacement", newToken: "tok-new", rollbackTargetDeploymentId: target,
      rollbackTargetShellVersion: "1.0.0", primaryDbRecovered: false, activeEditionMinShellVersions: [],
      pollIntervalMs: 0, retryBackoffMs: 0,
    })).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(provider.rollbackCalls).toEqual([target]);
    expect((await coord.readLease())?.lease.intent.action).toBe("ROLLBACK");
  });

  it("rejects a successful second confirmation even with the previous deployment live", async () => {
    const { provider, coord, primary, recover } = await heldMutation("PROMOTE");
    provider.lastAliasRequest!.jobStatus = "failed";
    provider.productionDeploymentId = "dpl-A";
    primary.revertEditionPointersBeforeShellRollback = async () => {
      vi.spyOn(coord, "waitForPositiveSettlement").mockResolvedValueOnce({
        settled: true, outcome: "succeeded", productionDeploymentId: "dpl-A",
      });
    };
    await expect(recover(primary)).rejects.toThrow(/no longer confirmed/);
    expect(await coord.readLease()).not.toBeNull();
    expect(provider.rollbackCalls).toEqual([]);
  });

  it.each([
    ["failed", true], ["succeeded", true], ["succeeded", false],
  ] as const)("stops a stale holder after %s with primary recovered %s", async (outcome, recovered) => {
    const { provider, recover, logA, primary } = await heldMutation("PROMOTE");
    provider.lastAliasRequest!.jobStatus = outcome;
    if (outcome === "failed") provider.productionDeploymentId = "dpl-A";
    const revert = vi.spyOn(primary, "revertEditionPointersBeforeShellRollback");
    const write = logA.putIfMatch.bind(logA);
    let writes = 0;
    logA.putIfMatch = async (key, body, etag) => {
      const stored = await write(key, body, etag);
      if (key === SHELL_LEASE_KEY && ++writes === 2) {
        await write(key, JSON.stringify({ ...JSON.parse(body), holder_id: "successor" }), stored.etag);
      }
      return stored;
    };
    await expect(recover(primary, recovered)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(revert).not.toHaveBeenCalled();
    expect(provider.rollbackCalls).toEqual([]);
  });

  it("retains the original lease if a failed promotion changes during pointer recovery", async () => {
    const { provider, coord, primary, recover } = await heldMutation("PROMOTE");
    provider.lastAliasRequest!.jobStatus = "failed";
    provider.productionDeploymentId = "dpl-A";
    primary.revertEditionPointersBeforeShellRollback = async () => { provider.productionDeploymentId = "other"; };
    await expect(recover(primary)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect((await coord.readLease())?.lease.intent.action).toBe("PROMOTE");
    expect(provider.rollbackCalls).toEqual([]);
  });
});

describe("compareSemver", () => {
  it.each([
    ["1.0.0-2", "1.0.0-10"], ["1.0.0-1", "1.0.0--"],
    ["1.01.0", "1.2.0"], ["1.0.01", "1.0.2"], ["1.2", "1.2.1"],
    ["1.2.3-01", "1.2.3-2"], ["1.0.0-010", "1.0.0-99"],
    ["1.2.3-", "1.2.3"], ["1.2.3-+b", "1.2.3"], ["1.2.0", "1.2.3."],
    ["1.0.0-a-2", "1.0.0-b-1"],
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

  it.each([
    ["1.2", "1.2.0"], ["1", "1.0.0"], ["1.2.3-1", "1.2.3-01"],
    [" 1.0.0", "1.0.0"],
  ])(
    "compares legacy equivalents %s and %s both ways", (a, b) => {
      expect(compareSemver(a, b)).toBe(0);
      expect(compareSemver(b, a)).toBe(0);
    },
  );

  it.each([
    ["1.2.3+build.5", "1.2.3"],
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
  return { fake, logA, witnessB, ledger, provider, coord, primary, request, forward, recover, consumed: () => consumed };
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

it("checks the approval epoch before validating a publication", async () => {
  const f = publication();
  await f.ledger.recordRestriction({ op_type: "EPOCH_INCREMENT", epoch: 2, op_id: "advance", payload: { new_epoch: 2 } });
  const validate = vi.spyOn(f.primary, "validatePreconditions");
  const promote = vi.spyOn(f.provider, "promote");
  await expect(f.forward()).rejects.toBeInstanceOf(PublicationRejectedError);
  expect(validate).not.toHaveBeenCalled();
  expect(promote).not.toHaveBeenCalled();
  expect(await f.coord.readLease()).toBeNull();
});

it.each(["first attempt", "conflict retry"])("checks the approval epoch at dispatch (%s)", async attempt => {
  const f = publication();
  const advance = () => f.ledger.recordRestriction({
    op_type: "EPOCH_INCREMENT", epoch: 2, op_id: "advance", payload: { new_epoch: 2 },
  });
  const promote = vi.spyOn(f.provider, "promote");
  if (attempt === "first attempt") {
    const write = f.logA.putIfAbsent.bind(f.logA);
    vi.spyOn(f.logA, "putIfAbsent").mockImplementation(async (key, body) => {
      const result = await write(key, body);
      if (key === SHELL_LEASE_KEY) await advance();
      return result;
    });
  } else {
    promote.mockImplementationOnce(async () => {
      await advance();
      return { status: 409 };
    });
  }
  await expect(f.forward()).rejects.toBeInstanceOf(PublicationRejectedError);
  expect(promote).toHaveBeenCalledTimes(attempt === "first attempt" ? 0 : 1);
  expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe(attempt === "first attempt" ? "PREPARED" : "REJECTED");
  expect(f.provider.productionDeploymentId).toBe("dpl-A");
});

it("checks approval expiry between lease acquisition and dispatch", async () => {
  const f = publication();
  const request = f.request();
  const expiry = Date.parse(request.approval.expires_at);
  let now = expiry - 1;
  const coord = new SerializedShellCoordinator("fixture", f.provider, f.logA, f.ledger, () => new Date(now));
  const write = f.logA.putIfAbsent.bind(f.logA);
  vi.spyOn(f.logA, "putIfAbsent").mockImplementation(async (key, body) => {
    const result = await write(key, body);
    if (key === SHELL_LEASE_KEY) now = expiry;
    return result;
  });
  const promote = vi.spyOn(f.provider, "promote");
  await expect(coord.executeForwardPublication(request)).rejects.toThrow("Owner approval expired");
  expect((await coord.readLease())?.lease).toMatchObject({ token_id: "unlabelled", dispatch: { phase: "PREPARED" } });
  expect(promote).not.toHaveBeenCalled();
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

it.each([...legacyMinimums, "1.01.0", "1.0.01", "1", "1.2", "1.0.0-01", "1.0.0-", "1.0.0-+b", "1.0.0-a..b", "1.0.0+b..c"])(
  "refuses malformed publication minimum %j before taking a lease", async minimum => {
    const { forward, provider, fake } = publication();
    const promote = vi.spyOn(provider, "promote");
    const result = forward(minimum);
    await expect(result).rejects.toBeInstanceOf(PublicationRejectedError);
    await expect(result).rejects.toThrow("Invalid minShellVersion " + JSON.stringify(minimum));
    expect(fake.r2.has(SHELL_LEASE_KEY)).toBe(false);
    expect(promote).not.toHaveBeenCalled();
  },
);

it.each(["1.0.0--", "1.0.0-rc-1.0+01", "1.0.0-01a+build.5"])("allows valid publication minimum %s", async minimum => {
  expect((await publication().forward(minimum)).status).toBe("LIVE_VERIFIED");
});

async function heldMutation(action: "PROMOTE" | "ROLLBACK", epoch = 1) {
  const f = publication();
  const intent = {
    intent_id: "held", op_id: "held-op", publication_rev: 1, expected_epoch: epoch, action,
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
    expect(provider.rollbackCalls).toEqual(live === "dpl-A" ? [] : ["dpl-A"]);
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
  expect((await coord.readLease())?.lease.token_id).toBe("unlabelled");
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

describe("epoch fence for an unsealed ABORT", () => {
  async function stranded() {
    const f = publication();
    const commit = f.ledger.commitGrant.bind(f.ledger);
    f.ledger.commitGrant = async () => { throw new Error("stranded proposal"); };
    await expect(f.forward()).rejects.toThrow("stranded proposal");
    const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
    const epoch = vi.spyOn(f.ledger, "recordRestriction");
    const tryAbortGrant = vi.fn();
    const getDecisionOutcome = vi.fn();
    // Leave ordinary decision reads on the underlying ledger. Inject the
    // competing outcome only for the explicit post-fence lookup.
    Object.assign(f.ledger, {
      tryAbortGrant: async (request: unknown) => {
        const result = await tryAbortGrant(request);
        Object.assign(f.ledger, {
          getDecisionOutcome: (op: string) => {
            Reflect.deleteProperty(f.ledger, "getDecisionOutcome");
            return getDecisionOutcome(op);
          },
        });
        return result;
      },
    });
    return { ...f, epoch, revert, tryAbortGrant, getDecisionOutcome, commit };
  }

  it.each([
    ["no_signing_key", "absent", 2],
    ["occupied_without_valid_proof", "invalid", 2],
    ["no_signing_key", "absent", 4],
    ["occupied_without_valid_proof", "invalid", 4],
    ["superseded", "superseded", 3],
  ] as const)("continues after %s only once the epoch is witnessed", async (reason, status, epoch) => {
    const f = await stranded();
    f.tryAbortGrant.mockResolvedValue({ sealed: false, reason, epoch });
    f.getDecisionOutcome.mockImplementation(async (op: string) => {
      expect(op).toBe("forward");
      const state = await f.ledger.reconstruct();
      expect(state.epoch).toBe(epoch);
      expect(state.witnessedSeq).toBe(state.logASeq);
      expect(f.revert).not.toHaveBeenCalled();
      expect(f.provider.rollbackCalls).toEqual([]);
      return { status, epoch };
    });
    await expect(f.recover(f.primary)).resolves.toMatchObject({ status: "rolled_back", newEpoch: epoch });
    expect(f.tryAbortGrant).toHaveBeenCalledWith(expect.objectContaining({ op_id: "forward", ref_seq: 1 }));
    expect(f.getDecisionOutcome).toHaveBeenCalled();
    expect(f.revert).toHaveBeenCalledWith(epoch);
    expect(f.provider.rollbackCalls).toEqual(["dpl-A"]);
    expect(await f.coord.readLease()).toBeNull();
  });

  it("preserves the original grant across a failed epoch witness", async () => {
    const f = await stranded();
    f.tryAbortGrant.mockResolvedValue({ sealed: false, reason: "no_signing_key", epoch: 1 });
    f.epoch.mockRestore();
    const append = f.ledger.recordRestriction.bind(f.ledger);
    vi.spyOn(f.ledger, "recordRestriction").mockImplementationOnce(async request => {
      const result = await append(request);
      return { ...result, witnessed: false as const };
    });
    await expect(f.recover(f.primary)).rejects.toThrow(/NOT confirmed/);
    expect((await f.coord.readLease())?.lease.intent.op_id).toBe("forward");
    expect(f.getDecisionOutcome).not.toHaveBeenCalled();
    expect(f.revert).not.toHaveBeenCalled();
    expect(f.provider.rollbackCalls).toEqual([]);
    Reflect.deleteProperty(f.ledger, "getDecisionOutcome");
    f.getDecisionOutcome.mockResolvedValue({ status: "absent" });
    await expect(f.recover(f.primary)).resolves.toMatchObject({ status: "rolled_back", newEpoch: 2 });
    expect((await f.ledger.reconstruct()).logASeq).toBe(2);
  });

  it("blocks a sequenced COMMIT arriving before the epoch and retries through activation", async () => {
    const f = await stranded();
    f.tryAbortGrant.mockImplementation(async () => {
      await f.commit({ epoch: 1, op_id: "forward", ref_seq: 1 });
      return { sealed: false, reason: "no_signing_key", epoch: 1 };
    });
    f.getDecisionOutcome.mockResolvedValue({ status: "invalid" });
    await expect(f.recover(f.primary)).rejects.toThrow(/COMMIT raced/);
    expect((await f.coord.readLease())?.lease.intent.op_id).toBe("forward");
    expect(f.provider.rollbackCalls).toEqual([]);
    expect(f.revert).not.toHaveBeenCalled();
    expect((await f.recover(f.primary)).status).toBe("blocked_pending_primary_activation");
    f.primary.isPointerActivatedAndApprovalConsumed = async id => id === "approval";
    expect((await f.recover(f.primary)).status).toBe("rolled_back");
  });

  it.each(["pending", "sequenced"])("retains the grant on a %s COMMIT proof", async status => {
    const f = await stranded();
    f.tryAbortGrant.mockResolvedValue({ sealed: false, reason: "no_signing_key", epoch: 1 });
    f.getDecisionOutcome.mockResolvedValue({ status, decision: { record: { decision: "COMMIT" } } });
    await expect(f.recover(f.primary)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(f.revert).not.toHaveBeenCalled();
    expect(f.provider.rollbackCalls).toEqual([]);
    expect((await f.coord.readLease())?.lease.intent.op_id).toBe("forward");
  });

  it("propagates uncertain storage failures without advancing the epoch", async () => {
    const f = await stranded();
    f.tryAbortGrant.mockRejectedValue(new StorageUnavailableError("unavailable"));
    await expect(f.recover(f.primary)).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(f.epoch).not.toHaveBeenCalled();
    expect(f.provider.rollbackCalls).toEqual([]);
  });
});

describe("takeover epoch and lease order", () => {
  const proposal = {
    op_id: "held-op", op_type: "REINSTATE_COPY" as const, payload: { copy_id: "held-copy" },
  };
  const advance = (ledger: TwoPhaseLedger, epoch: number) => ledger.recordRestriction({
    epoch, op_id: "other-epoch", op_type: "EPOCH_INCREMENT", payload: { new_epoch: epoch, reason: "other" },
  });

  it("fences a late proposal and commit after an unsealed pre-PROPOSE takeover", async () => {
    const { ledger, recover } = await heldMutation("PROMOTE");
    const abort = vi.spyOn(ledger, "tryAbortGrant").mockResolvedValueOnce({
      sealed: false, reason: "no_signing_key", epoch: 0,
    });
    await expect(recover()).resolves.toMatchObject({ newEpoch: 2 });
    expect(abort).toHaveBeenCalledWith(expect.objectContaining({ ref_intent_id: "held" }));
    await expect(ledger.proposeGrant({ ...proposal, epoch: 1 })).rejects.toThrow(/Stale epoch/);
    await expect(ledger.commitGrant({ op_id: proposal.op_id, epoch: 1, ref_seq: 1 }))
      .rejects.toBeInstanceOf(PreconditionFailedError);
    expect(await ledger.findSequencedDecisionForOp(proposal.op_id)).toBeNull();
  });

  it("uses the current ledger epoch when a lease at one already has an ABORT", async () => {
    const { ledger, recover } = await heldMutation("PROMOTE");
    await ledger.abortGrant({ op_id: proposal.op_id, epoch: 1, ref_intent_id: "held" });
    await advance(ledger, 4);
    await expect(recover()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 4 });
  });

  it("advances beyond a newer proposal and refuses a late COMMIT at its epoch", async () => {
    const { ledger, recover } = await heldMutation("PROMOTE");
    const { entry } = await ledger.proposeGrant({ ...proposal, epoch: 2 });
    vi.spyOn(ledger, "tryAbortGrant").mockResolvedValueOnce({ sealed: false, reason: "no_signing_key", epoch: 2 });
    await expect(recover()).resolves.toMatchObject({ newEpoch: 3 });
    await expect(ledger.commitGrant({ op_id: proposal.op_id, epoch: 2, ref_seq: entry.seq }))
      .rejects.toThrow(/superseded by epoch 3/);
  });

  it.each(["tryAbortGrant", "getDecisionOutcome"] as const)("requires abortGrant without %s", async missing => {
    const { ledger, recover } = await heldMutation("PROMOTE");
    // The legacy reader has no decision and does not call getDecisionOutcome internally.
    vi.spyOn(ledger, "getDecision").mockResolvedValue(null);
    const abort = vi.spyOn(ledger, "abortGrant");
    const attempt = vi.spyOn(ledger, "tryAbortGrant");
    Object.assign(ledger, { [missing]: undefined });
    await expect(recover()).resolves.toMatchObject({ newEpoch: 2 });
    expect(attempt).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledOnce();
  });

  it("fences a paused claimant before pointers and POST and publishes the winning rollback identity", async () => {
    const { ledger, provider, primary, coord, recover, intent } = await heldMutation("PROMOTE");
    const pointers = vi.spyOn(primary, "revertEditionPointersBeforeShellRollback");
    const post = provider.rollback.bind(provider);
    provider.rollback = async (...args) => {
      expect((await coord.readLease())?.lease).toMatchObject({
        lease_generation: 3, intent: { action: "ROLLBACK", op_id: "rb-op-held-op", expected_epoch: 2 },
      });
      return post(...args);
    };
    const record = ledger.recordRestriction.bind(ledger);
    vi.spyOn(ledger, "recordRestriction").mockImplementationOnce(async request => {
      const result = await record(request);
      expect((await coord.readLease())?.lease).toMatchObject({ lease_generation: 2, intent });
      await expect(recover(primary)).resolves.toMatchObject({ newEpoch: 2 });
      return result;
    });
    await expect(recover(primary)).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(pointers).toHaveBeenCalledOnce();
    expect(provider.rollbackCalls).toEqual(["dpl-A"]);
    expect(await coord.readLease()).toBeNull();
  });

  it("uses the sealed ABORT epoch when the ledger advances during takeover", async () => {
    const { ledger, recover } = await heldMutation("PROMOTE");
    await advance(ledger, 1);
    const attempt = ledger.tryAbortGrant.bind(ledger);
    vi.spyOn(ledger, "tryAbortGrant").mockImplementationOnce(async request => {
      await ledger.recordRestriction({
        epoch: 4, op_id: "race", op_type: "EPOCH_INCREMENT", payload: { new_epoch: 4, reason: "race" },
      });
      return attempt(request);
    });
    await expect(recover()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 4 });
  });

  it.each(["no_signing_key", "occupied_without_valid_proof"] as const)(
    "retains the grant when the %s epoch lower bound is stale", async reason => {
      const { ledger, recover, coord, provider, intent } = await heldMutation("PROMOTE");
      vi.spyOn(ledger, "tryAbortGrant").mockImplementationOnce(async () => {
        await advance(ledger, 4);
        return { sealed: false, reason, epoch: 1 };
      });
      await expect(recover()).rejects.toThrow(/Stale epoch/);
      expect((await coord.readLease())?.lease.intent).toEqual(intent);
      expect(provider.rollbackCalls).toEqual([]);
      await expect(recover()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 4 });
    },
  );

  it("retains the original intent when the epoch witness fails after a sealed ABORT", async () => {
    const { witnessB, ledger, recover, coord, primary, provider, intent } = await heldMutation("PROMOTE");
    const pointers = vi.spyOn(primary, "revertEditionPointersBeforeShellRollback");
    const commit = witnessB.commitHead.bind(witnessB);
    witnessB.commitHead = async (head, proof) => {
      if (head.epoch === 2) throw new StorageUnavailableError("witness offline");
      return commit(head, proof);
    };
    await expect(recover(primary)).rejects.toThrow(/NOT confirmed by Witness B/);
    expect((await ledger.findSequencedDecisionForOp(intent.op_id))?.kind).toBe("ABORT");
    expect((await coord.readLease())?.lease.intent).toEqual(intent);
    expect(pointers).not.toHaveBeenCalled();
    expect(provider.rollbackCalls).toEqual([]);
    witnessB.commitHead = commit;
    await expect(recover(primary)).resolves.toMatchObject({ status: "rolled_back", newEpoch: 2 });
    expect(provider.rollbackCalls).toEqual(["dpl-A"]);
  });

  it("advances past a superseded lease even if its returned epoch is unchanged", async () => {
    const { ledger, recover } = await heldMutation("PROMOTE", 2);
    vi.spyOn(ledger, "tryAbortGrant").mockResolvedValueOnce({ sealed: false, reason: "superseded", epoch: 2 });
    await expect(recover()).resolves.toMatchObject({ newEpoch: 3 });
  });

  it("allows a racing sequenced ABORT after the epoch fence", async () => {
    const { ledger, recover } = await heldMutation("PROMOTE");
    vi.spyOn(ledger, "tryAbortGrant").mockImplementationOnce(async request => {
      await ledger.abortGrant(request);
      return { sealed: false, reason: "no_signing_key", epoch: 1 };
    });
    await expect(recover()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 2 });
  });
});

describe("conditional shell dispatch journal", () => {
  function fixture() {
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
    const { store, journal, start, owner, intent } = fixture();
    const create = store.putIfAbsent.bind(store);
    const update = store.putIfMatch.bind(store);
    store.putIfAbsent = async (...args) => { await create(...args); throw new StorageUnavailableError(); };
    store.putIfMatch = async (...args) => { await update(...args); throw new StorageUnavailableError(); };
    const success = (productionDeploymentId: string) => ({ settlement: { outcome: "succeeded" as const, productionDeploymentId } });
    const sending = await journal.advance(await start(), "DISPATCHING");
    const refused = await journal.advance(sending, "REJECTED", { refusals: [409] });
    expect(() => journal.advance(refused, "DISPATCHING", { refusals: [] })).toThrow(PreconditionFailedError);
    const claimed = await journal.claim(refused, { ...owner, holderId: "operator" });
    expect(claimed.lease.lease_generation).toBe(2);
    await expect(journal.advance(refused, "DISPATCHING")).rejects.toBeInstanceOf(PreconditionFailedError);
    const accepted = await journal.advance(await journal.advance(claimed, "DISPATCHING"), "ACCEPTED");
    const settled = await journal.advance(accepted, "SETTLED", success("after"));
    expect(() => journal.rollback(settled, intent, { kind: "publication", approval_hash: sha256Hex("approval") }))
      .toThrow(PreconditionFailedError);
    expect(() => journal.rollback(settled, intent, { kind: "reversion", source_op_id: "op" }))
      .toThrow(PreconditionFailedError);
    expect(() => journal.rollback(settled, { ...intent, action: "ROLLBACK" },
      { kind: "publication", approval_hash: sha256Hex("approval") }))
      .toThrow(PreconditionFailedError);
    const rollback = await journal.rollback(settled, {
      ...intent, action: "ROLLBACK", target_deployment_id: "before", prev_deployment_id: "after", expected_epoch: 2,
    }, { kind: "takeover", source_op_id: "op", shell_version: "1.0.0", epoch_op_id: "epoch" }, owner);
    expect(() => journal.advance(rollback, "DISPATCHING")).toThrow(PreconditionFailedError);
    const pending = await journal.advance(rollback, "EPOCH_PENDING");
    const witnessed = await journal.advance(pending, "EPOCH_WITNESSED", { epoch_seq: 2 });
    expect(() => journal.advance(witnessed, "DISPATCHING", { epoch_seq: 3 })).toThrow(PreconditionFailedError);
    const dispatched = await journal.advance(witnessed, "DISPATCHING");
    const terminal = await journal.advance(dispatched, "SETTLED", success("before"));
    await journal.release(terminal);
    expect(await journal.read()).toBeNull();
  });

  it("retains uncertain leases and refuses cancellation after dispatch", async () => {
    const { start, journal, store, intent } = fixture();
    const sending = await journal.advance(await start(), "DISPATCHING");
    await expect(new ShellJournal(store, "other", () => new Date()).read()).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(() => journal.advance(sending, "DISPATCHING")).toThrow(PreconditionFailedError);
    expect(() => journal.rollback(sending, { ...intent, action: "ROLLBACK" },
      { kind: "reversion", source_op_id: "op" })).toThrow(PreconditionFailedError);
    await expect(journal.advance(sending, "REJECTED")).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(() => journal.advance(sending, "CANCELLING")).toThrow(PreconditionFailedError);
    expect(() => journal.release(sending)).toThrow(PreconditionFailedError);
    expect(await journal.read()).toEqual(sending);
  });

  it("does not treat another writer's successor as proof of a lost write", async () => {
    const { start, journal, store, owner } = fixture();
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

const successor = (target: string, primary?: PrimaryPublicationAdapter) => ({
  newHolderId: "successor", newTokenId: "replacement", newToken: "tok-new", rollbackTargetDeploymentId: target,
  rollbackTargetShellVersion: "1.0.0", primaryDbRecovered: !!primary, primary, activeEditionMinShellVersions: [],
  pollIntervalMs: 0, retryBackoffMs: 0,
});

const leaseChanged = new SettlementFreezeError("Lease changed before rollback");

async function replaceHolder({ coord, logA }: ReturnType<typeof publication>) {
  const { lease, etag } = (await coord.readLease())!;
  await writeLease(logA, SHELL_LEASE_KEY, { ...lease, holder_id: "other" }, etag);
}

it("stops before the rollback POST when ownership changes during pointer reversion", async () => {
  const f = await heldMutation("PROMOTE");
  f.primary.revertEditionPointersBeforeShellRollback = () => replaceHolder(f);
  await expect(f.recover(f.primary)).rejects.toThrow(leaseChanged);
  expect(f.provider.rollbackCalls).toEqual([]);
});

it("stops a promotion takeover if the alias changes during pointer reversion", async () => {
  const f = await heldMutation("PROMOTE");
  f.primary.revertEditionPointersBeforeShellRollback = async () => { f.provider.lastAliasRequest!.requestedAt++; };
  await expect(f.recover(f.primary)).rejects.toThrow(/Rollback baseline changed/);
  expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("EPOCH_WITNESSED");
  expect(f.provider.rollbackCalls).toEqual([]);
});

it("stops before retrying when ownership changes during 409 backoff", async () => {
  const f = await heldMutation("PROMOTE");
  f.provider.rollback409Count = 1;
  const first = Promise.withResolvers<void>();
  const write = f.logA.putIfMatch.bind(f.logA);
  vi.spyOn(f.logA, "putIfMatch").mockImplementation(async (key, body, etag) => {
    const receipt = await write(key, body, etag);
    if (key === SHELL_LEASE_KEY && JSON.parse(body).dispatch?.phase === "REJECTED") first.resolve();
    return receipt;
  });
  vi.useFakeTimers();
  try {
    const result = f.coord.recoverOrEmergencyRollback({ ...successor("dpl-A"), retryBackoffMs: 250 });
    await first.promise;
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(249);
    expect(f.provider.rollbackCalls).toEqual(["dpl-A"]);
    await replaceHolder(f);
    const stopped = expect(result).rejects.toThrow(leaseChanged);
    await vi.advanceTimersByTimeAsync(1);
    await stopped;
    expect(f.provider.rollbackCalls).toEqual(["dpl-A"]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([2, 3])("checks ownership before reverting a publication invalidated at check %i", async check => {
  const f = publication();
  let calls = 0;
  f.primary.validatePreconditions = async () => {
    if (++calls !== check) return { ok: true };
    await replaceHolder(f);
    return { ok: false, reason: "withdrawn" };
  };
  await expect(f.forward()).rejects.toThrow(leaseChanged);
  expect(f.provider.rollbackCalls).toEqual([]);
});

it.each([undefined, "DISPATCHING", "ACCEPTED"])("finishes a rollback without a second POST (%s)", async phase => {
  const { provider, recover, coord, ledger, logA, primary } = await heldMutation("PROMOTE");
  const send = provider.rollback.bind(provider);
  vi.spyOn(provider, "rollback").mockImplementationOnce(async (...args) => {
    await send(...args);
    throw new Error("lost rollback response");
  });
  await expect(recover(undefined, false)).rejects.toThrow("lost rollback response");
  const before = await ledger.reconstruct();
  const first = (await coord.readLease())!;
  expect(first.lease.dispatch?.phase).toBe("DISPATCHING");
  // Preserve coverage for legacy leases that have no dispatch evidence.
  const dispatch = phase ? { ...first.lease.dispatch!, phase } : undefined;
  await writeLease(logA, SHELL_LEASE_KEY, { ...first.lease, dispatch }, first.etag);
  const held = await coord.readLease();
  expect(held?.lease.intent.action).toBe("ROLLBACK");
  const pointers = vi.spyOn(primary, "revertEditionPointersBeforeShellRollback").mockImplementation(async () => {
    expect((await coord.readLease())!.lease.dispatch?.phase).toBe(phase && "SETTLED");
  });
  const takeover = () => new SerializedShellCoordinator("fixture", provider, logA, ledger)
    .recoverOrEmergencyRollback(successor("dpl-A", primary));
  // The production pointer moves before the alias finishes switching.
  expect(provider.productionDeploymentId).toBe("dpl-A");
  provider.lastAliasRequest!.jobStatus = "pending";
  await expect(takeover()).rejects.toBeInstanceOf(SettlementFreezeError);
  expect(await coord.readLease()).toEqual(held);
  provider.lastAliasRequest!.jobStatus = "succeeded";
  await expect(takeover()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 2, productionDeploymentId: "dpl-A" });
  expect(provider.rollbackCalls).toEqual(["dpl-A"]);
  expect(pointers).toHaveBeenCalledExactlyOnceWith(2);
  expect((await ledger.reconstruct()).logASeq).toBe(before.logASeq);
  expect(await coord.readLease()).toBeNull();
});

it("stops a late holder when a successor finishes the settled rollback and releases", async () => {
  const { coord, ledger, provider, primary, logA, intent } = await heldMutation("ROLLBACK", 2);
  const epoch = await ledger.recordRestriction({
    epoch: 2, op_id: "epoch", op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2, reason: "rollback" },
  });
  const held = (await coord.readLease())!;
  await writeLease(logA, SHELL_LEASE_KEY, { ...held.lease, dispatch: {
    project_id: "fixture", context: { kind: "takeover", source_op_id: "source", epoch_op_id: "epoch", shell_version: "1.0.0" },
    phase: "ACCEPTED", epoch_seq: epoch.entry.seq, refusals: [],
  } }, held.etag);

  const winner = new SerializedShellCoordinator("fixture", provider, logA, ledger);
  const winnerPrimary = { ...primary, revertEditionPointersBeforeShellRollback: vi.fn() };
  const revert = vi.spyOn(primary, "revertEditionPointersBeforeShellRollback");
  const write = logA.putIfMatch.bind(logA);
  logA.putIfMatch = async (key, body, etag) => {
    const stored = await write(key, body, etag);
    if (key === SHELL_LEASE_KEY && JSON.parse(body).dispatch?.phase === "SETTLED") {
      // Suspend the first holder after its write until the next publication owns the lease.
      logA.putIfMatch = write;
      await winner.recoverOrEmergencyRollback(successor("dpl-B", winnerPrimary));
      await winner.acquireLease({ holderId: "next", tokenId: "next", intent: {
        ...intent, action: "PROMOTE", op_id: "next", intent_id: "next", prev_deployment_id: "dpl-B", target_deployment_id: "dpl-C",
      } });
    }
    return stored;
  };
  await expect(coord.recoverOrEmergencyRollback(successor("dpl-B", primary))).rejects.toThrow(leaseChanged);
  expect(winnerPrimary.revertEditionPointersBeforeShellRollback).toHaveBeenCalledExactlyOnceWith(2);
  expect(revert).not.toHaveBeenCalled();
  expect(provider.rollbackCalls).toEqual([]);
  expect((await coord.readLease())?.lease.holder_id).toBe("next");
});

it.each(["outcome", "target", "height", "epoch"])("checks rollback %s before finishing", async fault => {
  const { coord, provider, ledger } = await heldMutation("ROLLBACK");
  const held = await coord.readLease();
  const state = await ledger.reconstruct();
  vi.spyOn(ledger, "reconstruct").mockResolvedValue({ ...state, epoch: fault === "epoch" ? 0 : 1,
    logASeq: fault === "height" ? 1 : 0 });
  if (fault === "outcome") {
    provider.lastAliasRequest!.jobStatus = "failed";
    provider.productionDeploymentId = "dpl-A";
  }
  const abort = vi.spyOn(ledger, "tryAbortGrant").mockRejectedValue(new Error("new takeover"));
  const retry = fault === "outcome";
  await expect(coord.recoverOrEmergencyRollback(successor(fault === "target" ? "dpl-C" : "dpl-B")))
    .rejects.toThrow(retry ? /new takeover/ : fault === "target" ? /Signed takeover target required/ : /epoch not witnessed/);
  expect(abort).toHaveBeenCalledTimes(retry ? 1 : 0);
  expect(await coord.readLease()).toEqual(held);
  expect(provider.rollbackCalls).toEqual([]);
});

it.each([true, false])("applies the committed edition minimum during takeover (withdrawn: %s)", async withdrawn => {
  const f = publication();
  const activate = f.primary.activatePointerAndConsumeApproval.bind(f.primary);
  f.primary.activatePointerAndConsumeApproval = async params => {
    if (withdrawn) {
      await f.ledger.recordRestriction({ op_type: "WITHDRAW_EDITION", epoch: 1, op_id: "withdraw", payload: { edition_id: "ed" } });
    }
    await activate(params);
    throw new Error("primary interrupted");
  };
  await expect(f.forward("2.0.0")).rejects.toThrow("primary interrupted");
  const state = await f.ledger.reconstruct();
  expect(state.editions.get("ed")?.min_shell_version).toBe("2.0.0");
  expect(state.withdrawnEditions.has("ed")).toBe(withdrawn);
  expect(f.provider.productionDeploymentId).toBe("dpl-B");
  const held = await f.coord.readLease();
  f.fake.requests.length = 0;
  if (withdrawn) {
    await expect(f.recover(f.primary)).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-A" });
    expect(await f.coord.readLease()).toBeNull();
  } else {
    await expect(f.recover(f.primary)).rejects.toBeInstanceOf(IncompatibleShellError);
    await expect(f.recover(undefined, false)).rejects.toBeInstanceOf(IncompatibleShellError);
    expect(f.fake.requests.every(r => r.method === "GET")).toBe(true);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.provider.rollbackCalls).toEqual([]);
  }
});

async function proposeEdition(ledger: TwoPhaseLedger, minimum = "2.0.0") {
  const { entry } = await ledger.proposeGrant({
    epoch: 1, op_type: "EDITION_POINTER_SET", op_id: "edition",
    payload: { edition_id: "ed", bundle_sha256: sha256Hex("bundle"), min_shell_version: minimum,
      publication_rev: 1, release_epoch: 1, approval_id: "edition-approval" },
  });
  return { op_id: "edition", epoch: 1, ref_seq: entry.seq };
}

async function withdrawEdition(ledger: TwoPhaseLedger) {
  await ledger.recordRestriction({ op_type: "WITHDRAW_EDITION", epoch: 1, op_id: "withdraw", payload: { edition_id: "ed" } });
}

async function reinstateEdition(ledger: TwoPhaseLedger, epoch: number) {
  const { entry } = await ledger.proposeGrant({
    op_id: "restore", op_type: "REINSTATE_EDITION", epoch, payload: { edition_id: "ed" },
  });
  await ledger.commitGrant({ op_id: "restore", epoch, ref_seq: entry.seq });
}

it.each(["REINSTATE_EDITION", "REINSTATE_COPY"] as const)("guards %s with the coordinator's shell store", async op_type => {
  const f = publication();
  const shell = new InMemoryObjectStore();
  const coord = new SerializedShellCoordinator("fixture", f.provider, shell, f.ledger);
  const payload = op_type === "REINSTATE_EDITION" ? { edition_id: "ed" } : { copy_id: "copy" };
  const { entry } = await f.ledger.proposeGrant({ op_id: "restore", op_type, epoch: 1, payload });
  const request = { op_id: "restore", ref_seq: entry.seq, epoch: 1 };
  const { etag } = await coord.acquireLease({ holderId: "publisher", tokenId: "release", intent: {
    intent_id: "held", op_id: "held-op", publication_rev: 1, expected_epoch: 1, action: "PROMOTE",
    prev_deployment_id: "dpl-A", target_deployment_id: "dpl-B",
    prev_last_alias_request: null, started_at: new Date().toISOString(),
  } });
  await expect(coord.commitReinstatement(request)).rejects.toThrow(/Shell lease held/);
  expect(await f.ledger.getDecision("restore")).toBeNull();
  const pending = await writeLease(shell, SHELL_LEASE_KEY, { state: "released", generation: 1, pointers_pending_epoch: 1 }, etag);
  await expect(coord.commitReinstatement(request)).rejects.toThrow(/pointer reconciliation required/);
  expect(await f.ledger.getDecision("restore")).toBeNull();
  await releaseLease(shell, SHELL_LEASE_KEY, 1, pending.etag);
  await expect(coord.commitReinstatement(request)).resolves.toMatchObject({ witnessed: true });
});

it("refuses a pointer proposal through the reinstatement entry point", async () => {
  const f = publication();
  await expect(f.coord.commitReinstatement(await proposeEdition(f.ledger))).rejects.toBeInstanceOf(PreconditionFailedError);
  expect(await f.ledger.getDecision("edition")).toBeNull();
});

it.each(["epoch", "ref_seq", "missing proposal"])("requires a matching reinstatement proposal (%s)", async fault => {
  const { coord, ledger } = publication();
  const { entry } = await ledger.proposeGrant({
    op_id: "restore", op_type: "REINSTATE_EDITION", epoch: 1, payload: { edition_id: "ed" },
  });
  const op_id = fault === "missing proposal" ? "missing" : entry.op_id;
  await expect(coord.commitReinstatement({
    op_id, epoch: fault === "epoch" ? 2 : 1, ref_seq: fault === "ref_seq" ? entry.seq + 1 : entry.seq,
  })).rejects.toThrow(/Matching reinstatement proposal required/);
  expect(await ledger.getDecision(op_id)).toBeNull();
});

function reinstateBeforeEpoch(ledger: TwoPhaseLedger) {
  const record = ledger.recordRestriction.bind(ledger);
  vi.spyOn(ledger, "recordRestriction").mockImplementationOnce(async request => {
    expect(request.op_type).toBe("EPOCH_INCREMENT");
    await reinstateEdition(ledger, 1);
    return record(request);
  });
}

it("checks an edition reinstatement before takeover changes pointers", async () => {
  const f = await heldMutation("PROMOTE");
  await f.ledger.commitGrant(await proposeEdition(f.ledger));
  await withdrawEdition(f.ledger);
  reinstateBeforeEpoch(f.ledger);
  const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
  await expect(f.recover(f.primary)).rejects.toBeInstanceOf(IncompatibleShellError);
  const state = await f.ledger.reconstruct();
  expect(state.epoch).toBe(2);
  expect(state.witnessedSeq).toBe(state.logASeq);
  expect(state.withdrawnEditions.has("ed")).toBe(false);
  expect(revert).not.toHaveBeenCalled();
  expect(f.provider.rollbackCalls).toEqual([]);
  expect((await f.coord.readLease())?.lease.intent).toEqual(f.intent);
  await expect(f.coord.recoverOrEmergencyRollback({
    ...successor("dpl-C", f.primary), rollbackTargetShellVersion: "2.0.0",
  })).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-C" });
  expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
});

it("checks the edition minimum of a COMMIT completed during reconciliation", async () => {
  const f = await heldMutation("PROMOTE");
  await f.ledger.writeAtomicDecision({ ...await proposeEdition(f.ledger), decision: "COMMIT" });
  expect((await f.ledger.reconstruct()).editions.size).toBe(0);
  const held = await f.coord.readLease();
  await expect(f.recover(f.primary)).rejects.toBeInstanceOf(IncompatibleShellError);
  expect((await f.ledger.reconstruct()).editions.get("ed")?.min_shell_version).toBe("2.0.0");
  expect(await f.coord.readLease()).toEqual(held);
  expect(f.provider.rollbackCalls).toEqual([]);
});

it.each(["match", "other target", "failed", "promote"])("settles only a matching completed rollback (%s)", async mode => {
  const f = await heldMutation(mode === "promote" ? "PROMOTE" : "ROLLBACK");
  await f.ledger.commitGrant(await proposeEdition(f.ledger));
  if (mode === "failed") {
    f.provider.lastAliasRequest!.jobStatus = "failed";
    f.provider.productionDeploymentId = "dpl-A";
  }
  const held = await f.coord.readLease();
  f.fake.requests.length = 0;
  const recovery = f.coord.recoverOrEmergencyRollback({
    ...successor(mode === "other target" ? "dpl-C" : "dpl-B", f.primary), activeEditionMinShellVersions: ["2.0.0"],
  });
  if (mode === "match") {
    await expect(recovery).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-B", newEpoch: 1 });
    expect(await f.coord.readLease()).toBeNull();
  } else {
    await expect(recovery).rejects.toBeInstanceOf(IncompatibleShellError);
    expect(f.fake.requests.every(r => r.method === "GET")).toBe(true);
    expect(await f.coord.readLease()).toEqual(held);
  }
  expect(f.provider.rollbackCalls).toEqual([]);
});

it("checks minimum versions before the first write", async () => {
  const f = await heldMutation("PROMOTE");
  await f.ledger.commitGrant(await proposeEdition(f.ledger));
  const held = await f.coord.readLease();
  f.fake.requests.length = 0;
  await expect(f.recover(f.primary)).rejects.toBeInstanceOf(IncompatibleShellError);
  expect(f.fake.requests.every(r => r.method === "GET")).toBe(true);
  expect(await f.coord.readLease()).toEqual(held);
  expect(f.provider.rollbackCalls).toEqual([]);
});

describe("takeover target authorization", () => {
  async function takeover() {
    const f = await heldMutation("PROMOTE");
    await f.ledger.commitGrant(await proposeEdition(f.ledger));
    await withdrawEdition(f.ledger);
    const verify = vi.fn(async () => true);
    const now = new Date();
    const coord = new SerializedShellCoordinator("fixture", f.provider, f.logA, f.ledger, () => now, {
      verifyTakeoverTargetAuthorization: verify,
    });
    async function choice(target = "dpl-C", online = true) {
      const { lease } = (await coord.readLease())!;
      return {
        ...successor(target, online ? f.primary : undefined), rollbackTargetShellVersion: "2.0.0",
        targetAuthorization: {
          purpose: "takeover-target" as const, intent_id: lease.intent.intent_id, project_id: "fixture",
          source_deployment_id: f.provider.productionDeploymentId!, target_deployment_id: target, target_shell_version: "2.0.0",
          expected_epoch: lease.intent.expected_epoch, lease_generation: lease.lease_generation + 1, primary_available: online,
          expires_at: new Date(now.getTime() + 60000).toISOString(), nonce: "choice", signature: "fixture",
        },
      };
    }
    const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
    const send = vi.spyOn(f.provider, "rollback");
    async function interrupt() {
      revert.mockRejectedValueOnce(new Error("interrupted"));
      await expect(f.recover(f.primary)).rejects.toThrow("interrupted");
      expect((await coord.readLease())?.lease.dispatch?.phase).toBe("EPOCH_WITNESSED");
      revert.mockClear();
    }
    return { ...f, verify, now, choice, interrupt, revert, send, retry: coord.recoverOrEmergencyRollback.bind(coord) };
  }

  it.each([
    ["failed", false], ["failed", true], ["skipped", false], ["skipped", true], ["succeeded", true],
  ] as const)("starts a new takeover after %s with reinstatement=%s", async (outcome, reinstate) => {
    const f = await takeover();
    f.provider.rollbackOutcome = outcome;
    if (outcome === "succeeded") {
      const write = f.logA.putIfMatch.bind(f.logA);
      vi.spyOn(f.logA, "putIfMatch").mockImplementation(async (key, body, etag) => {
        if (key === SHELL_LEASE_KEY && JSON.parse(body).state === "released") {
          vi.mocked(f.logA.putIfMatch).mockRestore();
          throw new Error("release interrupted");
        }
        return write(key, body, etag);
      });
      await expect(f.recover(f.primary)).rejects.toThrow("release interrupted");
    } else {
      await expect(f.recover(f.primary)).rejects.toThrow(`outcome=${outcome}`);
    }
    const live = outcome === "succeeded" ? "dpl-A" : "dpl-B";
    expect(f.provider.productionDeploymentId).toBe(live);
    expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe(outcome === "succeeded" ? "SETTLED" : "ACCEPTED");
    if (reinstate) await reinstateEdition(f.ledger, 2);
    f.provider.rollbackOutcome = "succeeded";
    if (outcome === "succeeded" && reinstate) {
      await expect(f.recover(f.primary)).rejects.toBeInstanceOf(IncompatibleShellError);
    }
    const request = await f.choice();
    if (!reinstate) request.rollbackTargetShellVersion = request.targetAuthorization.target_shell_version = "1.0.0";
    const held = await f.coord.readLease();
    await expect(f.retry({ ...request, targetAuthorization: undefined })).rejects.toThrow(/Signed takeover target required/);
    expect(await f.coord.readLease()).toEqual(held);
    expect((await f.ledger.reconstruct()).epoch).toBe(2);
    await expect(f.retry(request)).resolves.toMatchObject({
      status: "rolled_back", newEpoch: 3, productionDeploymentId: "dpl-C",
    });
    expect(f.verify).toHaveBeenCalledExactlyOnceWith(request.targetAuthorization);
    expect(f.provider.rollbackCalls).toEqual(["dpl-A", "dpl-C"]);
    expect(f.provider.lastAliasRequest).toMatchObject({ fromDeploymentId: live, toDeploymentId: "dpl-C" });
    expect(f.revert.mock.calls).toEqual([[2], [3]]);
    expect(await f.coord.readLease()).toBeNull();
  });

  it.each(["pending", "absent"])("retains the lease when the prior job is %s and another target is requested", async status => {
    const f = await takeover();
    f.send.mockImplementationOnce(async (...args) => {
      const result = await FakeVercelApiClient.prototype.rollback.call(f.provider, ...args);
      if (status === "pending") f.provider.lastAliasRequest!.jobStatus = "pending";
      else f.provider.lastAliasRequest = null;
      return result;
    });
    await expect(f.recover(f.primary)).rejects.toThrow(/did not settle/);
    const held = await f.coord.readLease();
    expect(held?.lease.dispatch?.phase).toBe("ACCEPTED");
    await expect(f.retry(successor("dpl-C", f.primary))).rejects.toThrow(/did not settle/);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.revert.mock.calls).toEqual([[2]]);
    expect(f.send).toHaveBeenCalledOnce();
    expect((await f.ledger.reconstruct()).epoch).toBe(2);
  });

  it.each(["missing verifier", "bad signature", "source", "version", "generation", "production", "alias drift"])(
    "refuses a post-settlement replacement with %s", async fault => {
      const f = await takeover();
      f.provider.rollbackOutcome = "failed";
      await expect(f.recover(f.primary)).rejects.toThrow("outcome=failed");
      const held = await f.coord.readLease();
      const before = await f.ledger.reconstruct();
      const request = await f.choice();
      if (fault === "bad signature") f.verify.mockResolvedValueOnce(false);
      if (fault === "source") request.targetAuthorization.source_deployment_id = "other";
      if (fault === "version") request.targetAuthorization.target_shell_version = "3.0.0";
      if (fault === "generation") request.targetAuthorization.lease_generation++;
      if (fault === "production") f.provider.productionDeploymentId = request.targetAuthorization.source_deployment_id = "other";
      if (fault === "alias drift") f.verify.mockImplementationOnce(async () => {
        f.provider.lastAliasRequest!.requestedAt++;
        return true;
      });
      const retry = fault === "missing verifier" ? f.coord.recoverOrEmergencyRollback.bind(f.coord) : f.retry;
      const error = fault === "production" ? /settlement disagrees/ :
        fault === "alias drift" ? /baseline changed/ : /authorization rejected/;
      await expect(retry(request)).rejects.toThrow(error);
      expect(await f.coord.readLease()).toEqual(held);
      expect(await f.ledger.reconstruct()).toMatchObject({ epoch: before.epoch, logASeq: before.logASeq });
      expect(f.revert).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledOnce();
    },
  );

  it("recovers the original settlement if a signed replacement stops before the final lease write", async () => {
    const f = await takeover();
    f.provider.rollbackOutcome = "failed";
    await expect(f.recover(f.primary)).rejects.toThrow("outcome=failed");
    const original = (await f.coord.readLease())!.lease;
    const request = await f.choice();
    const write = f.logA.putIfMatch.bind(f.logA);
    vi.spyOn(f.logA, "putIfMatch").mockImplementation(async (key, body, etag) => {
      if (key === SHELL_LEASE_KEY && JSON.parse(body).intent?.target_deployment_id === "dpl-C") {
        vi.mocked(f.logA.putIfMatch).mockRestore();
        throw new Error("final write interrupted");
      }
      return write(key, body, etag);
    });
    await expect(f.retry(request)).rejects.toThrow("final write interrupted");
    const interim = await f.coord.readLease();
    expect(interim?.lease).toMatchObject({
      lease_generation: original.lease_generation + 1, intent: original.intent, dispatch: original.dispatch,
    });
    const state = await f.ledger.reconstruct();
    expect(state.epoch).toBe(3);
    expect(state.witnessedSeq).toBe(state.logASeq);
    await expect(f.retry(request)).rejects.toThrow(/authorization rejected/);
    expect(await f.coord.readLease()).toEqual(interim);
    f.provider.rollbackOutcome = "succeeded";
    await expect(f.retry(await f.choice())).resolves.toMatchObject({ newEpoch: 3, productionDeploymentId: "dpl-C" });
    expect(f.provider.rollbackCalls).toEqual(["dpl-A", "dpl-C"]);
    expect(f.revert.mock.calls).toEqual([[2], [3]]);
    expect(await f.coord.readLease()).toBeNull();
  });

  it("rejects target authorization when releasing a completed retargeted rollback", async () => {
    const f = await takeover();
    await f.interrupt();
    f.send.mockImplementationOnce(async (...args) => {
      await FakeVercelApiClient.prototype.rollback.call(f.provider, ...args);
      throw new Error("lost reply");
    });
    await expect(f.retry(await f.choice())).rejects.toThrow("lost reply");
    const held = await f.coord.readLease();
    expect(held?.lease.intent.intent_id).toMatch(/^retarget-/);
    const request = await f.choice();
    await expect(f.retry(request)).rejects.toThrow(/Completed rollback needs no replacement/);
    expect(await f.coord.readLease()).toEqual(held);
    await expect(f.retry({ ...request, targetAuthorization: undefined })).resolves.toMatchObject({ status: "rolled_back" });
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("requires renewal if a post-settlement choice expires during pointer reversion", async () => {
    const f = await takeover();
    f.provider.rollbackOutcome = "skipped";
    await expect(f.recover(f.primary)).rejects.toThrow("outcome=skipped");
    const request = await f.choice();
    f.revert.mockImplementationOnce(async () => { f.now.setTime(Date.parse(request.targetAuthorization.expires_at)); });
    await expect(f.retry(request)).rejects.toThrow(/expired/);
    expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("EPOCH_WITNESSED");
    await expect(f.retry({ ...request, targetAuthorization: undefined })).rejects.toThrow(/Signed takeover target required/);
    expect(f.send).toHaveBeenCalledOnce();
    f.provider.rollbackOutcome = "succeeded";
    await expect(f.retry(await f.choice())).resolves.toMatchObject({ newEpoch: 3, productionDeploymentId: "dpl-C" });
  });

  it("refuses target authorization on a held promotion", async () => {
    const f = await takeover();
    const held = await f.coord.readLease();
    f.revert.mockClear();
    f.send.mockClear();
    await expect(f.retry(await f.choice())).rejects.toThrow(/No eligible takeover/);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.revert).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("requires a primary adapter for an online replacement", async () => {
    const f = await takeover();
    await f.interrupt();
    const held = await f.coord.readLease();
    await expect(f.retry({ ...await f.choice(), primary: undefined })).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("starts the replacement settlement clock at the new choice", async () => {
    const f = await takeover();
    await f.interrupt();
    const first = (await f.coord.readLease())!.lease.intent;
    f.now.setTime(Date.parse(first.started_at) + 240_000);
    f.revert.mockImplementationOnce(async () => {
      expect((await f.coord.readLease())!.lease.intent.started_at).toBe(f.now.toISOString());
    });
    f.send.mockImplementationOnce(async (...args) => {
      f.provider.pendingReads = 1;
      return FakeVercelApiClient.prototype.rollback.call(f.provider, ...args);
    });
    await expect(f.retry(await f.choice())).resolves.toMatchObject({ productionDeploymentId: "dpl-C" });
    expect(f.revert).toHaveBeenCalledOnce();
  });

  it("leaves deferred pointers untouched when given a target authorization", async () => {
    const f = await takeover();
    await f.interrupt();
    const request = await f.choice();
    await expect(f.recover(undefined, false)).resolves.toMatchObject({ pointersPending: true });
    const marker = await f.logA.get(SHELL_LEASE_KEY);
    expect(JSON.parse(marker!.body)).toMatchObject({ pointers_pending_epoch: 2 });
    await expect(f.retry(request)).rejects.toThrow(/No active external shell lease/);
    expect(await f.logA.get(SHELL_LEASE_KEY)).toEqual(marker);
    expect(f.revert).not.toHaveBeenCalled();
    await expect(f.recover(f.primary)).rejects.toThrow(/No active external shell lease/);
    expect(f.revert.mock.calls).toEqual([[2]]);
    expect(JSON.parse((await f.logA.get(SHELL_LEASE_KEY))!.body)).not.toHaveProperty("pointers_pending_epoch");
  });

  it.each(["pointers", "409", "restart"])("selects a compatible target after reinstatement during %s", async phase => {
    const f = await takeover();
    if (phase === "pointers") f.revert.mockImplementationOnce(epoch => reinstateEdition(f.ledger, epoch));
    if (phase === "409") f.send.mockImplementationOnce(async () => {
      await reinstateEdition(f.ledger, 2);
      return { status: 409 };
    });
    if (phase === "restart") {
      await f.interrupt();
      await reinstateEdition(f.ledger, 2);
    }
    await expect(f.recover(f.primary)).rejects.toBeInstanceOf(IncompatibleShellError);
    expect(f.revert).toHaveBeenCalledTimes(phase === "restart" ? 0 : 1);
    expect(f.send).toHaveBeenCalledTimes(phase === "409" ? 1 : 0);
    const before = (await f.coord.readLease())!.lease;
    expect(before.dispatch).toMatchObject(phase === "409"
      ? { phase: "REJECTED", refusals: [409] } : { phase: "EPOCH_WITNESSED", refusals: [] });
    const state = await f.ledger.reconstruct();
    const request = await f.choice();
    f.revert.mockImplementationOnce(async epoch => {
      expect(epoch).toBe(2);
      const current = (await f.coord.readLease())!.lease;
      expect(current.lease_generation).toBe(before.lease_generation + 1);
      expect(current.intent).toMatchObject({ target_deployment_id: "dpl-C", expected_epoch: 2 });
      expect(current.intent.intent_id).not.toBe(before.intent.intent_id);
      expect(current.dispatch).toEqual({
        ...before.dispatch, context: { ...before.dispatch!.context, shell_version: "2.0.0" },
      });
      expect(JSON.stringify(current)).not.toContain('"signature"');
    });
    await expect(f.retry(request)).resolves.toMatchObject({
      status: "rolled_back", newEpoch: 2, opId: "held-op", productionDeploymentId: "dpl-C",
    });
    expect(f.verify).toHaveBeenCalledWith(request.targetAuthorization);
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
    const after = await f.ledger.reconstruct();
    expect(after.logASeq).toBe(state.logASeq);
    expect(after.withdrawnEditions.has("ed")).toBe(false);
    expect(await f.coord.readLease()).toBeNull();
  });

  it.each(["claim", "dispatch"])("reconstructs after the final provider read before %s", async phase => {
    const f = await takeover();
    await f.interrupt();
    const held = await f.coord.readLease();
    const request = await f.choice();
    request.rollbackTargetShellVersion = request.targetAuthorization.target_shell_version = "1.5.0";
    const read = f.provider.getSettlementInfo.bind(f.provider);
    const schedule = () => {
      vi.spyOn(f.provider, "getSettlementInfo").mockImplementationOnce(async (...args) => {
        await reinstateEdition(f.ledger, 2);
        return read(...args);
      });
    };
    if (phase === "claim") schedule();
    else f.revert.mockImplementationOnce(async () => schedule());
    await expect(f.retry(request)).rejects.toBeInstanceOf(IncompatibleShellError);
    if (phase === "claim") expect(await f.coord.readLease()).toEqual(held);
    else expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("EPOCH_WITNESSED");
    expect(f.send).not.toHaveBeenCalled();
    await expect(f.retry(await f.choice("dpl-D"))).resolves.toMatchObject({ productionDeploymentId: "dpl-D", newEpoch: 2 });
  });

  it("holds a dispatch write lost before the HTTP call even with a signed replacement", async () => {
    const f = await takeover();
    const write = f.logA.putIfMatch.bind(f.logA);
    vi.spyOn(f.logA, "putIfMatch").mockImplementation(async (key, body, etag) => {
      const result = await write(key, body, etag);
      if (key === SHELL_LEASE_KEY && JSON.parse(body).dispatch?.phase === "DISPATCHING") throw new Error("interrupted");
      return result;
    });
    await expect(f.recover(f.primary)).rejects.toThrow("interrupted");
    const held = await f.coord.readLease();
    expect(held?.lease.dispatch?.phase).toBe("DISPATCHING");
    await expect(f.retry(await f.choice())).rejects.toThrow(/did not settle/);
    await expect(f.recover(f.primary)).rejects.toThrow(/did not settle/);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("checks compatibility after a new claim before reverting pointers", async () => {
    const f = await takeover();
    await f.interrupt();
    const claim = f.logA.putIfMatch.bind(f.logA);
    vi.spyOn(f.logA, "putIfMatch").mockImplementation(async (key, body, etag) => {
      const result = await claim(key, body, etag);
      if (key === SHELL_LEASE_KEY && JSON.parse(body).intent?.target_deployment_id === "dpl-C") {
        await reinstateEdition(f.ledger, 2);
      }
      return result;
    });
    const request = await f.choice();
    request.rollbackTargetShellVersion = request.targetAuthorization.target_shell_version = "1.5";
    await expect(f.retry(request)).rejects.toBeInstanceOf(IncompatibleShellError);
    expect(f.revert).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect((await f.coord.readLease())?.lease.intent.target_deployment_id).toBe("dpl-C");
    const next = await f.choice("dpl-D");
    next.rollbackTargetShellVersion = next.targetAuthorization.target_shell_version = "2.0";
    await expect(f.retry(next)).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-D" });
  });

  it("keeps pointer reconciliation pending for an offline replacement", async () => {
    const f = await takeover();
    f.send.mockRejectedValueOnce(new RevokedTokenError(403, "denied"));
    await expect(f.recover(undefined, false)).rejects.toBeInstanceOf(RevokedTokenError);
    await reinstateEdition(f.ledger, 2);
    await expect(f.retry(await f.choice("dpl-C", false))).resolves.toMatchObject({
      status: "rolled_back", newEpoch: 2, pointersPending: true, productionDeploymentId: "dpl-C",
    });
    expect(f.revert).not.toHaveBeenCalled();
    expect(JSON.parse((await f.logA.get(SHELL_LEASE_KEY))!.body)).toMatchObject({ pointers_pending_epoch: 2 });
  });

  it("requires definite refusal evidence throughout a rejected takeover", async () => {
    const f = await takeover();
    await f.interrupt();
    const { lease, etag } = (await f.coord.readLease())!;
    await writeLease(f.logA, SHELL_LEASE_KEY, {
      ...lease, dispatch: { ...lease.dispatch!, phase: "REJECTED", refusals: [409, 422] },
    }, etag);
    const held = await f.coord.readLease();
    await expect(f.retry(await f.choice())).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("keeps the current target while a send may be in flight", async () => {
    const f = await takeover();
    f.send.mockRejectedValueOnce(new Error("lost reply"));
    await expect(f.recover(f.primary)).rejects.toThrow("lost reply");
    const held = await f.coord.readLease();
    expect(held?.lease.dispatch?.phase).toBe("DISPATCHING");
    await expect(f.retry(await f.choice())).rejects.toBeInstanceOf(SettlementFreezeError);
    await expect(f.retry(successor("dpl-C", f.primary))).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("fences the previous holder before sending the replacement", async () => {
    const f = await takeover();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = f.logA.putIfMatch.bind(f.logA);
    vi.spyOn(f.logA, "putIfMatch").mockImplementation(async (key, body, etag) => {
      if (key === SHELL_LEASE_KEY) {
        const lease = JSON.parse(body);
        if (lease.dispatch?.phase === "DISPATCHING" && lease.intent.target_deployment_id === "dpl-A") {
          entered.resolve();
          await resume.promise;
        }
      }
      return write(key, body, etag);
    });
    const first = f.recover(f.primary);
    await entered.promise;
    try {
      await expect(f.retry(await f.choice())).resolves.toMatchObject({ productionDeploymentId: "dpl-C" });
    } finally {
      resume.resolve();
    }
    await expect(first).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
  });

  it("claims only one of two different authorized targets for one generation", async () => {
    const f = await takeover();
    await f.interrupt();
    const choices = await Promise.all([f.choice(), f.choice("dpl-D")]);
    const results = await Promise.allSettled(choices.map(request => f.retry(request)));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.provider.rollbackCalls).toEqual([choices[results.findIndex(r => r.status === "fulfilled")]!.rollbackTargetDeploymentId]);
  });

  it.each([
    { project_id: "other" }, { intent_id: "other" }, { expected_epoch: 1 }, { lease_generation: 2 },
    { source_deployment_id: "other" }, { target_deployment_id: "other" }, { target_shell_version: "3.0.0" },
    { primary_available: false }, { expires_at: new Date(0).toISOString() }, { purpose: "other" }, { signature: "" },
  ])("binds the signed choice to the held takeover (%j)", async mismatch => {
    const f = await takeover();
    await f.interrupt();
    const held = await f.coord.readLease();
    const request = await f.choice();
    Object.assign(request.targetAuthorization, mismatch);
    await expect(f.retry(request)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.revert).not.toHaveBeenCalled();
  });

  it("requires a positive verification and a compatible signed target before claiming", async () => {
    const f = await takeover();
    await f.interrupt();
    const held = await f.coord.readLease();
    const request = await f.choice();
    f.verify.mockResolvedValueOnce(false);
    await expect(f.coord.recoverOrEmergencyRollback(request)).rejects.toBeInstanceOf(SettlementFreezeError);
    await expect(f.retry(request)).rejects.toBeInstanceOf(SettlementFreezeError);
    await expect(f.retry({ ...request, activeEditionMinShellVersions: ["3.0"] })).rejects.toBeInstanceOf(IncompatibleShellError);
    expect(await f.coord.readLease()).toEqual(held);
    expect(f.revert).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("renews an expired choice against the current generation before dispatch", async () => {
    const f = await takeover();
    await f.interrupt();
    const request = await f.choice();
    f.revert.mockImplementationOnce(async () => { f.now.setTime(Date.parse(request.targetAuthorization.expires_at)); });
    await expect(f.retry(request)).rejects.toThrow(/expired/);
    await expect(f.retry(request)).rejects.toBeInstanceOf(SettlementFreezeError);
    await expect(f.retry({ ...request, targetAuthorization: undefined })).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(f.send).not.toHaveBeenCalled();
    await expect(f.retry(await f.choice())).resolves.toMatchObject({ productionDeploymentId: "dpl-C" });
  });
});

describe("takeover dispatch evidence", () => {
  async function refused(code: 401 | 403 | 409) {
    const f = await heldMutation("PROMOTE");
    const send = vi.spyOn(f.provider, "rollback");
    if (code === 409) f.provider.rollback409Count = 5;
    else send.mockRejectedValueOnce(new RevokedTokenError(code, "denied"));
    await expect(f.recover(f.primary)).rejects.toBeInstanceOf(code === 409 ? SettlementFreezeError : RevokedTokenError);
    const held = (await f.coord.readLease())!;
    expect(held.lease.dispatch).toMatchObject({
      phase: "REJECTED", epoch_seq: 2, refusals: code === 409 ? [409, 409, 409, 409, 409] : [code],
      context: { kind: "takeover", source_op_id: "held-op", epoch_op_id: "epoch-inc-2-held" },
    });
    f.provider.validTokens.add("replacement");
    const retry = (overrides = {}) => new SerializedShellCoordinator("fixture", f.provider, f.logA, f.ledger)
      .recoverOrEmergencyRollback({ ...successor("dpl-A", f.primary), newToken: "replacement", ...overrides });
    return { ...f, held, send: send.mockClear(), retry };
  }

  it.each([401, 403, 409] as const)("resumes a proven %i refusal with the same intent and epoch", async code => {
    const f = await refused(code);
    const send = FakeVercelApiClient.prototype.rollback.bind(f.provider);
    f.send.mockImplementationOnce(async (...args) => {
      const current = (await f.coord.readLease())!.lease;
      expect(current.lease_generation).toBe(f.held.lease.lease_generation + 1);
      expect(current.intent).toEqual(f.held.lease.intent);
      expect(current.dispatch).toEqual({ ...f.held.lease.dispatch, phase: "DISPATCHING" });
      return send(...args);
    });
    const before = await f.ledger.reconstruct();
    await expect(f.retry()).resolves.toMatchObject({ status: "rolled_back", opId: "held-op", newEpoch: 2 });
    expect(f.send).toHaveBeenCalledOnce();
    expect((await f.ledger.reconstruct()).logASeq).toBe(before.logASeq);
    expect(await f.coord.readLease()).toBeNull();
  });

  it.each(["target", "version", "alias", "live", "minimum", "epoch", "witness"])("checks %s before resuming", async fault => {
    const f = await refused(403);
    if (fault === "live") f.provider.productionDeploymentId = "other";
    if (fault === "alias") f.provider.lastAliasRequest!.requestedAt++;
    if (fault === "epoch" || fault === "witness") {
      const state = await f.ledger.reconstruct();
      if (fault === "epoch") state.epoch++;
      else state.witnessedSeq--;
      vi.spyOn(f.ledger, "reconstruct").mockResolvedValueOnce(state);
    }
    await expect(f.retry({
      rollbackTargetDeploymentId: fault === "target" ? "other" : "dpl-A",
      rollbackTargetShellVersion: fault === "version" ? "2.0.0" : "1.0.0",
      activeEditionMinShellVersions: fault === "minimum" ? ["2.0.0"] : [],
    })).rejects.toBeInstanceOf(fault === "minimum" ? IncompatibleShellError : SettlementFreezeError);
    expect(f.send).not.toHaveBeenCalled();
    expect(await f.coord.readLease()).toEqual(f.held);
  });

  it("retains the first sixteen refusal codes across rollback attempts", async () => {
    const f = await refused(403);
    f.provider.rollback409Count = 20;
    for (let i = 0; i < 4; i++) await expect(f.retry()).rejects.toThrow(/repeatedly returned 409/);
    expect((await f.coord.readLease())?.lease.dispatch).toMatchObject({
      phase: "REJECTED", refusals: [403, ...Array(15).fill(409)],
    });
    await expect(f.retry()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 2 });
    expect(f.send).toHaveBeenCalledTimes(21);
  });

  it("lets only one fresh holder dispatch the refused intent", async () => {
    const f = await refused(401);
    const attempts = await Promise.allSettled([f.retry(), f.retry()]);
    expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("recovers a witnessed rollback interrupted before dispatch", async () => {
    const f = await heldMutation("PROMOTE");
    vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback").mockRejectedValueOnce(new Error("interrupted"));
    await expect(f.recover(f.primary)).rejects.toThrow("interrupted");
    expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("EPOCH_WITNESSED");
    await expect(f.recover(f.primary)).resolves.toMatchObject({ status: "rolled_back", newEpoch: 2 });
    expect(f.provider.rollbackCalls).toEqual(["dpl-A"]);
  });

  it.each(["timeout", "unrecorded refusal", "unknown status"])("holds an uncertain %s without another dispatch", async fault => {
    const f = await heldMutation("PROMOTE");
    const send = vi.spyOn(f.provider, "rollback");
    if (fault === "timeout") send.mockRejectedValueOnce(new Error("timeout"));
    if (fault === "unknown status") send.mockResolvedValueOnce({ status: 500 });
    if (fault === "unrecorded refusal") {
      send.mockRejectedValueOnce(new RevokedTokenError(403, "denied"));
      const write = f.logA.putIfMatch.bind(f.logA);
      vi.spyOn(f.logA, "putIfMatch").mockImplementation(async (key, body, etag) => {
        if (key === SHELL_LEASE_KEY && JSON.parse(body).dispatch?.phase === "REJECTED") throw new Error("interrupted");
        return write(key, body, etag);
      });
    }
    await expect(f.recover(f.primary)).rejects.toThrow();
    const held = await f.coord.readLease();
    expect(held?.lease.dispatch?.phase).toBe("DISPATCHING");
    await expect(f.recover(f.primary)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(await f.coord.readLease()).toEqual(held);
    expect(send).toHaveBeenCalledOnce();
  });

  it("requires typed provider evidence for a credential refusal", async () => {
    const f = publication();
    vi.spyOn(f.provider, "promote").mockResolvedValueOnce({ status: 401 });
    await expect(f.forward()).rejects.toThrow("PROMOTE rejected (401)");
    expect((await f.coord.readLease())?.lease.dispatch).toMatchObject({ phase: "DISPATCHING", refusals: [] });
  });

  it("cancels a refused publication without sending it again", async () => {
    const f = publication();
    const promote = vi.spyOn(f.provider, "promote").mockRejectedValueOnce(new RevokedTokenError(401, "denied"));
    await expect(f.forward()).rejects.toBeInstanceOf(RevokedTokenError);
    expect((await f.coord.readLease())?.lease.dispatch).toMatchObject({ phase: "REJECTED", refusals: [401] });
    await expect(f.recover(f.primary)).resolves.toMatchObject({ status: "cancelled" });
    expect(promote).toHaveBeenCalledOnce();
    expect(f.provider.rollbackCalls).toEqual([]);
  });
});

describe("prepared shell publication recovery", () => {
  async function interrupted(afterDispatch: boolean) {
    const f = publication();
    const promote = vi.spyOn(f.provider, "promote");
    const write = f.logA.putIfMatch.bind(f.logA);
    vi.spyOn(f.logA, "putIfMatch").mockImplementationOnce(async (...args) => {
      expect(args[0]).toBe(SHELL_LEASE_KEY);
      expect(JSON.parse(args[1]).dispatch.phase).toBe("DISPATCHING");
      if (afterDispatch) await write(...args);
      throw new Error("stopped at dispatch");
    });
    await expect(f.forward()).rejects.toThrow("stopped at dispatch");
    const held = (await f.coord.readLease())!;
    expect(held.lease.dispatch?.phase).toBe(afterDispatch ? "DISPATCHING" : "PREPARED");
    expect(held.lease.dispatch?.context.kind).toBe("publication");
    const takeover = (target = "dpl-A") => new SerializedShellCoordinator("fixture", f.provider, f.logA, f.ledger)
      .recoverOrEmergencyRollback(successor(target, f.primary));
    return { ...f, held, takeover, promote };
  }

  it("witnesses an intent ABORT and releases a promotion stopped before the dispatch write", async () => {
    const f = await interrupted(false);
    await expect(f.takeover()).resolves.toEqual({ status: "cancelled", opId: "forward" });
    expect((await f.ledger.getDecision("forward"))?.record).toMatchObject({ decision: "ABORT", ref_intent_id: "intent" });
    expect(await f.ledger.reconstruct()).toMatchObject({ witnessedSeq: 1, logASeq: 1 });
    expect(await f.coord.readLease()).toBeNull();
    expect(f.promote).not.toHaveBeenCalled();
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  it("retains an uncertain dispatch without sending, cancelling or taking ownership", async () => {
    const f = await interrupted(true);
    await expect(f.takeover()).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(await f.coord.readLease()).toEqual(f.held);
    expect(await f.ledger.getDecision("forward")).toBeNull();
    expect(f.promote).not.toHaveBeenCalled();
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  it.each(["target", "live", "alias"])("requires the original %s before cancelling", async changed => {
    const f = await interrupted(false);
    if (changed === "live") f.provider.productionDeploymentId = "other";
    if (changed === "alias") f.provider.lastAliasRequest = { requestedAt: 1, type: "promote", jobStatus: "failed" };
    await expect(f.takeover(changed === "target" ? "other" : "dpl-A")).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(await f.coord.readLease()).toEqual(f.held);
    expect(await f.ledger.getDecision("forward")).toBeNull();
  });

  it("uses a label for the cancellation holder when the identifiers coincide", async () => {
    const f = await interrupted(false);
    vi.spyOn(f.ledger, "tryAbortGrant").mockRejectedValueOnce(new Error("pause"));
    const params = successor("dpl-A", f.primary);
    await expect(f.coord.recoverOrEmergencyRollback({ ...params, newTokenId: params.newToken })).rejects.toThrow("pause");
    expect((await f.coord.readLease())?.lease).toMatchObject({
      holder_id: params.newHolderId, token_id: "unlabelled", dispatch: { phase: "CANCELLING" },
    });
  });

  it("releases a cancellation superseded by a later epoch", async () => {
    const f = await interrupted(false);
    await f.ledger.writeAtomicDecision({ decision: "ABORT", op_id: "forward", ref_intent_id: "intent", epoch: 1 });
    await f.ledger.recordRestriction({ op_type: "EPOCH_INCREMENT", epoch: 2, op_id: "advance", payload: { new_epoch: 2 } });
    await expect(f.takeover()).resolves.toEqual({ status: "cancelled", opId: "forward" });
    expect(await f.coord.readLease()).toBeNull();
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  it.each(["no_signing_key", "occupied_without_valid_proof"] as const)(
    "holds the cancellation lease for %s", async reason => {
      const f = await interrupted(false);
      vi.spyOn(f.ledger, "tryAbortGrant").mockResolvedValueOnce({ sealed: false, reason, epoch: 1 });
      await expect(f.takeover()).rejects.toBeInstanceOf(SettlementFreezeError);
      expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("CANCELLING");
      expect(f.provider.rollbackCalls).toEqual([]);
    });

  it("cancels an unsent publication against its original baseline", async () => {
    const f = await interrupted(false);
    const replay = vi.spyOn(f.ledger, "reconstruct");
    await expect(f.coord.recoverOrEmergencyRollback({
      ...successor("dpl-A", f.primary), activeEditionMinShellVersions: ["2.0.0"],
    })).resolves.toMatchObject({ status: "cancelled" });
    expect(replay).not.toHaveBeenCalled();
    expect(await f.coord.readLease()).toBeNull();
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  it("resumes a cancellation interrupted after the witnessed ABORT", async () => {
    const f = await interrupted(false);
    const abort = f.ledger.abortGrant.bind(f.ledger);
    vi.spyOn(f.ledger, "abortGrant").mockImplementationOnce(async request => {
      await abort(request);
      throw new Error("lost receipt");
    });
    await expect(f.takeover()).rejects.toThrow("lost receipt");
    expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("CANCELLING");
    await expect(f.takeover()).resolves.toMatchObject({ status: "cancelled" });
    expect((await f.ledger.reconstruct()).logASeq).toBe(1);
    expect(f.promote).not.toHaveBeenCalled();
  });

  it("fences a delayed sender when cancellation wins the conditional write", async () => {
    const f = publication();
    const promote = vi.spyOn(f.provider, "promote");
    const write = f.logA.putIfMatch.bind(f.logA);
    vi.spyOn(f.logA, "putIfMatch").mockImplementationOnce(async (...args) => {
      await expect(f.recover(f.primary)).resolves.toMatchObject({ status: "cancelled" });
      return write(...args);
    });
    await expect(f.forward()).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(promote).not.toHaveBeenCalled();
    expect(await f.coord.readLease()).toBeNull();
  });

  it("requires a new dispatch write for every conflict retry", async () => {
    const f = publication();
    const send = f.provider.promote.bind(f.provider);
    const attempts: string[] = [];
    vi.spyOn(f.provider, "promote").mockImplementation(async (...args) => {
      const held = (await f.coord.readLease())!;
      expect(held.lease.dispatch).toMatchObject({ phase: "DISPATCHING", refusals: attempts.map(() => 409) });
      attempts.push(held.etag);
      return attempts.length === 1 ? { status: 409 } : send(...args);
    });
    await expect(f.forward()).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
    expect(new Set(attempts).size).toBe(2);
  });
});

it("agrees on the pending epoch across full, signed and warm reads", async () => {
  const { fake, logA, witnessB, cipher } = fakeStores();
  const checkpoints = { ledgerId: "fixture", ...generateKeyPairSync("ed25519") };
  const open = () => new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
  const writer = open();
  await writer.recordRestriction({ op_type: "DELETE_ORDER", epoch: 1, op_id: "first", payload: { order_id: "order" } });
  await writer.recordRestriction({ op_type: "WITHDRAW_COPY", epoch: 1, op_id: "second", payload: { copy_id: "copy" } });
  await writer.writeBaselineCheckpoint(1, "base");
  const reader = open();
  async function compare(pending: boolean) {
    const full = await open().audit();
    fake.requests.length = 0;
    const signed = await open().reconstruct();
    const warm = await reader.reconstruct();
    expect(fake.requests.some(r => r.key.endsWith(entryKey(1)))).toBe(false);
    for (const state of [full, signed, warm]) expect(state.pendingEpoch).toBe(pending);
  }
  await compare(false);
  fake.failWrites = true;
  await writer.recordRestriction({ op_type: "EPOCH_INCREMENT", epoch: 2, op_id: "raise", payload: { new_epoch: 2 } });
  fake.failWrites = false;
  await compare(true);
  await writer.reconcilePendingDecisions(2);
  await compare(false);
});

describe("standalone emergency rollback", () => {
  function emergency() {
    const f = publication();
    const verify = vi.fn(async () => true);
    const now = new Date();
    const open = () => new SerializedShellCoordinator("fixture", f.provider, f.logA, f.ledger, () => now, {
      verifyEmergencyAuthorization: verify,
    });
    const params = {
      holderId: "operator", tokenId: "operator-id", token: "tok-new", primary: f.primary,
      rollbackTargetDeploymentId: "dpl-C", rollbackTargetShellVersion: "1.0.0", primaryDbRecovered: true,
      activeEditionMinShellVersions: [] as string[], pollIntervalMs: 0, retryBackoffMs: 0,
      authorization: {
        project_id: "fixture", source_deployment_id: "dpl-A", target_deployment_id: "dpl-C",
        target_shell_version: "1.0.0", expected_epoch: 0, primary_available: true,
        lease_generation: 1, nonce: "once", signature: "fixture-only",
        expires_at: new Date(now.getTime() + 60_000).toISOString(),
      },
    };
    return { ...f, params, verify, open, now, run: () => open().standaloneEmergencyRollback(params) };
  }

  it("consumes one signed generation and orders witnessed epoch, pointers and shell", async () => {
    const f = emergency();
    await expect(f.recover()).rejects.toThrow(/No active/);
    const pointers = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback").mockImplementation(async epoch => {
      const state = await f.ledger.reconstruct();
      expect(state.epoch).toBe(epoch);
      expect(state.witnessedSeq).toBe(state.logASeq);
      expect(f.provider.rollbackCalls).toEqual([]);
      const stored = (await f.logA.get(SHELL_LEASE_KEY))!.body;
      expect(stored).not.toContain(f.params.authorization.signature);
      expect(stored).not.toContain(f.params.token);
    });
    const results = await Promise.allSettled([f.run(), f.run()]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(pointers).toHaveBeenCalledWith(1);
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
    expect(await f.coord.readLease()).toBeNull();
    f.provider.productionDeploymentId = "dpl-A";
    await expect(f.run()).rejects.toBeInstanceOf(PublicationRejectedError);
  });

  it.each(["denied", "unsigned", "project", "source", "target", "version", "expired", "epoch",
    "incompatible", "pending", "primary", "generation"])("rejects %s before acquisition", async reason => {
    const f = emergency();
    const auth = f.params.authorization;
    if (reason === "denied") f.verify.mockResolvedValue(false);
    if (reason === "unsigned") auth.signature = "";
    if (reason === "project") auth.project_id = "other";
    if (reason === "source") auth.source_deployment_id = "other";
    if (reason === "target") auth.target_deployment_id = "other";
    if (reason === "version") auth.target_shell_version = "2.0.0";
    if (reason === "expired") auth.expires_at = f.now.toISOString();
    if (reason === "epoch") auth.expected_epoch = 5;
    if (reason === "incompatible") f.params.activeEditionMinShellVersions = ["1.1.0"];
    if (reason === "pending") {
      await f.provider.promote("fixture", "dpl-B", "tok-new");
      auth.source_deployment_id = "dpl-B";
      f.provider.lastAliasRequest!.jobStatus = "pending";
    }
    if (reason === "primary") f.params.primaryDbRecovered = false;
    if (reason === "generation") auth.lease_generation++;
    await expect(f.run()).rejects.toThrow();
    expect(await f.logA.get(SHELL_LEASE_KEY)).toBeNull();
    expect(f.provider.rollbackCalls).toEqual([]);
    expect((await f.ledger.reconstruct()).epoch).toBe(0);
  });

  it("requires an installed verifier and an adapter when the primary is up", async () => {
    const f = emergency();
    await expect(f.coord.standaloneEmergencyRollback(f.params)).rejects.toBeInstanceOf(PublicationRejectedError);
    await expect(f.open().standaloneEmergencyRollback({ ...f.params, primary: undefined }))
      .rejects.toBeInstanceOf(PublicationRejectedError);
    expect(await f.coord.readLease()).toBeNull();
  });

  it.each(["compatibility", "unconfirmed"])("checks the ledger for %s after publication", async reason => {
    const f = emergency();
    await f.forward(reason === "compatibility" ? "1.2.0" : "1.0.0");
    Object.assign(f.params.authorization, { source_deployment_id: "dpl-B", lease_generation: 2, expected_epoch: 1 });
    if (reason === "unconfirmed") f.primary.isPointerActivatedAndApprovalConsumed = async () => false;
    await expect(f.run()).rejects.toBeInstanceOf(reason === "compatibility" ? IncompatibleShellError : SettlementFreezeError);
    expect(await f.coord.readLease()).toBeNull();
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  it("excludes a withdrawn minimum from standalone rollback", async () => {
    const f = emergency();
    await f.forward("2.0.0");
    await withdrawEdition(f.ledger);
    Object.assign(f.params.authorization, { source_deployment_id: "dpl-B", lease_generation: 2, expected_epoch: 1 });
    await expect(f.run()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 2 });
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
    expect(await f.coord.readLease()).toBeNull();
  });

  it.each(["2.0.0", "v2.0.0"])("checks reinstatement before standalone pointer reversion (minimum %s)", async minimum => {
    const f = emergency();
    if (minimum === "2.0.0") {
      await f.forward(minimum);
      Object.assign(f.params.authorization, { source_deployment_id: "dpl-B", lease_generation: 2 });
    } else {
      // Publication validates the version, so seed the legacy value in the ledger.
      await f.ledger.commitGrant(await proposeEdition(f.ledger, minimum));
      f.primary.isPointerActivatedAndApprovalConsumed = async id => id === "edition-approval";
    }
    f.params.authorization.expected_epoch = 1;
    await withdrawEdition(f.ledger);
    reinstateBeforeEpoch(f.ledger);
    const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
    await expect(f.run()).rejects.toBeInstanceOf(IncompatibleShellError);
    const state = await f.ledger.reconstruct();
    expect(state.epoch).toBe(2);
    expect(state.witnessedSeq).toBe(state.logASeq);
    expect(state.withdrawnEditions.has("ed")).toBe(false);
    expect(revert).not.toHaveBeenCalled();
    expect(f.provider.rollbackCalls).toEqual([]);
    expect(await f.coord.readLease()).toBeNull();
  });

  it.each(["pointer reversion", "final provider read", "conflict retry"])("checks reinstatement during %s before emergency dispatch", async phase => {
    const f = emergency();
    await f.forward("2.0.0");
    await withdrawEdition(f.ledger);
    Object.assign(f.params.authorization, { source_deployment_id: "dpl-B", lease_generation: 2, expected_epoch: 1 });
    const send = vi.spyOn(f.provider, "rollback");
    if (phase === "pointer reversion") {
      f.primary.revertEditionPointersBeforeShellRollback = epoch => reinstateEdition(f.ledger, epoch);
    } else if (phase === "final provider read") {
      f.primary.revertEditionPointersBeforeShellRollback = async epoch => {
        const read = f.provider.getSettlementInfo.bind(f.provider);
        vi.spyOn(f.provider, "getSettlementInfo").mockImplementationOnce(async (...args) => {
          await reinstateEdition(f.ledger, epoch);
          return read(...args);
        });
      };
    } else {
      send.mockImplementationOnce(async () => {
        await reinstateEdition(f.ledger, 2);
        return { status: 409 };
      });
    }
    await expect(f.run()).rejects.toBeInstanceOf(IncompatibleShellError);
    expect(send).toHaveBeenCalledTimes(phase === "conflict retry" ? 1 : 0);
    expect(f.provider.productionDeploymentId).toBe("dpl-B");
    if (phase === "conflict retry") {
      expect((await f.coord.readLease())?.lease.dispatch).toMatchObject({ phase: "REJECTED", refusals: [409] });
      await expect(f.open().recoverOrEmergencyRollback(successor("dpl-C", f.primary)))
        .resolves.toMatchObject({ status: "released_refused" });
    }
    expect(await f.coord.readLease()).toBeNull();
  });

  it("rolls back with a witnessed epoch and no pointer write when authorized offline", async () => {
    const f = emergency();
    f.params.authorization.primary_available = f.params.primaryDbRecovered = false;
    const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
    await expect(f.run()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 1 });
    const state = await f.ledger.reconstruct();
    expect(state.epoch).toBe(1);
    expect(state.witnessedSeq).toBe(state.logASeq);
    expect(revert).not.toHaveBeenCalled();
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
    expect(await f.coord.readLease()).toBeNull();
  });

  it.each(["baseline", "expiry", "lease", "alias"])("stops on %s change after pointer reversion", async reason => {
    const f = emergency();
    f.primary.revertEditionPointersBeforeShellRollback = async () => {
      if (reason === "baseline") f.provider.productionDeploymentId = "other";
      else if (reason === "alias") f.provider.lastAliasRequest = {
        requestedAt: 100, jobStatus: "skipped", type: "promote", fromDeploymentId: "dpl-A", toDeploymentId: "dpl-B",
      };
      else if (reason === "expiry") f.now.setTime(Date.parse(f.params.authorization.expires_at));
      else {
        const held = (await f.coord.readLease())!;
        await writeLease(f.logA, SHELL_LEASE_KEY, { ...held.lease, holder_id: "successor" }, held.etag);
      }
    };
    await expect(f.run()).rejects.toBeInstanceOf(reason === "expiry" ? PublicationRejectedError : SettlementFreezeError);
    if (reason === "lease") expect((await f.coord.readLease())?.lease.holder_id).toBe("successor");
    else expect(await f.coord.readLease()).toBeNull();
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  it.each(["source equals target", "invalid target version", "expires before acquisition"])("rejects %s", async reason => {
    const f = emergency();
    const auth = f.params.authorization;
    const read = vi.spyOn(f.provider, "getSettlementInfo");
    if (reason === "source equals target") f.params.rollbackTargetDeploymentId = auth.target_deployment_id = "dpl-A";
    if (reason === "invalid target version") f.params.rollbackTargetShellVersion = auth.target_shell_version = "1.x";
    if (reason === "expires before acquisition") read.mockImplementationOnce(async () => {
      f.now.setTime(Date.parse(auth.expires_at));
      return { productionDeploymentId: "dpl-A", lastAliasRequest: null };
    });
    await expect(f.run()).rejects.toBeInstanceOf(PublicationRejectedError);
    expect(read).toHaveBeenCalledTimes(reason === "expires before acquisition" ? 1 : 0);
    expect(await f.logA.get(SHELL_LEASE_KEY)).toBeNull();
  });

  it.each(["witness height", "orphaned decision", "pending commit"])("checks %s before any provider read", async reason => {
    const f = emergency();
    const state = await f.ledger.reconstruct();
    if (reason === "witness height") state.logASeq++;
    if (reason === "orphaned decision") state.orphanedDecisions.set("other", {
      decision: "ABORT", op_id: "other", ref_intent_id: "intent", decided_at: f.now.toISOString(),
    });
    if (reason === "pending commit") state.pendingLogACommits.add("other");
    vi.spyOn(f.ledger, "reconstruct").mockResolvedValueOnce(state);
    f.params.authorization.primary_available = f.params.primaryDbRecovered = false;
    const read = vi.spyOn(f.provider, "getSettlementInfo");
    await expect(f.run()).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(read).not.toHaveBeenCalled();
    expect(await f.logA.get(SHELL_LEASE_KEY)).toBeNull();
  });

  for (const source of ["ledger", "caller"]) {
    it.each(["v2.0.0", ">=2.0.0", "unknown", "1.x", "2.0.0"])(
      `rejects ${source} minimum %s before contacting the provider`, async minimum => {
        const f = emergency();
        if (source === "ledger") {
          await f.forward();
          Object.assign(f.params.authorization, { source_deployment_id: "dpl-B", lease_generation: 2, expected_epoch: 1 });
          const state = await f.ledger.reconstruct();
          state.editions.get("ed")!.min_shell_version = minimum;
          vi.spyOn(f.ledger, "reconstruct").mockResolvedValueOnce(state);
        } else f.params.activeEditionMinShellVersions = [minimum];
        const read = vi.spyOn(f.provider, "getSettlementInfo");
        await expect(f.run()).rejects.toBeInstanceOf(IncompatibleShellError);
        expect(read).not.toHaveBeenCalled();
        expect(await f.coord.readLease()).toBeNull();
      });
  }

  it.each(["delete", "two entries", "witnessed epoch", "other epoch"])(
    "skips emergency reconciliation for %s", async reason => {
      const f = emergency();
      await f.forward();
      f.fake.failWrites = reason !== "witnessed epoch" && reason !== "delete";
      await f.ledger.recordRestriction({ op_type: "EPOCH_INCREMENT", epoch: 2, op_id: "raise", payload: { new_epoch: 2 } });
      if (reason === "delete" || reason === "two entries") {
        f.fake.failWrites = true;
        await f.ledger.recordRestriction({ op_type: "DELETE_ORDER", epoch: 2, op_id: "delete", payload: { order_id: "order" } });
      }
      f.fake.failWrites = false;
      const state = await f.ledger.reconstruct();
      expect(state.logASeq - state.witnessedSeq).toBe(reason === "two entries" ? 2 : reason === "witnessed epoch" ? 0 : 1);
      expect(state.pendingEpoch).toBe(reason === "other epoch");
      Object.assign(f.params.authorization, {
        source_deployment_id: "dpl-B", lease_generation: 2, expected_epoch: reason === "other epoch" ? 1 : 2,
      });
      // With a complete ledger, stop at the provider baseline before acquisition.
      if (reason === "witnessed epoch") f.provider.productionDeploymentId = "other";
      const reconcile = vi.spyOn(f.ledger, "reconcilePendingDecisions");
      f.fake.requests.length = 0;
      await expect(f.run()).rejects.toBeInstanceOf(SettlementFreezeError);
      expect(reconcile).not.toHaveBeenCalled();
      expect(f.fake.requests.every(r => r.method === "GET")).toBe(true);
      expect(await f.coord.readLease()).toBeNull();
      expect(f.provider.rollbackCalls).toEqual([]);
    });

  it("requires a witnessed baseline for the first lease generation", async () => {
    const f = emergency();
    f.fake.failWrites = true;
    await f.ledger.recordRestriction({ op_type: "EPOCH_INCREMENT", epoch: 1, op_id: "raise", payload: { new_epoch: 1 } });
    f.fake.failWrites = false;
    f.params.authorization.expected_epoch = 1;
    expect((await f.ledger.reconstruct()).pendingEpoch).toBe(true);
    const reconcile = vi.spyOn(f.ledger, "reconcilePendingDecisions");
    await expect(f.run()).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(reconcile).not.toHaveBeenCalled();
    expect(await f.logA.get(SHELL_LEASE_KEY)).toBeNull();
  });

  it("leaves two pending entries ending in an epoch for operator reconciliation", async () => {
    const f = emergency();
    await f.forward();
    f.fake.failWrites = true;
    await f.ledger.recordRestriction({ op_type: "DELETE_ORDER", epoch: 1, op_id: "delete", payload: { order_id: "order" } });
    await f.ledger.recordRestriction({ op_type: "EPOCH_INCREMENT", epoch: 2, op_id: "raise", payload: { new_epoch: 2 } });
    f.fake.failWrites = false;
    const state = await f.ledger.reconstruct();
    expect(state.logASeq - state.witnessedSeq).toBe(2);
    expect(state.pendingEpoch).toBe(false);
    Object.assign(f.params.authorization, { source_deployment_id: "dpl-B", lease_generation: 2, expected_epoch: 2 });
    f.fake.requests.length = 0;
    await expect(f.run()).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(f.fake.requests.every(r => r.method === "GET")).toBe(true);
  });

  async function pendingRetry() {
    const f = emergency();
    f.fake.failWrites = true;
    await expect(f.run()).rejects.toThrow(/NOT confirmed/);
    f.fake.failWrites = false;
    Object.assign(f.params.authorization, { lease_generation: 2, expected_epoch: 1 });
    return f;
  }

  it("checks authorization expiry immediately before witness repair", async () => {
    const f = await pendingRetry();
    const read = f.provider.getSettlementInfo.bind(f.provider);
    f.provider.getSettlementInfo = async (...args) => {
      const info = await read(...args);
      f.now.setTime(Date.parse(f.params.authorization.expires_at));
      return info;
    };
    const reconcile = vi.spyOn(f.ledger, "reconcilePendingDecisions");
    await expect(f.run()).rejects.toBeInstanceOf(PublicationRejectedError);
    expect(reconcile).not.toHaveBeenCalled();
    expect((await f.ledger.reconstruct()).witnessedSeq).toBe(0);
  });

  it.each(["height", "production"])("checks %s again after witness repair", async change => {
    const f = await pendingRetry();
    const before = await f.logA.get(SHELL_LEASE_KEY);
    const reconcile = f.ledger.reconcilePendingDecisions.bind(f.ledger);
    f.ledger.reconcilePendingDecisions = async epoch => {
      const result = await reconcile(epoch);
      if (change === "height") {
        await f.ledger.recordRestriction({ op_type: "DELETE_ORDER", epoch, op_id: "delete", payload: { order_id: "order" } });
      } else f.provider.productionDeploymentId = "other";
      return result;
    };
    await expect(f.run()).rejects.toBeInstanceOf(SettlementFreezeError);
    expect((await f.ledger.reconstruct()).witnessedSeq).toBe(change === "height" ? 2 : 1);
    expect(await f.logA.get(SHELL_LEASE_KEY)).toEqual(before);
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  it("confirms the same emergency baseline after witness reconciliation", async () => {
    const f = await pendingRetry();
    const reconcile = vi.spyOn(f.ledger, "reconcilePendingDecisions");
    f.verify.mockResolvedValueOnce(false);
    await expect(f.run()).rejects.toBeInstanceOf(PublicationRejectedError);
    expect(reconcile).not.toHaveBeenCalled();
    reconcile.mockResolvedValueOnce({ drivenCommits: [], drivenAborts: [] });
    await expect(f.run()).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(reconcile).toHaveBeenCalledWith(1);
    expect(await f.coord.readLease()).toBeNull();
    expect(f.provider.rollbackCalls).toEqual([]);
  });

  type Fixture = ReturnType<typeof emergency>;

  async function retry(f: Fixture, loseReceipt: boolean) {
    const state = await f.ledger.reconstruct();
    Object.assign(f.params.authorization, {
      lease_generation: 2, expected_epoch: state.epoch, expires_at: new Date(f.now.getTime() + 60_000).toISOString(),
    });
    if (loseReceipt) {
      const send = f.provider.rollback.bind(f.provider);
      vi.spyOn(f.provider, "rollback").mockImplementationOnce(async (...args) => {
        await send(...args);
        throw new Error("lost receipt");
      });
      await expect(f.run()).rejects.toThrow("lost receipt");
      expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe("DISPATCHING");
      await expect(f.open().recoverOrEmergencyRollback(successor("dpl-C", f.primary)))
        .resolves.toMatchObject({ status: "rolled_back", newEpoch: state.epoch + 1 });
    } else {
      await expect(f.run()).resolves.toMatchObject({ status: "rolled_back", newEpoch: state.epoch + 1 });
    }
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
    expect(await f.coord.readLease()).toBeNull();
  }

  for (const loseReceipt of [false, true]) {
    const finish = loseReceipt ? "takeover" : "standalone";
    it.each(["provider read", "expiry", "epoch failure", "unwitnessed epoch", "pointer failure"])(
      `releases on %s and finishes once via ${finish}`, async fault => {
        const f = emergency();
        const pointers = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
        const record = f.ledger.recordRestriction.bind(f.ledger);
        if (fault === "provider read") vi.spyOn(f.provider, "getSettlementInfo")
          .mockResolvedValueOnce({ productionDeploymentId: "dpl-A", lastAliasRequest: null })
          .mockRejectedValueOnce(new Error("provider read"));
        if (fault === "expiry") vi.spyOn(f.ledger, "recordRestriction").mockImplementationOnce(async req => {
          const result = await record(req);
          f.now.setTime(Date.parse(f.params.authorization.expires_at));
          return result;
        });
        if (fault === "epoch failure") vi.spyOn(f.ledger, "recordRestriction").mockRejectedValueOnce(new Error(fault));
        if (fault === "unwitnessed epoch") f.fake.failWrites = true;
        if (fault === "pointer failure") pointers.mockRejectedValueOnce(new Error(fault));
        await expect(f.run()).rejects.toThrow(fault === "unwitnessed epoch" ? /NOT confirmed/ : fault === "expiry" ? /expired/ : fault);
        expect(await f.coord.readLease()).toBeNull();
        expect(f.provider.rollbackCalls).toEqual([]);
        if (fault !== "pointer failure") expect(pointers).not.toHaveBeenCalled();
        if (fault === "provider read") expect((await f.ledger.reconstruct()).epoch).toBe(0);
        if (fault === "unwitnessed epoch") {
          f.fake.failWrites = false;
          expect(await f.ledger.reconstruct()).toMatchObject({ epoch: 1, logASeq: 1, witnessedSeq: 0 });
        }
        await retry(f, loseReceipt);
      });

    it.each(["PREPARED", "EPOCH_PENDING", "EPOCH_WITNESSED"])(`ends a crash at %s and finishes once via ${finish}`, async phase => {
      const f = emergency();
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const stop = async () => { paused.resolve(); await resume.promise; };
      if (phase === "PREPARED") {
        const baseline = { productionDeploymentId: "dpl-A", lastAliasRequest: null };
        vi.spyOn(f.provider, "getSettlementInfo").mockResolvedValueOnce(baseline)
          .mockImplementationOnce(async () => { await stop(); return baseline; });
      } else if (phase === "EPOCH_PENDING") {
        const record = f.ledger.recordRestriction.bind(f.ledger);
        vi.spyOn(f.ledger, "recordRestriction").mockImplementationOnce(async req => {
          const result = await record(req);
          await stop();
          return result;
        });
      } else vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback").mockImplementationOnce(stop);
      const delayed = f.run();
      await paused.promise;
      expect((await f.coord.readLease())?.lease.dispatch?.phase).toBe(phase);
      await expect(f.open().recoverOrEmergencyRollback(successor("dpl-C", f.primary)))
        .resolves.toMatchObject({ status: "released_unsent" });
      await retry(f, loseReceipt);
      resume.resolve();
      await expect(delayed).rejects.toThrow();
      expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
    });
  }

  it("never repeats an uncertain POST without a positive read", async () => {
    const f = emergency();
    const send = vi.spyOn(f.provider, "rollback").mockRejectedValueOnce(new Error("uncertain"));
    await expect(f.run()).rejects.toThrow("uncertain");
    const held = await f.coord.readLease();
    expect(held?.lease.dispatch?.phase).toBe("DISPATCHING");
    await expect(f.open().recoverOrEmergencyRollback(successor("dpl-C", f.primary))).rejects.toThrow(/did not settle/);
    await expect(f.run()).rejects.toThrow(/lease held/);
    expect(await f.coord.readLease()).toEqual(held);
    expect(send).toHaveBeenCalledOnce();
  });

  it("persists each dispatch attempt and settlement before release", async () => {
    const f = emergency();
    f.provider.rollback409Count = 1;
    const writes = vi.spyOn(f.logA, "putIfMatch");
    await f.run();
    const phases = writes.mock.calls.filter(([key]) => key === SHELL_LEASE_KEY)
      .map(([, body]) => JSON.parse(body).dispatch?.phase ?? JSON.parse(body).state);
    expect(phases).toEqual(["EPOCH_PENDING", "EPOCH_WITNESSED", "DISPATCHING", "REJECTED",
      "DISPATCHING", "ACCEPTED", "SETTLED", "released"]);
  });

  it("ends an exhausted conflict retry without guessing settlement or reusing authorization", async () => {
    const f = emergency();
    f.provider.rollback409Count = 5;
    await expect(f.run()).rejects.toThrow(/409/);
    expect((await f.coord.readLease())?.lease.dispatch?.refusals).toEqual([409, 409, 409, 409, 409]);
    await expect(f.open().recoverOrEmergencyRollback(successor("dpl-C", f.primary)))
      .resolves.toMatchObject({ status: "released_refused" });
    await expect(f.run()).rejects.toBeInstanceOf(PublicationRejectedError);
    expect(f.provider.rollbackCalls).toHaveLength(5);
  });

  it.each([
    ["failed", "dpl-A", "dpl-C", true],
    ["skipped", "dpl-A", "dpl-C", true],
    ["failed", "dpl-C", "dpl-C", false],
    ["skipped", "other", "dpl-C", false],
    ["failed", null, "dpl-C", false],
    ["failed", "dpl-A", "other", false],
  ] as const)("recovers %s with live %s and requested target %s without a second POST", async (outcome, live, target, release) => {
    const f = emergency();
    f.provider.rollbackOutcome = outcome;
    await expect(f.run()).rejects.toThrow(/rollback did not succeed/);
    const held = await f.coord.readLease();
    f.provider.productionDeploymentId = live;
    const recovery = f.open().recoverOrEmergencyRollback(successor(target, f.primary));
    if (release) {
      await expect(recovery).resolves.toMatchObject({ status: "released_refused" });
      expect(await f.coord.readLease()).toBeNull();
      await expect(f.run()).rejects.toBeInstanceOf(PublicationRejectedError);
    } else {
      await expect(recovery).rejects.toBeInstanceOf(SettlementFreezeError);
      expect(await f.coord.readLease()).toEqual(held);
    }
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
  });

  it("preserves deferred pointers after a lost offline receipt until an adapter is available", async () => {
    const f = emergency();
    f.params.authorization.primary_available = f.params.primaryDbRecovered = false;
    const send = f.provider.rollback.bind(f.provider);
    vi.spyOn(f.provider, "rollback").mockImplementationOnce(async (...args) => {
      await send(...args);
      throw new Error("lost receipt");
    });
    await expect(f.run()).rejects.toThrow("lost receipt");
    await expect(f.open().recoverOrEmergencyRollback({ ...successor("dpl-C"), primaryDbRecovered: true }))
      .resolves.toMatchObject({ status: "rolled_back", pointersPending: true });
    expect(JSON.parse((await f.logA.get(SHELL_LEASE_KEY))!.body).pointers_pending_epoch).toBe(1);
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
  });

  function publish(f: Fixture, revision: number, epoch = 1) {
    const req = f.request();
    req.opId = req.intentId = `forward-${revision}`;
    req.publicationRev = req.approval.release_rev = revision;
    req.approval.deployment_id = `deploy-${revision}`;
    req.approval.approval_id = `approval-${revision}`;
    req.approval.release_epoch = epoch;
    return f.coord.executeForwardPublication(req);
  }

  async function publishedTwice() {
    const f = emergency();
    vi.spyOn(f.primary, "isPointerActivatedAndApprovalConsumed").mockResolvedValue(true);
    await publish(f, 1);
    await publish(f, 2);
    Object.assign(f.params.authorization, { source_deployment_id: "deploy-2", lease_generation: 3, expected_epoch: 1 });
    expect((await f.ledger.reconstruct()).consumedApprovals.size).toBe(2);
    return f;
  }

  async function publishedWithPointer() {
    const f = emergency();
    const primary = new FakePrimaryDb();
    const revert = primary.revertEditionPointersBeforeShellRollback.bind(primary);
    primary.revertEditionPointersBeforeShellRollback = async epoch => {
      await revert(epoch);
      for (const [id, pointer] of primary.pointers) {
        if (pointer.releaseEpoch < epoch) primary.pointers.delete(id);
      }
    };
    f.params.primary = primary;
    await f.coord.executeForwardPublication({ ...f.request(), primary });
    Object.assign(f.params.authorization, { source_deployment_id: "dpl-B", lease_generation: 2, expected_epoch: 1 });
    expect(await primary.isPointerActivatedAndApprovalConsumed("approval")).toBe(true);
    return { ...f, primary };
  }

  it.each(["expiry", "read failure", "five conflicts"])("allows one accepted rollback after reversion and %s", async reason => {
    const f = await publishedWithPointer();
    const auth = f.params.authorization;
    const revert = f.primary.revertEditionPointersBeforeShellRollback;
    vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback").mockImplementationOnce(async epoch => {
      await revert(epoch);
      if (reason === "expiry") f.now.setTime(Date.parse(auth.expires_at));
      if (reason === "read failure") vi.spyOn(f.provider, "getSettlementInfo").mockRejectedValueOnce(new Error("read failure"));
      if (reason === "five conflicts") f.provider.rollback409Count = 5;
    });
    await expect(f.run()).rejects.toThrow(reason === "expiry" ? /expired/ : reason === "read failure" ? /read failure/ : /409/);
    if (reason === "five conflicts") {
      await expect(f.open().recoverOrEmergencyRollback(successor("dpl-C", f.primary)))
        .resolves.toMatchObject({ status: "released_refused" });
    }
    expect(f.provider.rollbackCalls).toHaveLength(reason === "five conflicts" ? 5 : 0);
    expect(f.primary.consumedApprovals.has("approval")).toBe(true);
    expect(await f.primary.isPointerActivatedAndApprovalConsumed("approval")).toBe(false);
    expect((await f.ledger.reconstruct()).editions.get("ed")?.release_epoch).toBe(1);
    Object.assign(auth, { lease_generation: 3, expected_epoch: 2, expires_at: new Date(f.now.getTime() + 60_000).toISOString() });
    const send = vi.spyOn(f.provider, "rollback");
    await expect(f.run()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 3 });
    expect(send).toHaveBeenCalledOnce();
    expect(await f.coord.readLease()).toBeNull();
  });

  it("accepts one new online rollback after reconciling offline pointers", async () => {
    const f = await publishedWithPointer();
    const auth = f.params.authorization;
    f.primary.alive = auth.primary_available = f.params.primaryDbRecovered = false;
    await expect(f.run()).resolves.toMatchObject({ status: "rolled_back", pointersPending: true });
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
    auth.target_deployment_id = f.params.rollbackTargetDeploymentId = "dpl-A";
    Object.assign(auth, { source_deployment_id: "dpl-C", lease_generation: 3, expected_epoch: 2 });
    await expect(f.run()).rejects.toThrow(/reconciliation required/);
    f.primary.alive = auth.primary_available = f.params.primaryDbRecovered = true;
    const send = vi.spyOn(f.provider, "rollback");
    await expect(f.run()).resolves.toMatchObject({ status: "rolled_back", newEpoch: 3 });
    expect(f.primary.revertCalls).toEqual([2, 3]);
    expect(await f.primary.isPointerActivatedAndApprovalConsumed("approval")).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    expect(f.provider.rollbackCalls).toEqual(["dpl-C", "dpl-A"]);
    expect(await f.coord.readLease()).toBeNull();
  });

  it.each(["malformed", "denied"])("keeps deferred pointers untouched for %s authorization", async reason => {
    const f = emergency();
    f.params.authorization.primary_available = f.params.primaryDbRecovered = false;
    await f.run();
    const marker = await f.logA.get(SHELL_LEASE_KEY);
    const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
    f.params.authorization.primary_available = f.params.primaryDbRecovered = true;
    if (reason === "malformed") f.params.authorization.signature = "";
    else f.verify.mockResolvedValue(false);
    await expect(f.run()).rejects.toBeInstanceOf(PublicationRejectedError);
    expect(revert).not.toHaveBeenCalled();
    expect(await f.logA.get(SHELL_LEASE_KEY)).toEqual(marker);
    expect(f.provider.rollbackCalls).toEqual(["dpl-C"]);
  });

  it.each([true, false])("checks only the current edition online (approval present %s)", async present => {
    const f = await publishedTwice();
    const state = await f.ledger.reconstruct();
    if (!present) delete state.editions.get("ed")!.approval_id;
    vi.spyOn(f.ledger, "reconstruct").mockResolvedValueOnce(state);
    const check = vi.mocked(f.primary.isPointerActivatedAndApprovalConsumed).mockClear();
    const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
    await expect(f.run()).resolves.toMatchObject({ status: "rolled_back" });
    expect(check.mock.calls).toEqual(present ? [["approval-2"]] : []);
    expect(revert).toHaveBeenCalledWith(2);
  });

  it("allows offline rollback after two publications and reverts once before the next publication", async () => {
    const f = await publishedTwice();
    const check = vi.mocked(f.primary.isPointerActivatedAndApprovalConsumed).mockClear();
    const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback");
    const validate = vi.spyOn(f.primary, "validatePreconditions");
    f.params.authorization.primary_available = f.params.primaryDbRecovered = false;
    await expect(f.run()).resolves.toMatchObject({ status: "rolled_back", pointersPending: true, newEpoch: 2 });
    expect(check).not.toHaveBeenCalled();
    expect(revert).not.toHaveBeenCalled();
    expect(await f.coord.readLease()).toBeNull();
    const marker = await f.logA.get(SHELL_LEASE_KEY);
    expect(JSON.parse(marker!.body)).toMatchObject({ state: "released", generation: 3, pointers_pending_epoch: 2 });
    await expect(f.coord.executeForwardPublication({ ...f.request(), primary: undefined! })).rejects.toThrow(/reconciliation/);
    expect(await f.logA.get(SHELL_LEASE_KEY)).toEqual(marker);
    await publish(f, 3, 2);
    expect(revert).toHaveBeenCalledWith(2);
    expect(revert).toHaveBeenCalledBefore(validate);
    await publish(f, 4, 2);
    expect(revert).toHaveBeenCalledOnce();
  });

  it.each(["takeover", "online rollback"])("retries failed reconciliation before %s", async path => {
    const f = emergency();
    f.params.authorization.primary_available = f.params.primaryDbRecovered = false;
    await f.run();
    f.params.authorization.primary_available = f.params.primaryDbRecovered = true;
    const revert = vi.spyOn(f.primary, "revertEditionPointersBeforeShellRollback").mockRejectedValueOnce(new Error("offline"));
    const next = () => path === "takeover" ? f.recover(f.primary) : f.run();
    const marker = await f.logA.get(SHELL_LEASE_KEY);
    await expect(next()).rejects.toThrow("offline");
    expect(await f.logA.get(SHELL_LEASE_KEY)).toEqual(marker);
    await expect(next()).rejects.toThrow(path === "takeover" ? /No active/ : /mismatched/);
    expect(revert.mock.calls).toEqual([[1], [1]]);
    expect(JSON.parse((await f.logA.get(SHELL_LEASE_KEY))!.body)).toMatchObject({ state: "released", generation: 1 });
    expect(JSON.parse((await f.logA.get(SHELL_LEASE_KEY))!.body)).not.toHaveProperty("pointers_pending_epoch");
  });
});

describe("rollback with the primary hook installed", () => {
  async function hooked(kind: "takeover" | "standalone") {
    const f = kind === "takeover" ? await heldMutation("PROMOTE") : publication();
    const primary = new FakePrimaryDb();
    primary.alive = false;
    const mark = vi.spyOn(primary, "markPendingDurable");
    const finalize = vi.spyOn(primary, "finalizeRestriction");
    const ledger = new TwoPhaseLedger(f.logA, f.witnessB, { cipher: new PlaintextTestCipher(), primaryHook: primary });
    const coord = new SerializedShellCoordinator("fixture", f.provider, f.logA, ledger, () => new Date(), {
      verifyEmergencyAuthorization: async () => true,
    });
    const run = (online = false) => kind === "takeover"
      ? coord.recoverOrEmergencyRollback({ ...successor("dpl-A", primary), primaryDbRecovered: online })
      : coord.standaloneEmergencyRollback({
        holderId: "operator", tokenId: "operator-id", token: "tok-new", primary,
        rollbackTargetDeploymentId: "dpl-C", rollbackTargetShellVersion: "1.0.0", primaryDbRecovered: online,
        activeEditionMinShellVersions: [], pollIntervalMs: 0,
        authorization: {
          project_id: "fixture", source_deployment_id: "dpl-A", target_deployment_id: "dpl-C",
          target_shell_version: "1.0.0", expected_epoch: 0, primary_available: online,
          lease_generation: 1, nonce: "once", signature: "fixture-only",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        },
      });
    return { ...f, ledger, coord, primary, mark, finalize, run };
  }

  describe.each(["takeover", "standalone"] as const)("%s", kind => {
    it("confirms Log A and Witness B before dispatch and reconciles the pointers on return", async () => {
      const f = await hooked(kind);
      const epoch = kind === "takeover" ? 2 : 1;
      const send = f.provider.rollback.bind(f.provider);
      vi.spyOn(f.provider, "rollback").mockImplementationOnce(async (...args) => {
        const state = await f.ledger.reconstruct();
        expect(state.epoch).toBe(epoch);
        expect(state.witnessedSeq).toBe(state.logASeq);
        return send(...args);
      });
      await expect(f.run()).resolves.toMatchObject({ status: "rolled_back", newEpoch: epoch, pointersPending: true });
      expect(f.mark).not.toHaveBeenCalled();
      expect(f.finalize).not.toHaveBeenCalled();
      expect(f.provider.rollbackCalls).toHaveLength(1);
      expect(await f.coord.readLease()).toBeNull();
      f.primary.alive = true;
      await expect(f.coord.recoverOrEmergencyRollback(successor("dpl-A", f.primary))).rejects.toThrow(/No active/);
      expect(f.primary.revertCalls).toEqual([epoch]);
    });

    it("fails closed online if the configured primary is unavailable", async () => {
      const f = await hooked(kind);
      await expect(f.run(true)).rejects.toThrow(/mark restriction pending/);
      expect(f.mark).toHaveBeenCalledOnce();
      expect(f.provider.rollbackCalls).toEqual([]);
    });

    it.each(["log", "witness"])("does not dispatch without %s confirmation", async failure => {
      const f = await hooked(kind);
      const write = f.logA.putIfAbsent.bind(f.logA);
      vi.spyOn(f.logA, "putIfAbsent").mockImplementation(async (key, body) => {
        if (key.startsWith("log/seq-") && JSON.parse(body).op_type === "EPOCH_INCREMENT") {
          if (failure === "log") throw new Error("Log A unavailable");
          f.fake.failWrites = true;
        }
        return write(key, body);
      });
      await expect(f.run()).rejects.toThrow(failure === "log" ? /Log A unavailable/ : /NOT confirmed/);
      expect(f.provider.rollbackCalls).toEqual([]);
      expect(f.mark).not.toHaveBeenCalled();
      expect(f.finalize).not.toHaveBeenCalled();
      if (kind === "takeover") expect((await f.coord.readLease())?.lease.intent.action).toBe("PROMOTE");
      else expect(await f.coord.readLease()).toBeNull();
    });
  });
});
