/**
 * Chaos Drill 1 (Target Architecture v2.7 §6): exact Vercel settlement and crash drills.
 *
 *   POST /v10/projects/{id}/promote/{dpl} (201/202), POST /v1/projects/{id}/rollback/{dpl},
 *   GET /v9/projects/{id}?rollbackInfo=true, client timeout, 409 backoff, 3-minute stale-job
 *   freeze/escalation, and revoked token (401 / 403 invalidToken).
 *
 * Every scenario asserts what the coordinator leaves behind: the external shell lease, the
 * two-phase ledger (audited independently of reconstruct()), the primary DB and the provider.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  ApprovalEnvelope,
  ExternalShellLease,
  ExternalShellLeaseSchema,
  ShellMutationIntent,
  VercelAliasRequest,
} from "../../src/contract/jan-v1-contract.js";
import {
  HttpVercelApiClient,
  PublicationRejectedError,
  RevokedTokenError,
  SHELL_LEASE_KEY,
  SettlementFreezeError,
  VERCEL_STALE_JOB_MS,
} from "../../src/coordinator/vercel.js";
import { PreconditionFailedError } from "../../src/ledger/wal.js";
import {
  ChaosWorld,
  InjectedFault,
  LedgerAudit,
  ScriptedVercel,
  SimulatedCrash,
  TOKENS,
  VercelCall,
  auditLedger,
  auditViolations,
  makeApproval,
  makeWorld,
  recordEvidence,
} from "./support/index.js";

// ---------------------------------------------------------------------------------------------
// Local helpers (not in the shared support layer)
// ---------------------------------------------------------------------------------------------

const RELEASE_HOLDER = "holder-release";
const TAKEOVER_HOLDER = "holder-takeover";

/** Scenario tallies for the retained drill evidence (counts and statuses only). */
const evidence = {
  scenarios: 0,
  live_verified: 0,
  publication_rejected: 0,
  settlement_freezes: 0,
  revoked_token_denials: 0,
  takeovers_rolled_back: 0,
  lease_rejections_412: 0,
  provider_statuses_exercised: new Set<string>(),
};

function publish(
  world: ChaosWorld,
  options: { approval?: ApprovalEnvelope; opId?: string; holderId?: string; token?: string } = {},
) {
  const opId = options.opId ?? "op-publish-1";
  return world.coordinator.executeForwardPublication({
    holderId: options.holderId ?? RELEASE_HOLDER,
    tokenId: "token-id-release",
    token: options.token ?? TOKENS.release,
    opId,
    intentId: `intent-${opId}`,
    approval: options.approval ?? makeApproval(),
    minShellVersion: "1.0.0",
    publicationRev: 1,
    primary: world.primary,
    pollIntervalMs: 0,
    retryBackoffMs: 0,
  });
}

/** A separate takeover process: its own coordinator instance over the same stores. */
function takeover(world: ChaosWorld, options: { token?: string; holderId?: string } = {}) {
  return world.newCoordinator().recoverOrEmergencyRollback({
    newHolderId: options.holderId ?? TAKEOVER_HOLDER,
    newTokenId: "token-id-takeover",
    newToken: options.token ?? TOKENS.takeover,
    rollbackTargetDeploymentId: "dpl-A",
    rollbackTargetShellVersion: "1.0.0",
    primaryDbRecovered: true,
    primary: world.primary,
    activeEditionMinShellVersions: ["1.0.0"],
    pollIntervalMs: 0,
    retryBackoffMs: 0,
  });
}

/** Raw lease read that bypasses fault injection. */
function leaseOf(world: ChaosWorld): ExternalShellLease | null {
  const raw = world.logA.peek(SHELL_LEASE_KEY);
  return raw ? ExternalShellLeaseSchema.parse(JSON.parse(raw.body)) : null;
}

/** Mutations the provider actually accepted (2xx, or applied behind a client timeout). */
function acceptedMutations(vercel: ScriptedVercel): VercelCall[] {
  return vercel.mutationCalls().filter((c) => /^2\d\d$/.test(c.result) || c.result === "timeout-applied");
}

function callsOf(vercel: ScriptedVercel, method: VercelCall["method"]): VercelCall[] {
  return vercel.calls.filter((c) => c.method === method);
}

function audit(world: ChaosWorld): LedgerAudit {
  return auditLedger(world.logA, world.witness.peekHead());
}

function expectCleanLedger(world: ChaosWorld): LedgerAudit {
  const a = audit(world);
  expect(auditViolations(a)).toEqual([]);
  expect(a.unwitnessedDecisions).toEqual([]);
  return a;
}

/** The coordinator left no trace in the ledger or the primary DB: nothing was granted. */
function expectNothingGranted(world: ChaosWorld): void {
  const a = expectCleanLedger(world);
  expect(a.proposals).toBe(0);
  expect(a.commits).toBe(0);
  expect(world.primary.pointers.size).toBe(0);
  expect(world.primary.consumedApprovals.size).toBe(0);
}

/**
 * Leave a lease behind with a positively settleable intent: the release process dies right
 * after the shell settled on dpl-B, before PROPOSE (second precondition check).
 */
async function strandAfterShellSettle(world: ChaosWorld, opId = "op-stranded"): Promise<void> {
  let armed = true;
  let seen = 0;
  world.primary.onValidate = () => {
    seen += 1;
    if (armed && seen === 2) {
      armed = false;
      throw new SimulatedCrash("release process died after shell settle");
    }
    return undefined;
  };
  await expect(publish(world, { opId })).rejects.toBeInstanceOf(SimulatedCrash);
  world.primary.onValidate = null;
  expect(world.vercel.productionDeploymentId).toBe("dpl-B");
  expect(leaseOf(world)?.lease_generation).toBe(1);
}

function note(statuses: string[] = []): void {
  evidence.scenarios += 1;
  for (const s of statuses) evidence.provider_statuses_exercised.add(s);
}

afterAll(() => {
  recordEvidence("drill-01-vercel-settlement", {
    ...evidence,
    provider_statuses_exercised: [...evidence.provider_statuses_exercised].sort(),
  });
});

// ---------------------------------------------------------------------------------------------
// Promote acceptance and asynchronous settlement
// ---------------------------------------------------------------------------------------------

