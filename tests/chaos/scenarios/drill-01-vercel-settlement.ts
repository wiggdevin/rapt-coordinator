/** Simulated settlement. Alias jobs use the scripted provider. HTTP cases stub fetch. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExternalShellLeaseSchema, type ShellMutationIntent, type VercelAliasRequest } from "../../../src/contract/jan-v1-contract.js";
import { HttpVercelApiClient, PublicationRejectedError, RevokedTokenError, SHELL_LEASE_KEY,
  SerializedShellCoordinator, SettlementFreezeError, VERCEL_STALE_JOB_MS } from "../../../src/coordinator/vercel.js";
import { PreconditionFailedError } from "../../../src/ledger/wal.js";
import { InjectedFault, PROJECT_ID, SimulatedCrash, TOKENS, auditLedger, auditViolations, drillEvidence,
  makeApproval, makeWorld, peekHeldLease, type ChaosWorld, type StoreFactory, type VercelCall } from "../support/index.js";

const release = "holder-release", successor = "holder-takeover", op = "op-publish-1";
const previous = "dpl-A", target = "dpl-B", failures = ["failed", "skipped"] as const;
const rolledBack = { status: "rolled_back", newEpoch: 2, productionDeploymentId: previous };
const aborted = { proposals: 0, commits: 0, aborts: 1 }, recovered = { ...aborted, restrictions: 1 };
const calls = (w: ChaosWorld, method: VercelCall["method"]) => w.vercel.calls.filter(c => c.method === method);
const results = (w: ChaosWorld, method: VercelCall["method"]) => calls(w, method).map(c => c.result);
const accepted = (w: ChaosWorld) => w.vercel.mutationCalls().filter(c => /^2\d\d$/.test(c.result) || c.result === "timeout-applied");
const describeCall = (c: VercelCall) => `${c.method}:${c.result}`;
const rawLease = (w: ChaosWorld) => peekHeldLease(w.logA);
async function held(w: ChaosWorld, generation = 1) {
  const lease = ExternalShellLeaseSchema.parse(JSON.parse((await rawLease(w))!.body));
  expect(lease).toMatchObject({ lease_generation: generation, holder_id: generation === 1 ? release : successor });
  return lease;
}
async function clean(w: ChaosWorld, counts = {}) {
  const audit = await auditLedger(w.logA, await w.witness.peekHead());
  expect(auditViolations(audit)).toEqual([]);
  expect(audit).toMatchObject({ unwitnessedDecisions: [], ...counts });
}
async function released(w: ChaosWorld, counts = {}) {
  expect(await rawLease(w)).toBeNull();
  await clean(w, counts);
}
async function noGrant(w: ChaosWorld) {
  await clean(w, { proposals: 0, commits: 0, entries: 0, decisions: 0 });
  expect(w.primary.pointers.size).toBe(0);
  expect(w.primary.consumedApprovals.size).toBe(0);
}
async function frozen(w: ChaosWorld) {
  await held(w);
  await noGrant(w);
}
const baseline: VercelAliasRequest = { fromDeploymentId: "dpl-0", toDeploymentId: previous,
  jobStatus: "succeeded", requestedAt: 1000, type: "promote" };
const ours: VercelAliasRequest = { ...baseline, fromDeploymentId: previous, toDeploymentId: target, requestedAt: 2000 };
const intentFor = (w: ChaosWorld): ShellMutationIntent => ({
  intent_id: "intent-correlation", op_id: "op-correlation", publication_rev: 1, expected_epoch: 1, action: "PROMOTE",
  prev_deployment_id: previous, target_deployment_id: target, prev_last_alias_request: { ...baseline },
  started_at: w.clock.now().toISOString(),
});
const poll = (w: ChaosWorld, intent = intentFor(w), maxPolls = 3) => w.coordinator.waitForPositiveSettlement({
  intent, token: intent.action === "PROMOTE" ? TOKENS.release : TOKENS.takeover, maxPolls, pollIntervalMs: 0,
});

export function defineDrill01(stores: StoreFactory): void {
  const statuses = new Set<string>();
  const counts = { scenarios: 0, live_verified: 0, takeovers_rolled_back: 0, settlement_freezes: 0,
    publication_rejected: 0, revoked_token_denials: 0, lease_rejections_412: 0 };
  drillEvidence("drill-01-vercel-settlement", () => ({ ...counts, provider_statuses_exercised: [...statuses].sort() }), [
    "provider settlement, public alias propagation, conflicts, timeouts and token rotation on isolated staging",
    "lease and WAL runs over real R2/B2 under a per-case prefix",
  ]);
  const world = () => makeWorld({ stores });
  afterEach(() => {
    counts.scenarios++;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  async function track<T extends { status: string }>(w: ChaosWorld, work: Promise<T>) {
    try {
      const result = await work;
      if (result.status === "LIVE_VERIFIED") counts.live_verified++;
      if (result.status === "rolled_back") counts.takeovers_rolled_back++;
      return result;
    } catch (error) {
      if (error instanceof PublicationRejectedError) counts.publication_rejected++;
      if (error instanceof SettlementFreezeError) counts.settlement_freezes++;
      if (error instanceof RevokedTokenError) counts.revoked_token_denials++;
      if (error instanceof PreconditionFailedError) { counts.lease_rejections_412++; statuses.add("412"); }
      if (error instanceof SettlementFreezeError && error.message.includes("3-min")) statuses.add("stale-job");
      throw error;
    } finally {
      for (const c of w.vercel.calls) statuses.add(["failed", "skipped"].includes(c.result) ? `job-${c.result}` : c.result);
    }
  }
  function publish(w: ChaosWorld, { approval = makeApproval(), opId = op, holderId = release,
    token = TOKENS.release as string, timed = false, coordinator = w.coordinator } = {}) {
    return track(w, coordinator.executeForwardPublication({
      holderId, tokenId: "token-id-release", token, opId, intentId: `intent-${opId}`, approval,
      minShellVersion: "1.0.0", publicationRev: 1, primary: w.primary,
      pollIntervalMs: timed ? 250 : 0, retryBackoffMs: timed ? 1000 : 0,
    }));
  }
  function takeover(w: ChaosWorld, token: string = TOKENS.takeover, holder = successor, timed = false) {
    return track(w, w.newCoordinator().recoverOrEmergencyRollback({
      newHolderId: holder, newTokenId: "token-id-takeover", newToken: token,
      rollbackTargetDeploymentId: previous, rollbackTargetShellVersion: "1.0.0", primaryDbRecovered: true,
      primary: w.primary, activeEditionMinShellVersions: ["1.0.0"],
      pollIntervalMs: timed ? 250 : 0, retryBackoffMs: timed ? 1000 : 0,
    }));
  }
  function rotate(w: ChaosWorld) {
    const token = "fixture-takeover-token-rotated";
    w.vercel.addToken(token, "takeover-rotated");
    return token;
  }
  const retry = (w: ChaosWorld) => takeover(w, rotate(w), "holder-takeover-retry");
  async function stranded(w = world()) {
    let checks = 0;
    w.primary.onValidate = () => {
      if (++checks === 2) throw new SimulatedCrash("after settlement, before PROPOSE");
      return undefined;
    };
    await expect(publish(w, { opId: "op-stranded" })).rejects.toBeInstanceOf(SimulatedCrash);
    w.primary.onValidate = null;
    expect(w.vercel.productionDeploymentId).toBe(target);
    await held(w);
    return w;
  }
  async function failure(work: Promise<unknown>, type: new (...args: never[]) => Error = Error) {
    try { await work; } catch (err) {
      expect(err).toBeInstanceOf(type);
      if (err instanceof Error) return err;
      throw err;
    }
    throw new Error("Expected a rejection");
  }
  async function denied(work: Promise<unknown>, status: number) {
    const err = await failure(work, RevokedTokenError);
    expect(err).toMatchObject({ statusCode: status });
    if (status === 403) statuses.add("403-invalidToken");
    expect(err.message).not.toContain(TOKENS.release);
  }

  describe("Drill 1: asynchronous promotion", () => {
    it.each([201, 202])("promote %i commits and activates once and releases the lease", async status => {
      const w = world(), approval = makeApproval();
      w.vercel.promoteStatuses = [status];
      await expect(publish(w, { approval })).resolves.toMatchObject({
        status: "LIVE_VERIFIED", productionDeploymentId: target, ledgerSeq: 2,
      });
      expect(w.vercel.productionDeploymentId).toBe(target);
      expect(results(w, "promote")).toEqual([String(status)]);
      expect(results(w, "rollback")).toEqual([]);
      await released(w, { proposals: 1, commits: 1, aborts: 0 });
      expect(w.primary.pointers.get(approval.edition_id)?.approvalId).toBe(approval.approval_id);
      expect(w.primary.consumedApprovals.has(approval.approval_id)).toBe(true);
      expect(w.primary.trace.filter(t => t === "activate")).toHaveLength(1);
    });
    it.each([200, 500, 404])("rejects HTTP %i without retry or grant and retains the lease", async status => {
      const w = world();
      w.vercel.promoteStatuses = [status, 202];
      const err = await failure(publish(w));
      expect(err).not.toBeInstanceOf(SettlementFreezeError);
      expect(err).not.toBeInstanceOf(PublicationRejectedError);
      expect(err.message).toContain(`PROMOTE rejected (${status})`);
      expect(results(w, "promote")).toEqual([String(status)]);
      if (status !== 200) {
        expect(accepted(w)).toEqual([]);
        expect(w.vercel.productionDeploymentId).toBe(previous);
      }
      await frozen(w);
    });
    it("writes no proposal or decision before reading positive alias settlement", async () => {
      const w = world(), v = w.vercel;
      v.settleAfterPolls = 4;
      let settled = false;
      w.logA.inject({ op: "putIfAbsent", times: Infinity, match: key => {
        if (key.startsWith("log/seq-") || key.startsWith("decisions/")) expect(settled).toBe(true);
        return false;
      } });
      const read = v.getSettlementInfo.bind(v);
      v.getSettlementInfo = async (project, token) => {
        const info = await read(project, token);
        if (info.lastAliasRequest?.requestedAt === ours.requestedAt) {
          expect(await w.logA.keys("log/seq-")).toEqual([]);
          expect(await w.logA.keys("decisions/")).toEqual([]);
          settled = info.lastAliasRequest.jobStatus === "succeeded" && info.productionDeploymentId === target;
        }
        return info;
      };
      await expect(publish(w)).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
      expect(results(w, "getSettlementInfo")).toEqual(["succeeded", ...Array(4).fill("in-progress"), "succeeded"]);
      expect(results(w, "promote")).toHaveLength(1);
      expect(settled).toBe(true);
      await released(w, { proposals: 1, commits: 1 });
    });
    it("settles at poll 60 and retains the lease at 61 until takeover", async () => {
      const onTime = world(), late = world();
      onTime.vercel.settleAfterPolls = 59;
      late.vercel.settleAfterPolls = 60;
      await expect(publish(onTime)).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
      await expect(publish(late)).rejects.toThrow(SettlementFreezeError);
      for (const w of [onTime, late]) expect(results(w, "getSettlementInfo")).toHaveLength(61);
      expect((await held(late)).intent.action).toBe("PROMOTE");
      await noGrant(late);
      late.vercel.settleAfterPolls = 0;
      await expect(takeover(late)).resolves.toMatchObject(rolledBack);
      await released(late, recovered);
    });
    it.each(failures)("a %s job on the previous deployment releases and allows retry", async outcome => {
      const w = world(), v = w.vercel;
      v.jobOutcome.promote = outcome;
      v.settleAfterPolls = 2;
      const err = await failure(publish(w), PublicationRejectedError);
      expect(err.message).toContain(`outcome=${outcome}`);
      expect(v.productionDeploymentId).toBe(previous);
      expect(v.lastAliasRequest?.jobStatus).toBe(outcome);
      expect(await rawLease(w)).toBeNull();
      await noGrant(w);
      expect(w.primary.trace).not.toContain("activate");
      expect(results(w, "rollback")).toEqual([]);
      v.jobOutcome.promote = "succeeded";
      await expect(publish(w, { opId: "op-retry" })).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
      await released(w);
    });
    it.each(failures)("a %s job with unexpected production freezes and retains the lease", async outcome => {
      for (const live of [target, "dpl-unrelated"]) {
        const w = world(), v = w.vercel;
        v.jobOutcome.promote = outcome;
        v.onPoll = () => { if ((v.lastAliasRequest?.requestedAt ?? 0) > 1000) v.productionDeploymentId = live; };
        await expect(publish(w)).rejects.toBeInstanceOf(SettlementFreezeError);
        expect(v.productionDeploymentId).toBe(live);
        expect(v.lastAliasRequest).toMatchObject({ toDeploymentId: target, jobStatus: outcome });
        expect(accepted(w)).toHaveLength(1);
        await frozen(w);
      }
    });
  });

  describe("Drill 1: conflict retries", () => {
    it.each(["promote", "rollback"])("%s waits the full backoff and poll intervals", async method => {
      const forward = method === "promote", w = forward ? world() : await stranded(), v = w.vercel;
      if (forward) v.promoteStatuses = [409, 409, 202];
      else v.rollbackStatuses = [409, 201];
      v.settleAfterPolls = forward ? 2 : 1;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const seen: string[] = [], start = Date.now();
      const log = (name: string) => seen.push(`${name}@${Date.now() - start}`);
      const read = v.getSettlementInfo.bind(v), promote = v.promote.bind(v), rollback = v.rollback.bind(v);
      v.getSettlementInfo = (p, t) => (log("read"), read(p, t));
      v.promote = (p, d, t) => (log("promote"), promote(p, d, t));
      v.rollback = (p, d, t) => (log("rollback"), rollback(p, d, t));
      const done = forward ? publish(w, { timed: true }) : takeover(w, TOKENS.takeover, successor, true);
      await vi.runAllTimersAsync();
      await expect(done).resolves.toMatchObject({ status: forward ? "LIVE_VERIFIED" : "rolled_back" });
      expect(seen).toEqual(forward
        ? ["read@0", "promote@0", "promote@1000", "promote@2000", "read@2000", "read@2250", "read@2500"]
        : ["read@0", "read@0", "rollback@0", "rollback@1000", "read@1000", "read@1250"]);
    });
    it("promotes on the fifth attempt after four conflicts", async () => {
      const w = world();
      w.vercel.promoteStatuses = [409, 409, 409, 409, 202];
      await expect(publish(w)).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
      expect(results(w, "promote")).toEqual(["409", "409", "409", "409", "202"]);
      expect(accepted(w)).toHaveLength(1);
      await released(w);
    });
    it("five conflicts freeze promotion and block a second publisher", async () => {
      const w = world();
      w.vercel.promoteStatuses = Array(7).fill(409);
      const err = await failure(publish(w), SettlementFreezeError);
      expect(err.message).toMatch(/repeatedly returned 409/);
      expect(results(w, "promote")).toEqual(Array(5).fill("409"));
      expect(accepted(w)).toHaveLength(0);
      expect(w.vercel.productionDeploymentId).toBe(previous);
      expect((await held(w)).intent).toMatchObject({ action: "PROMOTE", prev_deployment_id: previous, target_deployment_id: target });
      await noGrant(w);
      expect(results(w, "getSettlementInfo")).toHaveLength(1);
      await expect(publish(w, { opId: "op-second", holderId: "second" })).rejects.toBeInstanceOf(PreconditionFailedError);
      expect(results(w, "promote")).toHaveLength(5);
    });
  });

  describe("Drill 1: lost responses and stale jobs", () => {
    async function lost(applied = false) {
      const w = world();
      if (applied) w.vercel.settleAfterPolls = 2;
      w.vercel.timeoutNext("promote", 1, applied);
      await expect(publish(w)).rejects.toBeInstanceOf(InjectedFault);
      expect(results(w, "promote")).toEqual([applied ? "timeout-applied" : "timeout"]);
      await frozen(w);
      return w;
    }
    it("settles a promotion applied behind a timeout and rolls it back once", async () => {
      const w = await lost(true);
      expect(w.vercel.lastAliasRequest).toMatchObject({ type: "promote", toDeploymentId: target, jobStatus: "in-progress" });
      expect((await held(w)).intent).toMatchObject({ action: "PROMOTE", op_id: op, target_deployment_id: target,
        prev_last_alias_request: { requestedAt: 1000 } });
      await expect(takeover(w)).resolves.toEqual({ ...rolledBack, opId: op });
      expect(w.vercel.productionDeploymentId).toBe(previous);
      expect(calls(w, "rollback")).toMatchObject([{ tokenLabel: "takeover", deploymentId: previous, result: "201" }]);
      await released(w, recovered);
      expect((await w.ledger.getDecision(op))?.record).toMatchObject({ decision: "ABORT", ref_intent_id: `intent-${op}` });
      expect((await w.ledger.reconstruct()).epoch).toBe(2);
      expect(w.primary.pointers.size).toBe(0);
      expect(w.primary.revertCalls).toEqual([2]);
    });
    it("retains the original lease without mutation when no job appeared", async () => {
      const w = await lost();
      expect(w.vercel.productionDeploymentId).toBe(previous);
      expect(accepted(w)).toEqual([]);
      await expect(takeover(w)).rejects.toBeInstanceOf(SettlementFreezeError);
      expect(w.vercel.mutationCalls().map(c => c.result)).toEqual(["timeout"]);
      await frozen(w);
    });
    it("stays frozen across two stale takeovers until a simulated operator abort and conditional release", async () => {
      const w = await lost(), stored = (await rawLease(w))!;
      w.clock.advance(VERCEL_STALE_JOB_MS * 2);
      await expect(takeover(w)).rejects.toThrow(/3-min stale threshold/);
      await expect(takeover(w, TOKENS.takeover, "again")).rejects.toBeInstanceOf(SettlementFreezeError);
      expect(await rawLease(w)).toEqual(stored);
      expect(accepted(w)).toEqual([]);
      await expect(publish(w, { opId: "op-while-frozen" })).rejects.toBeInstanceOf(PreconditionFailedError);
      // Only the simulator knows that the original request never reached the provider.
      const { intent } = await held(w);
      const info = await w.vercel.getSettlementInfo(PROJECT_ID, rotate(w));
      expect(info.productionDeploymentId).toBe(intent.prev_deployment_id);
      expect(info.lastAliasRequest).toEqual(intent.prev_last_alias_request);
      await w.ledger.abortGrant({ epoch: intent.expected_epoch, op_id: intent.op_id, ref_intent_id: intent.intent_id });
      await w.logA.deleteIfMatch(SHELL_LEASE_KEY, stored.etag);
      await expect(publish(w, { opId: "op-after-resolution" })).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
      await released(w);
    });
    it("retains the lease on a lost settlement GET and recovers on takeover", async () => {
      const w = world();
      w.vercel.onPoll = () => { w.vercel.timeoutNext("getSettlementInfo", 1); w.vercel.onPoll = null; };
      await expect(publish(w)).rejects.toBeInstanceOf(InjectedFault);
      expect(w.vercel.productionDeploymentId).toBe(target);
      await frozen(w);
      await expect(takeover(w)).resolves.toMatchObject(rolledBack);
      await released(w);
    });
    it("freezes a hanging job after three minutes until the provider confirms it", async () => {
      const w = world(), v = w.vercel;
      v.hangJobs = true;
      v.onPoll = () => w.clock.advance(60_000);
      const err = await failure(publish(w), SettlementFreezeError);
      v.onPoll = null;
      expect(err.message).toMatch(/3-min stale threshold/);
      expect(results(w, "getSettlementInfo")).toHaveLength(4);
      expect(v.lastAliasRequest?.jobStatus).toBe("in-progress");
      await frozen(w);
      const before = v.mutationCalls();
      await expect(takeover(w)).rejects.toBeInstanceOf(SettlementFreezeError);
      expect(v.mutationCalls()).toEqual(before);
      await frozen(w);
      v.hangJobs = false;
      await expect(takeover(w)).resolves.toMatchObject(rolledBack);
      await released(w, recovered);
    });
    it("switches from poll exhaustion to stale escalation at exactly 180000 ms", async () => {
      const w = world(), intent = intentFor(w);
      w.vercel.hangJobs = true;
      await w.vercel.promote(PROJECT_ID, target, TOKENS.release);
      w.clock.advance(179999);
      await expect(poll(w, intent, 2)).rejects.toThrow(/did not settle within 2 polls/);
      w.clock.advance(1);
      await expect(poll(w, intent, 2)).rejects.toThrow(/3-min stale threshold/);
      expect(results(w, "getSettlementInfo")).toHaveLength(3);
    });
    it("does not roll back an unrelated job that landed on our target", async () => {
      const w = await lost();
      w.vercel.productionDeploymentId = target;
      w.vercel.lastAliasRequest = { ...ours, fromDeploymentId: "dpl-X", requestedAt: 9000 };
      await expect(takeover(w)).rejects.toBeInstanceOf(SettlementFreezeError);
      expect(w.vercel.mutationCalls().map(c => c.result)).toEqual(["timeout"]);
      await frozen(w);
    });
  });

  describe("Drill 1: settlement correlation", () => {
    const impostors: [string, string, VercelAliasRequest | null][] = [
      ["unchanged baseline", previous, baseline],
      ["same timestamp", target, { ...ours, requestedAt: 1000 }],
      ["older", target, { ...ours, requestedAt: 999 }],
      ["different target", "dpl-C", { ...ours, toDeploymentId: "dpl-C" }],
      ["different source", target, { ...ours, fromDeploymentId: "dpl-X" }],
      ["wrong action", target, { ...ours, type: "rollback" }],
      ["success on previous deployment", previous, ours],
      ["pending", previous, { ...ours, jobStatus: "pending" }],
      ["in progress on target", target, { ...ours, jobStatus: "in-progress" }],
      ["missing status", target, { ...ours, jobStatus: undefined }],
      ["missing request", target, null],
      ["failure on another target", previous, { ...ours, toDeploymentId: "dpl-C", jobStatus: "failed" }],
      ["old skipped job", previous, { ...ours, requestedAt: 500, jobStatus: "skipped" }],
    ];
    it.each(impostors)("rejects %s", async (_, production, request) => {
      const w = world();
      w.vercel.productionDeploymentId = production;
      w.vercel.lastAliasRequest = request;
      await expect(poll(w)).rejects.toThrow(SettlementFreezeError);
      expect(results(w, "getSettlementInfo")).toHaveLength(3);
    });
    it.each(["succeeded", ...failures] as const)("settles a matching %s job immediately", async jobStatus => {
      const w = world(), productionDeploymentId = jobStatus === "succeeded" ? target : previous;
      w.vercel.productionDeploymentId = productionDeploymentId;
      w.vercel.lastAliasRequest = { ...ours, jobStatus };
      await expect(poll(w)).resolves.toEqual({ settled: true, outcome: jobStatus, productionDeploymentId });
      expect(results(w, "getSettlementInfo")).toHaveLength(1);
    });
    it("rejects a different promotion and accepts the matching rollback", async () => {
      const w = world();
      const intent = { ...intentFor(w), action: "ROLLBACK" as const, prev_deployment_id: target,
        target_deployment_id: previous, prev_last_alias_request: ours };
      w.vercel.lastAliasRequest = { ...baseline, requestedAt: 3000 };
      await expect(poll(w, intent, 2)).rejects.toThrow(SettlementFreezeError);
      w.vercel.lastAliasRequest = { ...baseline, requestedAt: 3000, type: "rollback", fromDeploymentId: target };
      await expect(poll(w, intent, 2)).resolves.toMatchObject({ settled: true, outcome: "succeeded", productionDeploymentId: previous });
    });
  });

  describe("Drill 1: token revocation", () => {
    const codes = [401, 403] as const;
    it.each(codes)("denied baseline (%i) creates no lease", async status => {
      const w = world();
      w.vercel.revokeToken(TOKENS.release, status);
      await denied(publish(w), status);
      expect(w.vercel.calls.map(describeCall)).toEqual([`getSettlementInfo:denied-${status}`]);
      expect(w.vercel.mutationCalls()).toEqual([]);
      expect(await rawLease(w)).toBeNull();
      await noGrant(w);
    });
    it.each(codes)("denied promote (%i) retains the lease without moving the alias", async status => {
      const w = world(), v = w.vercel;
      v.onPoll = () => v.revokeToken(TOKENS.release, status);
      await denied(publish(w), status);
      v.onPoll = null;
      expect(v.mutationCalls().map(describeCall)).toEqual([`promote:denied-${status}`]);
      expect(accepted(w)).toEqual([]);
      expect(v.productionDeploymentId).toBe(previous);
      expect(v.lastAliasRequest?.requestedAt).toBe(1000);
      expect((await held(w)).dispatch).toMatchObject({ phase: "REJECTED", refusals: [status] });
      await noGrant(w);
      await denied(publish(w, { opId: "op-retry" }), status);
      expect(accepted(w)).toEqual([]);
    });
    it.each(codes)("revocation during settlement (%i) allows a valid takeover", async status => {
      const w = world(), v = w.vercel;
      v.settleAfterPolls = 3;
      let polls = 0;
      v.onPoll = () => { if (++polls === 2) v.revokeToken(TOKENS.release, status); };
      await denied(publish(w), status);
      v.onPoll = null;
      expect(v.calls.filter(c => c.tokenLabel === "release").map(describeCall)).toEqual([
        "getSettlementInfo:succeeded", "promote:202", "getSettlementInfo:in-progress", `getSettlementInfo:denied-${status}`,
      ]);
      await frozen(w);
      await expect(takeover(w)).resolves.toMatchObject(rolledBack);
      expect(accepted(w).map(c => `${c.tokenLabel}:${c.method}`)).toEqual(["release:promote", "takeover:rollback"]);
      await released(w, recovered);
      expect(w.primary.pointers.size).toBe(0);
    });
    it.each(codes)("revoked takeover (%i) changes nothing before rotation", async status => {
      const w = await stranded(), before = await rawLease(w), mutations = accepted(w);
      w.vercel.revokeToken(TOKENS.takeover, status);
      await denied(takeover(w), status);
      expect(accepted(w)).toEqual(mutations);
      expect(results(w, "rollback")).toEqual([]);
      expect(await rawLease(w)).toEqual(before);
      await noGrant(w);
      expect(w.vercel.productionDeploymentId).toBe(target);
      await expect(takeover(w, rotate(w))).resolves.toMatchObject(rolledBack);
      expect(calls(w, "rollback").map(c => c.tokenLabel)).toEqual(["takeover-rotated"]);
      await released(w);
    });
    it.each(codes)("denied rollback POST (%i) retains the epoch and takeover lease", async status => {
      const w = await stranded();
      let polls = 0;
      w.vercel.onPoll = () => { if (++polls === 2) w.vercel.revokeToken(TOKENS.takeover, status); };
      await denied(takeover(w), status);
      expect(results(w, "rollback")).toEqual([`denied-${status}`]);
      expect(accepted(w).map(c => c.method)).toEqual(["promote"]);
      expect(w.vercel.productionDeploymentId).toBe(target);
      expect(await held(w, 2)).toMatchObject({ dispatch: { phase: "REJECTED", refusals: [status] },
        intent: { action: "ROLLBACK", prev_deployment_id: target, target_deployment_id: previous, expected_epoch: 2 } });
      await clean(w, recovered);
      expect((await w.ledger.reconstruct()).epoch).toBe(2);
      expect(w.primary.revertCalls).toEqual([2]);
    });
    it("the unregistered agent can neither publish nor take over", async () => {
      const w = world();
      await denied(publish(w, { token: TOKENS.agent }), 403);
      expect(await rawLease(w)).toBeNull();
      await stranded(w);
      const before = accepted(w);
      await denied(takeover(w, TOKENS.agent), 403);
      expect(accepted(w)).toEqual(before);
      expect(accepted(w).every(c => c.tokenLabel !== "unregistered")).toBe(true);
      await held(w);
    });
  });

  describe("Drill 1: rollback", () => {
    it("requires a held lease before contacting the provider", async () => {
      const w = world();
      await expect(takeover(w)).rejects.toThrow(/No active external shell lease/);
      expect(w.vercel.calls).toEqual([]);
      await noGrant(w);
    });
    it.each([200, 201, 202])("accepts rollback %i and releases after settlement", async status => {
      const w = await stranded();
      w.vercel.rollbackStatuses = [status];
      w.vercel.settleAfterPolls = 3;
      await expect(takeover(w)).resolves.toEqual({ ...rolledBack, opId: "op-stranded" });
      expect(results(w, "rollback")).toEqual([String(status)]);
      expect(w.vercel.lastAliasRequest).toMatchObject({ type: "rollback", fromDeploymentId: target,
        toDeploymentId: previous, jobStatus: "succeeded" });
      await released(w, recovered);
    });
    it("retries three conflicts and rolls back within one epoch", async () => {
      const w = await stranded();
      w.vercel.rollbackStatuses = [409, 409, 409, 201];
      await expect(takeover(w)).resolves.toMatchObject(rolledBack);
      expect(results(w, "rollback")).toEqual(["409", "409", "409", "201"]);
      await released(w, recovered);
    });
    async function conflicts(total: number) {
      const w = await stranded();
      w.vercel.rollbackStatuses = Array(total).fill(409);
      const err = await failure(takeover(w), SettlementFreezeError);
      expect(err.message).toMatch(/ROLLBACK to dpl-A repeatedly returned 409/);
      expect(results(w, "rollback")).toEqual(Array(5).fill("409"));
      expect(w.vercel.productionDeploymentId).toBe(target);
      expect(await held(w, 2)).toMatchObject({ intent: { action: "ROLLBACK" },
        dispatch: { phase: "REJECTED", refusals: Array(5).fill(409) } });
      await clean(w, recovered);
      return w;
    }
    it("stops after five conflicts even when the alias stays busy", async () => {
      expect((await conflicts(6)).vercel.rollbackStatuses).toEqual([409]);
    });
    it("guarantee: a fresh takeover completes a rollback on persisted proof that every POST was rejected, not on elapsed time", async () => {
      const w = await conflicts(5);
      expect(w.vercel.rollbackStatuses).toEqual([]);
      await expect(retry(w)).resolves.toMatchObject(rolledBack);
      expect(w.vercel.productionDeploymentId).toBe(previous);
      expect(results(w, "rollback")).toEqual([...Array(5).fill("409"), "201"]);
      await released(w, recovered);
    });
    it("a timed out rollback without proof stays frozen past the stale window", async () => {
      const w = await stranded();
      w.vercel.timeoutNext("rollback", 1, false);
      await expect(takeover(w)).rejects.toBeInstanceOf(InjectedFault);
      const before = await rawLease(w);
      expect((await held(w, 2)).dispatch?.phase).toBe("DISPATCHING");
      w.clock.advance(VERCEL_STALE_JOB_MS * 2);
      await expect(retry(w)).rejects.toBeInstanceOf(SettlementFreezeError);
      expect(await rawLease(w)).toEqual(before);
      expect(results(w, "rollback")).toEqual(["timeout"]);
    });
    it("rollback 500 retains the advanced epoch and lease without retry", async () => {
      const w = await stranded();
      w.vercel.rollbackStatuses = [500, 201];
      await expect(takeover(w)).rejects.toThrow(/ROLLBACK rejected \(500\)/);
      expect(results(w, "rollback")).toEqual(["500"]);
      expect(w.vercel.productionDeploymentId).toBe(target);
      await held(w, 2);
      await clean(w);
      expect((await w.ledger.reconstruct()).epoch).toBe(2);
    });
    it.each(failures)("a %s rollback freezes and excludes other publishers", async outcome => {
      const w = await stranded();
      w.vercel.jobOutcome.rollback = outcome;
      w.vercel.settleAfterPolls = 1;
      const err = await failure(takeover(w), SettlementFreezeError);
      expect(err.message).toContain(`outcome=${outcome}`);
      expect(w.vercel.productionDeploymentId).toBe(target);
      expect(w.vercel.lastAliasRequest).toMatchObject({ type: "rollback", jobStatus: outcome });
      await held(w, 2);
      await clean(w, recovered);
      await expect(publish(w, { opId: "op-during-freeze" })).rejects.toBeInstanceOf(PreconditionFailedError);
    });
    it("escalates a stale rollback and retains the takeover lease", async () => {
      const w = await stranded();
      w.vercel.onPoll = () => w.clock.advance(90_000);
      w.vercel.hangJobs = true;
      const err = await failure(takeover(w), SettlementFreezeError);
      expect(err.message).toMatch(/3-min stale threshold/);
      expect(w.vercel.productionDeploymentId).toBe(target);
      await held(w, 2);
      await clean(w);
    });
    it("finishes a confirmed rollback after timeout without resending or advancing the epoch again", async () => {
      const w = await stranded();
      w.vercel.timeoutNext("rollback", 1, true);
      await expect(takeover(w)).rejects.toBeInstanceOf(InjectedFault);
      expect(w.vercel.productionDeploymentId).toBe(previous);
      await held(w, 2);
      await expect(takeover(w, TOKENS.takeover, "second")).resolves.toMatchObject(rolledBack);
      expect(w.vercel.productionDeploymentId).toBe(previous);
      expect(results(w, "rollback")).toEqual(["timeout-applied"]);
      expect((await w.ledger.reconstruct()).epoch).toBe(2);
      await released(w, recovered);
    });
    it.each(["succeeded", ...failures] as const)("concurrent withdrawal causes reversion, rollback %s", async outcome => {
      const w = world(), ok = outcome === "succeeded";
      w.primary.onValidate = (_, call) => call === 2 ? { ok: false, reason: "edition_withdrawn" } : undefined;
      w.vercel.jobOutcome.rollback = outcome;
      if (ok) w.vercel.rollbackStatuses = [409, 409, 201];
      const err = await failure(publish(w), ok ? PublicationRejectedError : SettlementFreezeError);
      expect(err.message).toMatch(ok ? /Concurrent invalidation/ : /Reversion rollback failed/);
      if (ok) {
        expect(calls(w, "rollback").map(c => `${c.deploymentId}:${c.result}`))
          .toEqual(["dpl-A:409", "dpl-A:409", "dpl-A:201"]);
        expect(await rawLease(w)).toBeNull();
      } else await held(w);
      expect(w.vercel.productionDeploymentId).toBe(ok ? previous : target);
      await clean(w, aborted);
      expect((await w.ledger.getDecision(op))?.record.decision).toBe("ABORT");
      expect(w.primary.pointers.size).toBe(0);
    });
  });

  describe("Drill 1: fencing", () => {
    const second = () => ({ opId: "op-second", holderId: "holder-second",
      approval: makeApproval({ edition_id: "edition-fixture-2", deployment_id: "dpl-C" }) });
    function conflict(err: unknown) {
      expect(err).toBeInstanceOf(PreconditionFailedError);
      expect(err).toMatchObject({ status: 412 });
    }
    it("a second publisher gets 412 without changing the lease or deployment", async () => {
      const w = await stranded(), before = await rawLease(w), mutations = w.vercel.mutationCalls();
      conflict(await failure(publish(w, second())));
      expect(w.vercel.mutationCalls()).toEqual(mutations);
      expect(w.vercel.productionDeploymentId).toBe(target);
      expect(await rawLease(w)).toEqual(before);
      await noGrant(w);
    });
    it("concurrent publishers produce one promotion, one COMMIT and one 412", async () => {
      const w = world();
      w.vercel.settleAfterPolls = 2;
      const attempts = await Promise.allSettled([publish(w), publish(w, second())]);
      expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
      conflict(attempts.find(r => r.status === "rejected")?.reason);
      expect(accepted(w)).toHaveLength(1);
      expect(calls(w, "promote")).toHaveLength(1);
      expect(w.vercel.productionDeploymentId).toBe(calls(w, "promote")[0]?.deploymentId);
      expect(w.logA.preconditionFailures).toBe(1);
      await released(w, { proposals: 1, commits: 1, aborts: 0 });
      expect(w.primary.pointers.size).toBe(1);
    });
    it("the displaced holder cannot delete the successor's lease", async () => {
      const w = await stranded(), stale = (await rawLease(w))!;
      w.vercel.jobOutcome.rollback = "failed";
      await expect(takeover(w)).rejects.toBeInstanceOf(SettlementFreezeError);
      conflict(await failure(w.logA.deleteIfMatch(SHELL_LEASE_KEY, stale.etag)));
      await held(w, 2);
    });
  });

  describe("Drill 1: stubbed HTTP contract", () => {
    const client = new HttpVercelApiClient(), project = "prj_fixture", base = "https://api.vercel.com";
    const read = () => client.getSettlementInfo(project, TOKENS.release);
    const query = "/v9/projects/prj_fixture?rollbackInfo=true";
    function stub(reply: (url: string) => [number, unknown]) {
      const seen: { url: string; method?: string; authorization?: string; hasBody: boolean }[] = [];
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        seen.push({ url, method: init.method, authorization: new Headers(init.headers).get("authorization") ?? undefined,
          hasBody: init.body !== undefined });
        const [status, body] = reply(url);
        statuses.add(String(status));
        return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
      });
      return seen;
    }
    const mutations = [
      { name: "promote", path: "/v10/projects/prj_fixture/promote/dpl_fixture", codes: [201, 202, 409],
        call: (token: string) => client.promote(project, "dpl_fixture", token), token: TOKENS.release },
      { name: "rollback", path: "/v1/projects/prj_fixture/rollback/dpl_previous", codes: [201, 409],
        call: (token: string) => client.rollback(project, "dpl_previous", token), token: TOKENS.takeover },
    ];
    it.each(mutations)("$name uses the expected POST and preserves statuses", async ({ call, path, codes, token }) => {
      const replies = [...codes], seen = stub(() => [replies.shift()!, {}]);
      for (const status of codes) expect(await call(token)).toEqual({ status });
      expect(seen).toEqual(codes.map(() => ({ url: base + path, method: "POST", authorization: `Bearer ${token}`, hasBody: false })));
    });
    it("requests rollbackInfo and maps the production target and alias job", async () => {
      const lastAliasRequest = { ...ours, fromDeploymentId: "dpl_previous", toDeploymentId: "dpl_live",
        jobStatus: "in-progress", requestedAt: 1_800_000_000_000 };
      const seen = stub(() => [200, { id: project, targets: { production: { id: "dpl_live" } }, lastAliasRequest }]);
      expect(await read()).toEqual({ productionDeploymentId: "dpl_live", lastAliasRequest });
      expect(seen).toEqual([{ url: base + query, method: "GET", authorization: `Bearer ${TOKENS.release}`, hasBody: false }]);
    });
    it("maps absent fields to null and rejects an unknown alias type", async () => {
      stub(() => [200, { id: project }]);
      expect(await read()).toEqual({ productionDeploymentId: null, lastAliasRequest: null });
      stub(() => [200, { targets: { production: { id: "dpl_live" } }, lastAliasRequest: { requestedAt: 5, type: "alias-swap" } }]);
      await expect(read()).rejects.toThrow();
    });
    it("encodes path segments under a custom base URL", async () => {
      const seen = stub(url => [url.includes("?") ? 200 : 202, {}]), custom = new HttpVercelApiClient("https://vercel.example.test");
      await custom.promote("prj/x y", "dpl?z#1", TOKENS.release);
      await custom.rollback("prj/x y", "dpl?z#1", TOKENS.release);
      await custom.getSettlementInfo("prj/x y", TOKENS.release);
      expect(seen.map(r => `${r.method} ${r.url}`)).toEqual([
        "POST https://vercel.example.test/v10/projects/prj%2Fx%20y/promote/dpl%3Fz%231",
        "POST https://vercel.example.test/v1/projects/prj%2Fx%20y/rollback/dpl%3Fz%231",
        "GET https://vercel.example.test/v9/projects/prj%2Fx%20y?rollbackInfo=true",
      ]);
    });
    for (const { name, call } of [...mutations, { name: "getSettlementInfo", call: read }]) {
      it.each([401, 403])(`${name} maps invalid credentials (%i) to RevokedTokenError`, async status => {
        stub(() => [status, { error: status === 401 ? { code: "unauthorized" } : { code: "forbidden", invalidToken: true } }]);
        await denied(call(TOKENS.release), status);
      });
      it(`${name} distinguishes plain 403 from revocation`, async () => {
        stub(() => [403, { error: { code: "forbidden", message: "You do not have permission" } }]);
        const err = await failure(call(TOKENS.release));
        expect(err).not.toBeInstanceOf(RevokedTokenError);
        expect(err.message).toMatch(/forbidden \(403\)/);
      });
    }
    it("recognizes invalid_token and rejects settlement reads with other error statuses", async () => {
      stub(() => [403, { error: "invalid_token" }]);
      await denied(read(), 403);
      for (const status of [404, 429, 500, 503]) {
        stub(() => [status, "upstream unavailable"]);
        const err = await failure(read());
        expect(err).not.toBeInstanceOf(RevokedTokenError);
        expect(err.message).toContain(`getSettlementInfo failed (${status})`);
      }
    });
    it("publishes over HTTP in baseline, promote, settlement order", async () => {
      const w = world(), coordinator = new SerializedShellCoordinator(project, client, w.logA, w.ledger, w.clock.now);
      let last = baseline;
      const seen = stub(url => {
        if (url.endsWith("/promote/dpl-B")) {
          last = ours;
          return [202, {}];
        }
        return [200, { targets: { production: { id: last.toDeploymentId } }, lastAliasRequest: last }];
      });
      await expect(publish(w, { coordinator })).resolves.toMatchObject({ status: "LIVE_VERIFIED", productionDeploymentId: target });
      expect(seen.map(r => `${r.method} ${r.url}`)).toEqual([
        "GET " + base + query, "POST " + base + "/v10/projects/prj_fixture/promote/dpl-B", "GET " + base + query,
      ]);
      await released(w);
    });
  });
}