describe("Drill 1: promote acceptance (201/202) and asynchronous alias settlement", () => {
  it.each([201, 202])("accepts promote %i and reaches LIVE_VERIFIED with the lease released", async (status) => {
    const world = makeWorld();
    world.vercel.promoteStatuses = [status];
    const approval = makeApproval();

    const res = await publish(world, { approval });

    expect(res.status).toBe("LIVE_VERIFIED");
    expect(res.productionDeploymentId).toBe("dpl-B");
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(callsOf(world.vercel, "promote").map((c) => c.result)).toEqual([String(status)]);
    expect(callsOf(world.vercel, "rollback")).toHaveLength(0);
    expect(leaseOf(world)).toBeNull();

    const a = expectCleanLedger(world);
    expect(a.proposals).toBe(1);
    expect(a.commits).toBe(1);
    expect(a.aborts).toBe(0);
    expect(res.ledgerSeq).toBe(2);
    expect(world.primary.pointers.get(approval.edition_id)?.approvalId).toBe(approval.approval_id);
    expect(world.primary.consumedApprovals.has(approval.approval_id)).toBe(true);
    // Forward order: shell first, then pointer activation.
    expect(world.primary.trace.filter((t) => t === "activate")).toHaveLength(1);
    evidence.live_verified += 1;
    note([String(status)]);
  });

  it("rejects a 200 on promote: only 201/202 are acceptance", async () => {
    const world = makeWorld();
    world.vercel.promoteStatuses = [200];
    // The scripted provider treats any 2xx as applied, which is the worst case for this check.
    await expect(publish(world)).rejects.toThrow(/PROMOTE rejected \(200\)/);
    expect(leaseOf(world)?.holder_id).toBe(RELEASE_HOLDER);
    expectNothingGranted(world);
    note(["200"]);
  });

  it("waits for a job that settles only after N polls and commits nothing before it does", async () => {
    const world = makeWorld();
    world.vercel.settleAfterPolls = 4;
    let ledgerEntriesWhilePending = 0;
    world.vercel.onPoll = () => {
      if (world.vercel.lastAliasRequest?.jobStatus === "in-progress") {
        ledgerEntriesWhilePending += world.logA.keys("log/seq-").length + world.logA.keys("decisions/").length;
      }
    };

    const res = await publish(world);

    expect(res.status).toBe("LIVE_VERIFIED");
    expect(callsOf(world.vercel, "getSettlementInfo").map((c) => c.result)).toEqual([
      "succeeded", // baseline (the previous job)
      "in-progress",
      "in-progress",
      "in-progress",
      "in-progress",
      "succeeded",
    ]);
    expect(callsOf(world.vercel, "promote")).toHaveLength(1);
    expect(ledgerEntriesWhilePending).toBe(0);
    expect(leaseOf(world)).toBeNull();
    expectCleanLedger(world);
    evidence.live_verified += 1;
    note(["202"]);
  });

  it("settles on the very last allowed poll, and freezes with the lease retained one poll later", async () => {
    const onTime = makeWorld();
    onTime.vercel.settleAfterPolls = 9;
    await expect(publish(onTime)).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
    expect(callsOf(onTime.vercel, "getSettlementInfo")).toHaveLength(11);

    const late = makeWorld();
    late.vercel.settleAfterPolls = 10;
    await expect(publish(late)).rejects.toThrow(SettlementFreezeError);
    expect(callsOf(late.vercel, "getSettlementInfo")).toHaveLength(11);
    expect(leaseOf(late)?.holder_id).toBe(RELEASE_HOLDER);
    expect(leaseOf(late)?.intent.action).toBe("PROMOTE");
    expectNothingGranted(late);

    // A takeover positively settles the slow job, then resolves it: ABORT, new epoch, rollback.
    late.vercel.settleAfterPolls = 0; // applies to the rollback job only; the promote job keeps its script
    const recovered = await takeover(late);
    expect(recovered).toMatchObject({ status: "rolled_back", newEpoch: 2, productionDeploymentId: "dpl-A" });
    expect(leaseOf(late)).toBeNull();
    const a = expectCleanLedger(late);
    expect(a.aborts).toBe(1);
    expect(a.commits).toBe(0);
    evidence.settlement_freezes += 1;
    evidence.takeovers_rolled_back += 1;
    note(["202"]);
  });

  it.each(["failed", "skipped"] as const)(
    "promote job terminal '%s': publication rejected, lease released, nothing granted or activated",
    async (outcome) => {
      const world = makeWorld();
      world.vercel.jobOutcome.promote = outcome;
      world.vercel.settleAfterPolls = 2;

      const err = await publish(world).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(PublicationRejectedError);
      expect((err as Error).message).toContain(`outcome=${outcome}`);
      expect(world.vercel.productionDeploymentId).toBe("dpl-A");
      expect(world.vercel.lastAliasRequest?.jobStatus).toBe(outcome);
      expect(leaseOf(world)).toBeNull();
      expect(audit(world).entries).toBe(0);
      expect(audit(world).decisions).toBe(0);
      expectNothingGranted(world);
      expect(world.primary.trace).not.toContain("activate");
      expect(callsOf(world.vercel, "rollback")).toHaveLength(0);

      // The lease is free again: a corrected release can publish straight away.
      world.vercel.jobOutcome.promote = "succeeded";
      await expect(publish(world, { opId: "op-retry" })).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
      expectCleanLedger(world);
      evidence.publication_rejected += 1;
      note([`job-${outcome}`]);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// 409 backoff, unexpected statuses
// ---------------------------------------------------------------------------------------------

describe("Drill 1: promote 409 backoff and unexpected statuses", () => {
  it("retries 409 and publishes once the alias is free", async () => {
    const world = makeWorld();
    world.vercel.promoteStatuses = [409, 409, 409, 409, 202];

    const res = await publish(world);

    expect(res.status).toBe("LIVE_VERIFIED");
    expect(callsOf(world.vercel, "promote").map((c) => c.result)).toEqual(["409", "409", "409", "409", "202"]);
    expect(acceptedMutations(world.vercel)).toHaveLength(1);
    expect(leaseOf(world)).toBeNull();
    expectCleanLedger(world);
    evidence.live_verified += 1;
    note(["409", "202"]);
  });

  it("a 409 that never clears freezes with the lease RETAINED and nothing granted", async () => {
    const world = makeWorld();
    world.vercel.promoteStatuses = [409, 409, 409, 409, 409, 409, 409];

    const err = await publish(world).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SettlementFreezeError);
    expect((err as Error).message).toMatch(/repeatedly returned 409/);
    expect(callsOf(world.vercel, "promote")).toHaveLength(5);
    expect(acceptedMutations(world.vercel)).toHaveLength(0);
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    const lease = leaseOf(world);
    expect(lease).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expect(lease?.intent).toMatchObject({ action: "PROMOTE", prev_deployment_id: "dpl-A", target_deployment_id: "dpl-B" });
    expectNothingGranted(world);

    // No settlement polls were spent on a mutation the provider never accepted.
    expect(callsOf(world.vercel, "getSettlementInfo")).toHaveLength(1);
    // While frozen, a second publisher cannot slip past the retained lease.
    await expect(publish(world, { opId: "op-second", holderId: "holder-second" })).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );
    expect(callsOf(world.vercel, "promote")).toHaveLength(5);
    evidence.settlement_freezes += 1;
    evidence.lease_rejections_412 += 1;
    note(["409"]);
  });

  it.each([500, 404])("unexpected promote status %i fails without retry, lease retained, nothing granted", async (status) => {
    const world = makeWorld();
    world.vercel.promoteStatuses = [status, 202];

    const err = await publish(world).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(SettlementFreezeError);
    expect(err).not.toBeInstanceOf(PublicationRejectedError);
    expect((err as Error).message).toContain(`PROMOTE rejected (${status})`);
    expect(callsOf(world.vercel, "promote")).toHaveLength(1);
    expect(acceptedMutations(world.vercel)).toHaveLength(0);
    expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expectNothingGranted(world);
    note([String(status)]);
  });
});

// ---------------------------------------------------------------------------------------------
// Client timeouts
// ---------------------------------------------------------------------------------------------

describe("Drill 1: client timeout on promote", () => {
  it("timeout where the provider applied the promote anyway: lease retained, takeover settles and resolves it", async () => {
    const world = makeWorld();
    world.vercel.settleAfterPolls = 2;
    world.vercel.timeoutNext("promote", 1, true);

    await expect(publish(world)).rejects.toBeInstanceOf(InjectedFault);

    // Left behind: the lease with the full intent, an in-flight alias job, and an empty ledger.
    expect(callsOf(world.vercel, "promote").map((c) => c.result)).toEqual(["timeout-applied"]);
    expect(world.vercel.lastAliasRequest).toMatchObject({ type: "promote", toDeploymentId: "dpl-B", jobStatus: "in-progress" });
    const lease = leaseOf(world);
    expect(lease).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expect(lease?.intent).toMatchObject({ action: "PROMOTE", op_id: "op-publish-1", target_deployment_id: "dpl-B" });
    expect(lease?.intent.prev_last_alias_request?.requestedAt).toBe(1000);
    expectNothingGranted(world);

    const recovered = await takeover(world);

    expect(recovered).toEqual({ status: "rolled_back", opId: "op-publish-1", newEpoch: 2, productionDeploymentId: "dpl-A" });
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(callsOf(world.vercel, "rollback").map((c) => `${c.tokenLabel}:${c.deploymentId}:${c.result}`)).toEqual([
      "takeover:dpl-A:201",
    ]);
    expect(leaseOf(world)).toBeNull();
    const a = expectCleanLedger(world);
    expect(a).toMatchObject({ proposals: 0, commits: 0, aborts: 1, restrictions: 1 });
    // The pre-PROPOSE ABORT permanently closes the op: a late COMMIT attempt is impossible.
    const decision = await world.ledger.getDecision("op-publish-1");
    expect(decision?.record).toMatchObject({ decision: "ABORT", ref_intent_id: "intent-op-publish-1" });
    expect((await world.ledger.reconstruct()).epoch).toBe(2);
    expect(world.primary.pointers.size).toBe(0);
    // Rollback order with the primary up: pointers first, then shell.
    expect(world.primary.revertCalls).toEqual([2]);
    evidence.takeovers_rolled_back += 1;
    note(["timeout-applied", "201"]);
  });

  it("timeout where the provider never saw the promote: lease retained, takeover freezes with zero mutations", async () => {
    const world = makeWorld();
    world.vercel.timeoutNext("promote", 1, false);

    await expect(publish(world)).rejects.toBeInstanceOf(InjectedFault);

    expect(callsOf(world.vercel, "promote").map((c) => c.result)).toEqual(["timeout"]);
    expect(acceptedMutations(world.vercel)).toHaveLength(0);
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expectNothingGranted(world);

    // The old lastAliasRequest (the job that put dpl-A live) must never count as settlement.
    await expect(takeover(world)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(acceptedMutations(world.vercel)).toHaveLength(0);
    expect(callsOf(world.vercel, "rollback")).toHaveLength(0);
    expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expect(audit(world).entries).toBe(0);
    expect(audit(world).decisions).toBe(0);
    evidence.settlement_freezes += 1;
    note(["timeout"]);
  });

  // FINDING: a promote (or rollback) the provider never accepted can never be resolved through
  // the coordinator. recoverOrEmergencyRollback step 1 demands positive settlement of the
  // lease's intent; with no correlated lastAliasRequest it throws SettlementFreezeError on every
  // attempt, including after the 3-minute stale window has fully elapsed and production is
  // provably still on prev_deployment_id. The lease is therefore retained forever and every
  // later publication AND every emergency rollback is locked out until someone edits
  // locks/shell-mutation.json by hand. Safe (fail closed), but there is no escalation path in
  // code. Same root cause as the rollback-409 finding below.
  it.fails("FINDING: a takeover can resolve a timed-out promote that the provider never applied", async () => {
    const world = makeWorld();
    world.vercel.timeoutNext("promote", 1, false);
    await expect(publish(world)).rejects.toBeInstanceOf(InjectedFault);
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");

    // Give the implementation every chance: the stale window is long over.
    world.clock.advance(VERCEL_STALE_JOB_MS * 2);
    await takeover(world);

    expect(leaseOf(world)).toBeNull();
    await expect(publish(world, { opId: "op-after-recovery" })).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
  });

  it("timeout on the settlement GET after an accepted promote: lease retained, takeover resolves it", async () => {
    const world = makeWorld();
    let polls = 0;
    world.vercel.onPoll = () => {
      polls += 1;
      if (polls === 1) world.vercel.timeoutNext("getSettlementInfo", 1); // first settlement poll
    };

    await expect(publish(world)).rejects.toBeInstanceOf(InjectedFault);
    world.vercel.onPoll = null;

    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expectNothingGranted(world);

    await expect(takeover(world)).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-A" });
    expect(leaseOf(world)).toBeNull();
    expectCleanLedger(world);
    evidence.takeovers_rolled_back += 1;
    note(["timeout"]);
  });
});

// ---------------------------------------------------------------------------------------------
// 3-minute stale-job freeze
// ---------------------------------------------------------------------------------------------

describe("Drill 1: 3-minute stale-job freeze and escalation", () => {
  it("freezes exactly when the stale threshold is reached: lease retained, no ledger COMMIT", async () => {
    const world = makeWorld();
    world.vercel.hangJobs = true;
    world.vercel.onPoll = () => world.clock.advance(60_000);

    const err = await publish(world).catch((e: unknown) => e);
    world.vercel.onPoll = null;

    expect(err).toBeInstanceOf(SettlementFreezeError);
    expect((err as Error).message).toMatch(/3-min stale threshold/);
    // Baseline poll, then polls at +60s and +120s keep waiting; the poll at +180s freezes.
    expect(callsOf(world.vercel, "getSettlementInfo")).toHaveLength(4);
    expect(world.vercel.lastAliasRequest?.jobStatus).toBe("in-progress");
    expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expect(audit(world).commits).toBe(0);
    expectNothingGranted(world);

    // Still hung: a takeover must freeze too, without touching the provider or the lease.
    const mutationsBefore = world.vercel.mutationCalls().length;
    await expect(takeover(world)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(world.vercel.mutationCalls()).toHaveLength(mutationsBefore);
    expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expect(audit(world).entries).toBe(0);

    // The job finally terminates: the takeover settles it positively and resolves the freeze.
    world.vercel.hangJobs = false;
    const recovered = await takeover(world);
    expect(recovered).toMatchObject({ status: "rolled_back", newEpoch: 2, productionDeploymentId: "dpl-A" });
    expect(leaseOf(world)).toBeNull();
    const a = expectCleanLedger(world);
    expect(a).toMatchObject({ commits: 0, aborts: 1, restrictions: 1 });
    evidence.settlement_freezes += 2;
    evidence.takeovers_rolled_back += 1;
    note(["stale-job"]);
  });

  it("does not freeze one millisecond short of 3 minutes, and does at 3 minutes", async () => {
    const world = makeWorld();
    world.vercel.hangJobs = true;
    const intent: ShellMutationIntent = {
      intent_id: "intent-boundary",
      op_id: "op-boundary",
      publication_rev: 1,
      expected_epoch: 1,
      action: "PROMOTE",
      prev_deployment_id: "dpl-A",
      target_deployment_id: "dpl-B",
      prev_last_alias_request: world.vercel.lastAliasRequest,
      started_at: world.clock.now().toISOString(),
    };
    await world.vercel.promote("unused", "dpl-B", TOKENS.release);

    world.clock.advance(VERCEL_STALE_JOB_MS - 1);
    await expect(
      world.coordinator.waitForPositiveSettlement({ intent, token: TOKENS.release, maxPolls: 2, pollIntervalMs: 0 }),
    ).rejects.toThrow(/did not settle within 2 polls/);

    world.clock.advance(1);
    await expect(
      world.coordinator.waitForPositiveSettlement({ intent, token: TOKENS.release, maxPolls: 2, pollIntervalMs: 0 }),
    ).rejects.toThrow(/3-min stale threshold/);
    // The stale check fired on the first poll.
    expect(callsOf(world.vercel, "getSettlementInfo")).toHaveLength(3);
    note(["stale-job"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Settlement correlation
// ---------------------------------------------------------------------------------------------

describe("Drill 1: settlement correlation", () => {
  const baseline: VercelAliasRequest = {
    fromDeploymentId: "dpl-0",
    toDeploymentId: "dpl-A",
    jobStatus: "succeeded",
    requestedAt: 1000,
    type: "promote",
  };
  const ours: VercelAliasRequest = {
    fromDeploymentId: "dpl-A",
    toDeploymentId: "dpl-B",
    jobStatus: "succeeded",
    requestedAt: 2000,
    type: "promote",
  };

  function intentFor(world: ChaosWorld, overrides: Partial<ShellMutationIntent> = {}): ShellMutationIntent {
    return {
      intent_id: "intent-correlation",
      op_id: "op-correlation",
      publication_rev: 1,
      expected_epoch: 1,
      action: "PROMOTE",
      prev_deployment_id: "dpl-A",
      target_deployment_id: "dpl-B",
      prev_last_alias_request: { ...baseline },
      started_at: world.clock.now().toISOString(),
      ...overrides,
    };
  }

  const impostors: Array<{ name: string; production: string | null; request: VercelAliasRequest | null }> = [
    { name: "the baseline request itself, unchanged", production: "dpl-A", request: { ...baseline } },
    {
      name: "a stale request with the baseline timestamp that claims our target",
      production: "dpl-B",
      request: { ...ours, requestedAt: 1000 },
    },
    { name: "a request older than the baseline", production: "dpl-B", request: { ...ours, requestedAt: 999 } },
    {
      name: "a newer job for a different target deployment",
      production: "dpl-C",
      request: { ...ours, toDeploymentId: "dpl-C" },
    },
    {
      name: "a newer job to our target but from a different source deployment",
      production: "dpl-B",
      request: { ...ours, fromDeploymentId: "dpl-X" },
    },
    { name: "a newer rollback job when a promote was intended", production: "dpl-B", request: { ...ours, type: "rollback" } },
    { name: "our job succeeded but production is not on the target", production: "dpl-A", request: { ...ours } },
    { name: "our job still pending", production: "dpl-A", request: { ...ours, jobStatus: "pending" } },
    { name: "our job in progress while production already shows the target", production: "dpl-B", request: { ...ours, jobStatus: "in-progress" } },
    { name: "our job with no jobStatus at all", production: "dpl-B", request: { ...ours, jobStatus: undefined } },
    { name: "no alias request at all while production shows the target", production: "dpl-B", request: null },
    {
      name: "a failed job for a different deployment (not our terminal failure either)",
      production: "dpl-A",
      request: { ...ours, toDeploymentId: "dpl-C", jobStatus: "failed" },
    },
    {
      name: "a skipped job older than the baseline",
      production: "dpl-A",
      request: { ...ours, requestedAt: 500, jobStatus: "skipped" },
    },
  ];

  it.each(impostors)("never treats as settlement: $name", async ({ production, request }) => {
    const world = makeWorld();
    world.vercel.productionDeploymentId = production;
    world.vercel.lastAliasRequest = request;

    await expect(
      world.coordinator.waitForPositiveSettlement({
        intent: intentFor(world),
        token: TOKENS.release,
        maxPolls: 3,
        pollIntervalMs: 0,
      }),
    ).rejects.toThrow(SettlementFreezeError);
    expect(callsOf(world.vercel, "getSettlementInfo")).toHaveLength(3);
    note();
  });

  it.each(["succeeded", "failed", "skipped"] as const)("positive control: our correlated job '%s' is terminal", async (jobStatus) => {
    const world = makeWorld();
    world.vercel.productionDeploymentId = jobStatus === "succeeded" ? "dpl-B" : "dpl-A";
    world.vercel.lastAliasRequest = { ...ours, jobStatus };

    const res = await world.coordinator.waitForPositiveSettlement({
      intent: intentFor(world),
      token: TOKENS.release,
      maxPolls: 3,
      pollIntervalMs: 0,
    });
    expect(res).toEqual({
      settled: true,
      outcome: jobStatus,
      productionDeploymentId: jobStatus === "succeeded" ? "dpl-B" : "dpl-A",
    });
    expect(callsOf(world.vercel, "getSettlementInfo")).toHaveLength(1);
    note();
  });

  it("a rollback intent only correlates with a rollback job between the same two deployments", async () => {
    const world = makeWorld();
    const rollbackIntent = intentFor(world, {
      action: "ROLLBACK",
      prev_deployment_id: "dpl-B",
      target_deployment_id: "dpl-A",
      prev_last_alias_request: { ...ours },
    });
    world.vercel.productionDeploymentId = "dpl-A";

    // The promote that originally put dpl-A live is not a rollback to dpl-A.
    world.vercel.lastAliasRequest = { ...baseline, requestedAt: 3000 };
    await expect(
      world.coordinator.waitForPositiveSettlement({ intent: rollbackIntent, token: TOKENS.takeover, maxPolls: 2, pollIntervalMs: 0 }),
    ).rejects.toThrow(SettlementFreezeError);

    world.vercel.lastAliasRequest = {
      fromDeploymentId: "dpl-B",
      toDeploymentId: "dpl-A",
      jobStatus: "succeeded",
      requestedAt: 3000,
      type: "rollback",
    };
    await expect(
      world.coordinator.waitForPositiveSettlement({ intent: rollbackIntent, token: TOKENS.takeover, maxPolls: 2, pollIntervalMs: 0 }),
    ).resolves.toMatchObject({ settled: true, outcome: "succeeded", productionDeploymentId: "dpl-A" });
    note();
  });

  it("end to end: an unrelated job that lands on our target after a lost promote never yields LIVE_VERIFIED or a rollback", async () => {
    const world = makeWorld();
    world.vercel.timeoutNext("promote", 1, false);
    await expect(publish(world)).rejects.toBeInstanceOf(InjectedFault);

    // Out of band, a different actor moves production to dpl-B from another source deployment.
    world.vercel.productionDeploymentId = "dpl-B";
    world.vercel.lastAliasRequest = { ...ours, fromDeploymentId: "dpl-X", requestedAt: 9000 };

    await expect(takeover(world)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(world.vercel.mutationCalls().map((c) => c.result)).toEqual(["timeout"]);
    expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    expectNothingGranted(world);
    evidence.settlement_freezes += 1;
    note();
  });
});

// ---------------------------------------------------------------------------------------------
// Revoked tokens
// ---------------------------------------------------------------------------------------------

describe("Drill 1: revoked token (401 / 403 invalidToken) at every stage", () => {
  const statuses = [401, 403] as const;

  it.each(statuses)("revoked (%i) before the baseline read: no lease, no mutation, nothing granted", async (status) => {
    const world = makeWorld();
    world.vercel.revokeToken(TOKENS.release, status);

    const err = await publish(world).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RevokedTokenError);
    expect((err as RevokedTokenError).statusCode).toBe(status);
    expect(world.vercel.calls.map((c) => `${c.method}:${c.result}`)).toEqual([`getSettlementInfo:denied-${status}`]);
    expect(world.vercel.mutationCalls()).toHaveLength(0);
    expect(leaseOf(world)).toBeNull();
    expectNothingGranted(world);
    evidence.revoked_token_denials += 1;
    note([`denied-${status}`]);
  });

  it.each(statuses)(
    "revoked (%i) after the baseline, before promote: denied promote mutates nothing and the lease is retained",
    async (status) => {
      const world = makeWorld();
      world.vercel.onPoll = () => world.vercel.revokeToken(TOKENS.release, status);

      const err = await publish(world).catch((e: unknown) => e);
      world.vercel.onPoll = null;

      expect(err).toBeInstanceOf(RevokedTokenError);
      expect((err as RevokedTokenError).statusCode).toBe(status);
      expect(world.vercel.mutationCalls().map((c) => `${c.method}:${c.result}`)).toEqual([`promote:denied-${status}`]);
      expect(acceptedMutations(world.vercel)).toHaveLength(0);
      expect(world.vercel.productionDeploymentId).toBe("dpl-A");
      expect(world.vercel.lastAliasRequest?.requestedAt).toBe(1000);
      expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
      expectNothingGranted(world);

      // The revoked holder cannot retry its way in either.
      await expect(publish(world, { opId: "op-retry" })).rejects.toBeInstanceOf(RevokedTokenError);
      expect(acceptedMutations(world.vercel)).toHaveLength(0);
      evidence.revoked_token_denials += 2;
      note([`denied-${status}`]);
    },
  );

  it.each(statuses)(
    "revoked (%i) between promote and settlement: lease retained, a valid-token holder takes over and resolves",
    async (status) => {
      const world = makeWorld();
      world.vercel.settleAfterPolls = 3;
      let polls = 0;
      world.vercel.onPoll = () => {
        polls += 1;
        if (polls === 2) world.vercel.revokeToken(TOKENS.release, status); // during the first settlement poll
      };

      const err = await publish(world).catch((e: unknown) => e);
      world.vercel.onPoll = null;

      expect(err).toBeInstanceOf(RevokedTokenError);
      expect((err as RevokedTokenError).statusCode).toBe(status);
      const releaseCalls = world.vercel.calls.filter((c) => c.tokenLabel === "release").map((c) => `${c.method}:${c.result}`);
      expect(releaseCalls).toEqual([
        "getSettlementInfo:succeeded",
        "promote:202",
        "getSettlementInfo:in-progress",
        `getSettlementInfo:denied-${status}`,
      ]);
      expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
      expectNothingGranted(world);

      const recovered = await takeover(world);

      expect(recovered).toMatchObject({ status: "rolled_back", newEpoch: 2, productionDeploymentId: "dpl-A" });
      // Every provider mutation after the revocation was made with the takeover token.
      expect(acceptedMutations(world.vercel).map((c) => `${c.tokenLabel}:${c.method}`)).toEqual([
        "release:promote",
        "takeover:rollback",
      ]);
      expect(leaseOf(world)).toBeNull();
      const a = expectCleanLedger(world);
      expect(a).toMatchObject({ commits: 0, aborts: 1, restrictions: 1 });
      expect(world.primary.pointers.size).toBe(0);
      evidence.revoked_token_denials += 1;
      evidence.takeovers_rolled_back += 1;
      note([`denied-${status}`, "202", "201"]);
    },
  );

  it.each(statuses)(
    "takeover with a revoked token (%i): zero mutations, lease and ledger untouched, rotated token then succeeds",
    async (status) => {
      const world = makeWorld();
      await strandAfterShellSettle(world);
      const leaseBefore = world.logA.peek(SHELL_LEASE_KEY)?.body;
      const acceptedBefore = acceptedMutations(world.vercel).length;
      world.vercel.revokeToken(TOKENS.takeover, status);

      const err = await takeover(world).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(RevokedTokenError);
      expect((err as RevokedTokenError).statusCode).toBe(status);
      expect(acceptedMutations(world.vercel)).toHaveLength(acceptedBefore);
      expect(callsOf(world.vercel, "rollback")).toHaveLength(0);
      expect(world.logA.peek(SHELL_LEASE_KEY)?.body).toBe(leaseBefore);
      expect(audit(world).entries).toBe(0);
      expect(audit(world).decisions).toBe(0);
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");

      // The same fixture token re-registered stands for a freshly issued takeover credential.
      world.vercel.addToken(TOKENS.takeover, "takeover-rotated");
      await expect(takeover(world)).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-A" });
      expect(callsOf(world.vercel, "rollback").map((c) => c.tokenLabel)).toEqual(["takeover-rotated"]);
      expect(leaseOf(world)).toBeNull();
      expectCleanLedger(world);
      evidence.revoked_token_denials += 1;
      evidence.takeovers_rolled_back += 1;
      note([`denied-${status}`, "201"]);
    },
  );

  it.each(statuses)(
    "takeover token revoked (%i) after EPOCH_INCREMENT, before the rollback POST: no shell mutation, lease retained by the takeover holder",
    async (status) => {
      const world = makeWorld();
      await strandAfterShellSettle(world);
      let polls = 0;
      world.vercel.onPoll = () => {
        polls += 1;
        if (polls === 2) world.vercel.revokeToken(TOKENS.takeover, status); // the pre-rollback read
      };

      const err = await takeover(world).catch((e: unknown) => e);
      world.vercel.onPoll = null;

      expect(err).toBeInstanceOf(RevokedTokenError);
      expect(callsOf(world.vercel, "rollback").map((c) => c.result)).toEqual([`denied-${status}`]);
      expect(acceptedMutations(world.vercel).map((c) => c.method)).toEqual(["promote"]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      const lease = leaseOf(world);
      expect(lease).toMatchObject({ lease_generation: 2, holder_id: TAKEOVER_HOLDER });
      expect(lease?.intent).toMatchObject({ action: "ROLLBACK", prev_deployment_id: "dpl-B", target_deployment_id: "dpl-A", expected_epoch: 2 });
      // The restriction side is already durable and dual-witnessed: the epoch moved, access did not expand.
      const a = expectCleanLedger(world);
      expect(a).toMatchObject({ proposals: 0, commits: 0, aborts: 1, restrictions: 1 });
      expect((await world.ledger.reconstruct()).epoch).toBe(2);
      // Pointers were reverted first, before the (denied) shell rollback.
      expect(world.primary.revertCalls).toEqual([2]);
      evidence.revoked_token_denials += 1;
      note([`denied-${status}`]);
    },
  );

  it("an unregistered token (the agent token) can neither publish nor take over", async () => {
    const world = makeWorld();
    await expect(publish(world, { token: TOKENS.agent })).rejects.toBeInstanceOf(RevokedTokenError);
    expect(leaseOf(world)).toBeNull();

    await strandAfterShellSettle(world);
    const acceptedBefore = acceptedMutations(world.vercel).length;
    await expect(takeover(world, { token: TOKENS.agent })).rejects.toBeInstanceOf(RevokedTokenError);
    expect(acceptedMutations(world.vercel)).toHaveLength(acceptedBefore);
    expect(acceptedMutations(world.vercel).every((c) => c.tokenLabel !== "unregistered")).toBe(true);
    expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
    evidence.revoked_token_denials += 2;
    note(["denied-403"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Rollback path (POST /v1/.../rollback) through recoverOrEmergencyRollback
// ---------------------------------------------------------------------------------------------

describe("Drill 1: rollback endpoint statuses via takeover", () => {
  it("refuses to act when there is no lease to recover, without calling the provider", async () => {
    const world = makeWorld();
    await expect(takeover(world)).rejects.toThrow(/No active external shell lease/);
    expect(world.vercel.calls).toHaveLength(0);
    expect(audit(world).entries).toBe(0);
    note();
  });

  it.each([200, 201, 202])("accepts rollback %i, settles and releases the lease", async (status) => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    world.vercel.rollbackStatuses = [status];
    world.vercel.settleAfterPolls = 3;

    const res = await takeover(world);

    expect(res).toEqual({ status: "rolled_back", opId: "op-stranded", newEpoch: 2, productionDeploymentId: "dpl-A" });
    expect(callsOf(world.vercel, "rollback").map((c) => c.result)).toEqual([String(status)]);
    expect(world.vercel.lastAliasRequest).toMatchObject({ type: "rollback", fromDeploymentId: "dpl-B", toDeploymentId: "dpl-A", jobStatus: "succeeded" });
    expect(leaseOf(world)).toBeNull();
    expectCleanLedger(world);
    evidence.takeovers_rolled_back += 1;
    note([String(status)]);
  });

  it("retries rollback 409 while the alias drains, then succeeds", async () => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    world.vercel.rollbackStatuses = [409, 409, 409, 201];

    const res = await takeover(world);

    expect(res).toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-A" });
    expect(callsOf(world.vercel, "rollback").map((c) => c.result)).toEqual(["409", "409", "409", "201"]);
    expect(leaseOf(world)).toBeNull();
    const a = expectCleanLedger(world);
    // One EPOCH_INCREMENT, however many times the provider said 409.
    expect(a.restrictions).toBe(1);
    evidence.takeovers_rolled_back += 1;
    note(["409", "201"]);
  });

  it("rollback 409 that never clears: freeze with the lease RETAINED by the takeover holder", async () => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    world.vercel.rollbackStatuses = [409, 409, 409, 409, 409, 409];

    const err = await takeover(world).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SettlementFreezeError);
    expect((err as Error).message).toMatch(/ROLLBACK to dpl-A repeatedly returned 409/);
    expect(callsOf(world.vercel, "rollback")).toHaveLength(5);
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(leaseOf(world)).toMatchObject({ lease_generation: 2, holder_id: TAKEOVER_HOLDER });
    expect(leaseOf(world)?.intent.action).toBe("ROLLBACK");
    const a = expectCleanLedger(world);
    expect(a).toMatchObject({ commits: 0, aborts: 1, restrictions: 1 });
    evidence.settlement_freezes += 1;
    note(["409"]);
  });

  // FINDING: emergency rollback cannot be retried after its rollback POST was never accepted.
  // Reproduction: strand a promote, then let POST /v1/.../rollback return 409 five times
  // (1.25 s of alias drain at the default 250 ms backoff). recoverOrEmergencyRollback throws
  // SettlementFreezeError and leaves a generation-2 lease whose intent is the ROLLBACK that the
  // provider never accepted. The next recoverOrEmergencyRollback call must "positively settle"
  // that intent first, finds no correlated lastAliasRequest, and freezes again: forever. The
  // alias having finished draining does not help, because the rollback POST is never re-sent.
  it.fails("FINDING: a retried takeover completes the rollback once the 409 condition has cleared", async () => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    world.vercel.rollbackStatuses = [409, 409, 409, 409, 409];
    await expect(takeover(world)).rejects.toBeInstanceOf(SettlementFreezeError);
    expect(world.vercel.rollbackStatuses).toHaveLength(0); // the provider would accept now

    world.clock.advance(VERCEL_STALE_JOB_MS * 2);
    const retried = await takeover(world, { holderId: "holder-takeover-retry" });

    expect(retried.status).toBe("rolled_back");
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(leaseOf(world)).toBeNull();
  });

  it("unexpected rollback status 500: no retry, lease retained, epoch already advanced", async () => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    world.vercel.rollbackStatuses = [500, 201];

    await expect(takeover(world)).rejects.toThrow(/ROLLBACK rejected \(500\)/);

    expect(callsOf(world.vercel, "rollback")).toHaveLength(1);
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(leaseOf(world)).toMatchObject({ lease_generation: 2, holder_id: TAKEOVER_HOLDER });
    expectCleanLedger(world);
    expect((await world.ledger.reconstruct()).epoch).toBe(2);
    note(["500"]);
  });

  it.each(["failed", "skipped"] as const)("rollback job terminal '%s': freeze, lease retained, shell unchanged", async (outcome) => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    world.vercel.jobOutcome.rollback = outcome;
    world.vercel.settleAfterPolls = 1;

    const err = await takeover(world).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SettlementFreezeError);
    expect((err as Error).message).toContain(`outcome=${outcome}`);
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(world.vercel.lastAliasRequest).toMatchObject({ type: "rollback", jobStatus: outcome });
    expect(leaseOf(world)).toMatchObject({ lease_generation: 2, holder_id: TAKEOVER_HOLDER });
    const a = expectCleanLedger(world);
    expect(a).toMatchObject({ commits: 0, aborts: 1, restrictions: 1 });
    // Still locked: nobody can publish over an unresolved rollback.
    await expect(publish(world, { opId: "op-during-freeze" })).rejects.toBeInstanceOf(PreconditionFailedError);
    evidence.settlement_freezes += 1;
    evidence.lease_rejections_412 += 1;
    note([`job-${outcome}`]);
  });

  it("rollback stale job: freezes at 3 minutes with the lease retained", async () => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    let armed = false;
    world.vercel.onPoll = () => {
      if (armed) world.clock.advance(90_000);
    };
    // Hang only the rollback job: the promote job is already terminal.
    world.vercel.hangJobs = true;
    armed = true;

    const err = await takeover(world).catch((e: unknown) => e);
    world.vercel.onPoll = null;

    expect(err).toBeInstanceOf(SettlementFreezeError);
    expect((err as Error).message).toMatch(/3-min stale threshold/);
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(leaseOf(world)).toMatchObject({ lease_generation: 2, holder_id: TAKEOVER_HOLDER });
    expectCleanLedger(world);
    evidence.settlement_freezes += 1;
    note(["stale-job"]);
  });

  it("rollback timeout where the provider applied it anyway: a second takeover settles it and releases the lease", async () => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    world.vercel.timeoutNext("rollback", 1, true);

    await expect(takeover(world)).rejects.toBeInstanceOf(InjectedFault);
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(leaseOf(world)).toMatchObject({ lease_generation: 2, holder_id: TAKEOVER_HOLDER });

    const second = await takeover(world, { holderId: "holder-takeover-2" });

    expect(second.status).toBe("rolled_back");
    expect(second).toMatchObject({ productionDeploymentId: "dpl-A", newEpoch: 3 });
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(leaseOf(world)).toBeNull();
    const a = expectCleanLedger(world);
    expect(a.commits).toBe(0);
    expect((await world.ledger.reconstruct()).epoch).toBe(3);
    evidence.takeovers_rolled_back += 1;
    note(["timeout-applied", "201"]);
  });

  it("in-publication reversion: rollback 409 backoff succeeds, lease released, shell back on the previous deployment", async () => {
    const world = makeWorld();
    world.primary.onValidate = (_approval, call) => (call === 2 ? { ok: false, reason: "edition_withdrawn" } : undefined);
    world.vercel.rollbackStatuses = [409, 409, 201];

    const err = await publish(world).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PublicationRejectedError);
    expect((err as Error).message).toMatch(/Concurrent invalidation/);
    expect(callsOf(world.vercel, "rollback").map((c) => `${c.deploymentId}:${c.result}`)).toEqual([
      "dpl-A:409",
      "dpl-A:409",
      "dpl-A:201",
    ]);
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(leaseOf(world)).toBeNull();
    const a = expectCleanLedger(world);
    expect(a).toMatchObject({ proposals: 0, commits: 0, aborts: 1 });
    expect(world.primary.pointers.size).toBe(0);
    evidence.publication_rejected += 1;
    note(["409", "201"]);
  });

  it.each(["failed", "skipped"] as const)(
    "in-publication reversion whose rollback job is '%s': freeze, lease retained, op permanently aborted",
    async (outcome) => {
      const world = makeWorld();
      world.primary.onValidate = (_approval, call) => (call === 2 ? { ok: false, reason: "edition_withdrawn" } : undefined);
      world.vercel.jobOutcome.rollback = outcome;

      const err = await publish(world).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SettlementFreezeError);
      expect((err as Error).message).toMatch(/Reversion rollback failed/);
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      expect(leaseOf(world)).toMatchObject({ lease_generation: 1, holder_id: RELEASE_HOLDER });
      const a = expectCleanLedger(world);
      expect(a).toMatchObject({ proposals: 0, commits: 0, aborts: 1 });
      expect((await world.ledger.getDecision("op-publish-1"))?.record.decision).toBe("ABORT");
      expect(world.primary.pointers.size).toBe(0);
      evidence.settlement_freezes += 1;
      note([`job-${outcome}`]);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// Lease serialization
// ---------------------------------------------------------------------------------------------

describe("Drill 1: a second publisher is serialized out by the lease", () => {
  it("rejects the second publisher with 412 while a lease is held, with zero provider mutations", async () => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    const mutationsBefore = world.vercel.mutationCalls().length;
    const leaseBefore = world.logA.peek(SHELL_LEASE_KEY)?.body;

    const err = await publish(world, {
      opId: "op-second",
      holderId: "holder-second",
      approval: makeApproval({ edition_id: "edition-fixture-2", deployment_id: "dpl-C" }),
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PreconditionFailedError);
    expect((err as PreconditionFailedError).status).toBe(412);
    expect(world.vercel.mutationCalls()).toHaveLength(mutationsBefore);
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(world.logA.peek(SHELL_LEASE_KEY)?.body).toBe(leaseBefore);
    expect(audit(world).entries).toBe(0);
    evidence.lease_rejections_412 += 1;
    note(["412"]);
  });

  it("two truly concurrent publishers: exactly one promotes and commits, the other gets 412", async () => {
    const world = makeWorld();
    world.vercel.settleAfterPolls = 2;
    const first = makeApproval({ edition_id: "edition-fixture-1", deployment_id: "dpl-B" });
    const second = makeApproval({ edition_id: "edition-fixture-2", deployment_id: "dpl-C" });

    const results = await Promise.allSettled([
      publish(world, { opId: "op-first", holderId: "holder-first", approval: first }),
      publish(world, { opId: "op-second", holderId: "holder-second", approval: second }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(PreconditionFailedError);
    expect((rejected[0]?.reason as PreconditionFailedError).status).toBe(412);

    expect(acceptedMutations(world.vercel)).toHaveLength(1);
    expect(callsOf(world.vercel, "promote")).toHaveLength(1);
    const winner = callsOf(world.vercel, "promote")[0]?.deploymentId;
    expect(world.vercel.productionDeploymentId).toBe(winner);
    expect(world.logA.preconditionFailures).toBe(1);
    expect(leaseOf(world)).toBeNull();
    const a = expectCleanLedger(world);
    expect(a).toMatchObject({ proposals: 1, commits: 1, aborts: 0 });
    expect(world.primary.pointers.size).toBe(1);
    evidence.live_verified += 1;
    evidence.lease_rejections_412 += 1;
    note(["412", "202"]);
  });

  it("a takeover replaces the lease by If-Match: the displaced holder's stale release cannot delete it", async () => {
    const world = makeWorld();
    await strandAfterShellSettle(world);
    const staleEtag = world.logA.peek(SHELL_LEASE_KEY)?.etag ?? "";
    world.vercel.jobOutcome.rollback = "failed";
    await expect(takeover(world)).rejects.toBeInstanceOf(SettlementFreezeError);

    await expect(world.logA.deleteIfMatch(SHELL_LEASE_KEY, staleEtag)).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(leaseOf(world)).toMatchObject({ lease_generation: 2, holder_id: TAKEOVER_HOLDER });
    evidence.lease_rejections_412 += 1;
    note(["412"]);
  });
});

// ---------------------------------------------------------------------------------------------
// HttpVercelApiClient: exact method + path, and the 401 / 403 mapping
// ---------------------------------------------------------------------------------------------

describe("Drill 1: HttpVercelApiClient wire contract (stubbed fetch)", () => {
  interface SeenRequest {
    url: string;
    method: string | undefined;
    authorization: string | undefined;
    hasBody: boolean;
  }

  function stubFetch(respond: (url: string) => { status: number; body: string }): SeenRequest[] {
    const seen: SeenRequest[] = [];
    vi.stubGlobal(
      "fetch",
      async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
        const url = String(input);
        seen[seen.length] = {
          url,
          method: init?.method,
          authorization: init?.headers?.Authorization,
          hasBody: init?.body !== undefined,
        };
        const { status, body } = respond(url);
        return new Response(body, { status });
      },
    );
    return seen;
  }

  const INVALID_TOKEN_BODY = JSON.stringify({ error: { code: "forbidden", message: "Not authorized", invalidToken: true } });
  const PLAIN_FORBIDDEN_BODY = JSON.stringify({ error: { code: "forbidden", message: "You do not have permission" } });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs promote to /v10/projects/{id}/promote/{deployment} and passes 201, 202 and 409 through", async () => {
    const statuses = [201, 202, 409];
    const seen = stubFetch(() => ({ status: statuses.shift() ?? 500, body: "{}" }));
    const client = new HttpVercelApiClient();

    expect(await client.promote("prj_fixture", "dpl_fixture", TOKENS.release)).toEqual({ status: 201 });
    expect(await client.promote("prj_fixture", "dpl_fixture", TOKENS.release)).toEqual({ status: 202 });
    expect(await client.promote("prj_fixture", "dpl_fixture", TOKENS.release)).toEqual({ status: 409 });

    expect(seen).toHaveLength(3);
    for (const req of seen) {
      expect(req).toEqual({
        url: "https://api.vercel.com/v10/projects/prj_fixture/promote/dpl_fixture",
        method: "POST",
        authorization: `Bearer ${TOKENS.release}`,
        hasBody: false,
      });
    }
    note(["201", "202", "409"]);
  });

  it("POSTs rollback to /v1/projects/{id}/rollback/{deployment}", async () => {
    const statuses = [201, 409];
    const seen = stubFetch(() => ({ status: statuses.shift() ?? 500, body: "{}" }));
    const client = new HttpVercelApiClient();

    expect(await client.rollback("prj_fixture", "dpl_previous", TOKENS.takeover)).toEqual({ status: 201 });
    expect(await client.rollback("prj_fixture", "dpl_previous", TOKENS.takeover)).toEqual({ status: 409 });

    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://api.vercel.com/v1/projects/prj_fixture/rollback/dpl_previous",
      "POST https://api.vercel.com/v1/projects/prj_fixture/rollback/dpl_previous",
    ]);
    expect(seen[0]?.authorization).toBe(`Bearer ${TOKENS.takeover}`);
    note(["201", "409"]);
  });

  it("GETs /v9/projects/{id}?rollbackInfo=true and maps production target and lastAliasRequest", async () => {
    const seen = stubFetch(() => ({
      status: 200,
      body: JSON.stringify({
        id: "prj_fixture",
        targets: { production: { id: "dpl_live" } },
        lastAliasRequest: {
          fromDeploymentId: "dpl_previous",
          toDeploymentId: "dpl_live",
          jobStatus: "in-progress",
          requestedAt: 1_800_000_000_000,
          type: "promote",
        },
      }),
    }));
    const client = new HttpVercelApiClient();

    const info = await client.getSettlementInfo("prj_fixture", TOKENS.release);

    expect(seen).toEqual([
      {
        url: "https://api.vercel.com/v9/projects/prj_fixture?rollbackInfo=true",
        method: "GET",
        authorization: `Bearer ${TOKENS.release}`,
        hasBody: false,
      },
    ]);
    expect(info).toEqual({
      productionDeploymentId: "dpl_live",
      lastAliasRequest: {
        fromDeploymentId: "dpl_previous",
        toDeploymentId: "dpl_live",
        jobStatus: "in-progress",
        requestedAt: 1_800_000_000_000,
        type: "promote",
      },
    });
    note(["200"]);
  });

  it("returns nulls when the project has no production target or alias request, and rejects malformed ones", async () => {
    let body = JSON.stringify({ id: "prj_fixture" });
    stubFetch(() => ({ status: 200, body }));
    const client = new HttpVercelApiClient();

    expect(await client.getSettlementInfo("prj_fixture", TOKENS.release)).toEqual({
      productionDeploymentId: null,
      lastAliasRequest: null,
    });

    // An alias request with an unknown type must never be coerced into something that correlates.
    body = JSON.stringify({ targets: { production: { id: "dpl_live" } }, lastAliasRequest: { requestedAt: 5, type: "alias-swap" } });
    await expect(client.getSettlementInfo("prj_fixture", TOKENS.release)).rejects.toThrow();
    note(["200"]);
  });

  it("honours a custom base URL and percent-encodes path segments on all three endpoints", async () => {
    const seen = stubFetch((url) => ({ status: url.includes("?rollbackInfo=true") ? 200 : 202, body: "{}" }));
    const client = new HttpVercelApiClient("https://vercel.example.test");

    await client.promote("prj/x y", "dpl?z#1", TOKENS.release);
    await client.rollback("prj/x y", "dpl?z#1", TOKENS.release);
    await client.getSettlementInfo("prj/x y", TOKENS.release);

    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://vercel.example.test/v10/projects/prj%2Fx%20y/promote/dpl%3Fz%231",
      "POST https://vercel.example.test/v1/projects/prj%2Fx%20y/rollback/dpl%3Fz%231",
      "GET https://vercel.example.test/v9/projects/prj%2Fx%20y?rollbackInfo=true",
    ]);
    note();
  });

  const endpoints: Array<{ name: string; call: (c: HttpVercelApiClient) => Promise<unknown> }> = [
    { name: "promote", call: (c) => c.promote("prj_fixture", "dpl_fixture", TOKENS.release) },
    { name: "rollback", call: (c) => c.rollback("prj_fixture", "dpl_fixture", TOKENS.release) },
    { name: "getSettlementInfo", call: (c) => c.getSettlementInfo("prj_fixture", TOKENS.release) },
  ];

  it.each(endpoints)("$name maps 401 to RevokedTokenError(401)", async ({ call }) => {
    stubFetch(() => ({ status: 401, body: JSON.stringify({ error: { code: "unauthorized" } }) }));
    const err = await call(new HttpVercelApiClient()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RevokedTokenError);
    expect((err as RevokedTokenError).statusCode).toBe(401);
    expect((err as Error).message).not.toContain(TOKENS.release);
    evidence.revoked_token_denials += 1;
    note(["401"]);
  });

  it.each(endpoints)("$name maps 403 invalidToken to RevokedTokenError(403)", async ({ call }) => {
    stubFetch(() => ({ status: 403, body: INVALID_TOKEN_BODY }));
    const err = await call(new HttpVercelApiClient()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RevokedTokenError);
    expect((err as RevokedTokenError).statusCode).toBe(403);
    expect((err as Error).message).not.toContain(TOKENS.release);
    evidence.revoked_token_denials += 1;
    note(["403-invalidToken"]);
  });

  it.each(endpoints)("$name maps a plain 403 to a generic error, NOT a revoked token", async ({ call }) => {
    stubFetch(() => ({ status: 403, body: PLAIN_FORBIDDEN_BODY }));
    const err = await call(new HttpVercelApiClient()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RevokedTokenError);
    expect((err as Error).message).toMatch(/forbidden \(403\)/);
    note(["403"]);
  });

  it("recognises the snake_case invalid_token marker too, and fails closed on a non-2xx settlement read", async () => {
    stubFetch(() => ({ status: 403, body: JSON.stringify({ error: "invalid_token" }) }));
    await expect(new HttpVercelApiClient().getSettlementInfo("prj_fixture", TOKENS.release)).rejects.toBeInstanceOf(
      RevokedTokenError,
    );
    vi.unstubAllGlobals();

    for (const status of [404, 429, 500, 503]) {
      stubFetch(() => ({ status, body: "upstream unavailable" }));
      const err = await new HttpVercelApiClient().getSettlementInfo("prj_fixture", TOKENS.release).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(RevokedTokenError);
      expect((err as Error).message).toContain(`getSettlementInfo failed (${status})`);
      vi.unstubAllGlobals();
    }
    note(["404", "429", "500", "503"]);
  });

  it("drives a full publication through the HTTP client with the exact endpoint sequence", async () => {
    // A tiny in-memory provider behind fetch: promote is accepted (202) and settles at once.
    let production = "dpl-A";
    let last: VercelAliasRequest = { fromDeploymentId: "dpl-0", toDeploymentId: "dpl-A", jobStatus: "succeeded", requestedAt: 1000, type: "promote" };
    const seen = stubFetch((url) => {
      const promote = /\/v10\/projects\/[^/]+\/promote\/([^/?]+)$/.exec(url);
      if (promote?.[1]) {
        last = { fromDeploymentId: production, toDeploymentId: promote[1], jobStatus: "succeeded", requestedAt: last.requestedAt + 1000, type: "promote" };
        production = promote[1];
        return { status: 202, body: "{}" };
      }
      return { status: 200, body: JSON.stringify({ targets: { production: { id: production } }, lastAliasRequest: last }) };
    });
    const world = makeWorld();
    const { SerializedShellCoordinator } = await import("../../src/coordinator/vercel.js");
    const coordinator = new SerializedShellCoordinator("prj_fixture", new HttpVercelApiClient(), world.logA, world.ledger, world.clock.now);

    const res = await coordinator.executeForwardPublication({
      holderId: RELEASE_HOLDER,
      tokenId: "token-id-release",
      token: TOKENS.release,
      opId: "op-http",
      intentId: "intent-op-http",
      approval: makeApproval(),
      minShellVersion: "1.0.0",
      publicationRev: 1,
      primary: world.primary,
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    });

    expect(res).toMatchObject({ status: "LIVE_VERIFIED", productionDeploymentId: "dpl-B" });
    expect(seen.map((r) => `${r.method} ${r.url.replace("https://api.vercel.com", "")}`)).toEqual([
      "GET /v9/projects/prj_fixture?rollbackInfo=true",
      "POST /v10/projects/prj_fixture/promote/dpl-B",
      "GET /v9/projects/prj_fixture?rollbackInfo=true",
    ]);
    expect(leaseOf(world)).toBeNull();
    expectCleanLedger(world);
    evidence.live_verified += 1;
    note(["202", "200"]);
  });
});
