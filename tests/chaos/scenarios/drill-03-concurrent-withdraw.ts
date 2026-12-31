/** Drill 3. A separate ledger handle withdraws the edition during publication.
 * Replay must keep it blocked. Once committed, the pointer must still activate
 * under the lease, even though playback stays denied.
 */
import { describe, expect, it } from "vitest";
import { type ApprovalEnvelope, ExternalShellLeaseSchema } from "../../../src/contract/jan-v1-contract.js";
import { type PrimaryPublicationAdapter, SHELL_LEASE_KEY, SerializedShellCoordinator,
  type VercelApiClient } from "../../../src/coordinator/vercel.js";
import { type ConditionalObjectStore, RecoveryFailClosedError, TwoPhaseLedger,
  type WitnessStore, decisionKey, sha256Hex } from "../../../src/ledger/wal.js";
import { type ChaosWorld, PROJECT_ID, type StoreFactory, type StoreOp, TOKENS, auditLedger, auditViolations,
  drillEvidence, grant, makeApproval, makeWorld, pointerPayload, readDecisions, readLog, resolvePlay,
  seededRandom, stateDigest, decisionRecord, keepCapabilities, peekHeldLease } from "../support/index.js";

export function defineDrill03(stores: StoreFactory): void {
  const EDITION = "edition-fixture-1";
  const OP = "op-pub-1";
  const INTENT = "intent-pub-1";
  const ALL_OPS: StoreOp[] = ["get", "list", "putIfAbsent", "putIfMatch", "deleteIfMatch"];

  const evidence: Record<string, unknown> = {};

  drillEvidence("drill-03-concurrent-withdraw", () => evidence, [
    "concurrent withdrawal against real R2 and B2 on staging",
    "real primary database activation and approval consumption",
  ]);

  const newWorld = (options: Parameters<typeof makeWorld>[0] = {}) => makeWorld({ ...options, stores });

  type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

  function settle<T>(p: Promise<T>): Promise<Settled<T>> {
    return p.then(value => ({ ok: true, value }), (error: unknown) => ({ ok: false, error }));
  }

  function errorName(s: Settled<unknown>): string | null {
    return s.ok ? null : s.error instanceof Error ? s.error.name : "unknown";
  }

  async function eventLoopTurns(n: number): Promise<void> {
    for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  type Fire = () => Promise<void>;
  interface Hooks {
    afterValidate?: (call: number) => Promise<void>;
    afterPut?: (key: string, body: string) => Promise<void>;
    afterWitnessCommit?: (index: number) => Promise<void>;
    afterPromote?: Fire;
    beforeActivate?: Fire;
    afterActivate?: Fire;
  }

  // Only the publisher pauses. The withdrawing process uses the original stores.
  function makeRig(options: Parameters<typeof makeWorld>[0] = {}) {
    const world = newWorld(options), hooks: Hooks = {};
    const { logA, witness } = world;
    const store: ConditionalObjectStore = {
      get: key => logA.get(key),
      list: prefix => logA.list(prefix),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
      async putIfAbsent(key, body) {
        const stored = await logA.putIfAbsent(key, body);
        await hooks.afterPut?.(key, body);
        return stored;
      },
      async putIfMatch(key, body, etag) {
        const stored = await logA.putIfMatch(key, body, etag);
        await hooks.afterPut?.(key, body);
        return stored;
      },
    };
    keepCapabilities(store, logA);
    let commits = 0;
    async function afterCommit<T>(work: Promise<T>) {
      const result = await work;
      await hooks.afterWitnessCommit?.(++commits);
      return result;
    }
    const hooked: WitnessStore = {
      getHead: signal => witness.getHead(signal),
      commitHead: (head, verified) => afterCommit(witness.commitHead(head, verified)),
    };
    keepCapabilities(hooked, witness, (name, _, call) => name === "commitBatch" ? afterCommit(Promise.resolve(call())) : call());
    const ledger = new TwoPhaseLedger(store, hooked, {
      now: world.clock.now,
      cipher: world.cipher,
      primaryHook: options.withPrimaryHook === false ? undefined : world.primary,
    });
    const vercel: VercelApiClient = {
      promote: async (projectId, deploymentId, token) => {
        const res = await world.vercel.promote(projectId, deploymentId, token);
        await hooks.afterPromote?.();
        return res;
      },
      rollback: (projectId, deploymentId, token) => world.vercel.rollback(projectId, deploymentId, token),
      getSettlementInfo: (projectId, token) => world.vercel.getSettlementInfo(projectId, token),
    };
    let validateCalls = 0;
    const heldAtActivation: boolean[] = [];
    const activatedAtRelease: boolean[] = [];
    world.logA.inject({
      op: "putIfMatch",
      times: Infinity,
      match: (key, body) => {
        if (key === SHELL_LEASE_KEY && (JSON.parse(body!) as { state?: string }).state === "released") {
          activatedAtRelease.push(activated(world));
        }
        return false;
      },
    });
    const primary: PrimaryPublicationAdapter = {
      validatePreconditions: async (approval) => {
        const result = await world.primary.validatePreconditions(approval);
        validateCalls += 1;
        await hooks.afterValidate?.(validateCalls);
        return result;
      },
      activatePointerAndConsumeApproval: async (params) => {
        expect((await witnessedCommit(world)).reason).toBe("witnessed");
        heldAtActivation.push((await peekHeldLease(world.logA)) !== null);
        await hooks.beforeActivate?.();
        await world.primary.activatePointerAndConsumeApproval(params);
        await hooks.afterActivate?.();
      },
      isPointerActivatedAndApprovalConsumed: (approvalId) => world.primary.isPointerActivatedAndApprovalConsumed(approvalId),
      revertEditionPointersBeforeShellRollback: (newEpoch) => world.primary.revertEditionPointersBeforeShellRollback(newEpoch),
    };
    const coordinator = new SerializedShellCoordinator(PROJECT_ID, vercel, store, ledger, world.clock.now);
    return { world, hooks, coordinator, primary, heldAtActivation, activatedAtRelease };
  }

  type Rig = ReturnType<typeof makeRig>;

  function publish(coordinator: SerializedShellCoordinator, primary: PrimaryPublicationAdapter,
    approval: ApprovalEnvelope, ids = { opId: OP, intentId: INTENT }) {
    return coordinator.executeForwardPublication({
      holderId: "publisher-1", tokenId: "release", token: TOKENS.release, ...ids,
      approval, minShellVersion: "1.0.0", publicationRev: 1, primary, pollIntervalMs: 0, retryBackoffMs: 0,
    });
  }

  let withdrawCounter = 0;
  async function withdraw(world: ChaosWorld, options: { witnessBlip?: boolean; opId?: string } = {}) {
    const id = options.opId ?? `op-withdraw-${++withdrawCounter}`;
    if (options.witnessBlip) world.witness.failNextCommits(1);
    const result = await world.newLedger().recordRestriction({
      epoch: 1, op_id: id, op_type: "WITHDRAW_EDITION", payload: { edition_id: EDITION },
    });
    if (options.witnessBlip) world.witness.failNextCommits(0);
    return result;
  }

  function takeover(world: ChaosWorld) {
    const coordinator = new SerializedShellCoordinator(PROJECT_ID, world.vercel, world.logA, world.newLedger(), world.clock.now);
    return coordinator.recoverOrEmergencyRollback({
      newHolderId: "takeover-1", newTokenId: "takeover", newToken: TOKENS.takeover,
      rollbackTargetDeploymentId: "dpl-A", rollbackTargetShellVersion: "1.0.0", primaryDbRecovered: true,
      primary: world.primary, activeEditionMinShellVersions: ["1.0.0"], pollIntervalMs: 0, retryBackoffMs: 0,
    });
  }

  async function leaseOf(world: ChaosWorld) {
    const raw = await peekHeldLease(world.logA);
    return raw ? ExternalShellLeaseSchema.parse(JSON.parse(raw.body)) : null;
  }

  const auditWorld = (world: ChaosWorld) => world.witness.peekHead().then(head => auditLedger(world.logA, head));
  const restricted = { ok: false, reason: "edition_withdrawn" };
  const denied = { allowed: false, reason: "withdrawn_edition" };
  const scan = (state: Parameters<typeof resolvePlay>[0]) => resolvePlay(state, { editionId: EDITION });
  async function playable(world: ChaosWorld): Promise<boolean> {
    const state = await settle(world.newLedger().reconstruct());
    if (!state.ok) {
      expect(state.error).toBeInstanceOf(RecoveryFailClosedError);
      return false;
    }
    return scan(state.value).allowed;
  }

  /**
   * Independent check over the raw bytes: the COMMIT mutex, exactly one sequenced COMMIT bound to
   * those bytes and to its PROPOSE, an intact chain, and Witness B at or past it.
   */
  async function witnessedCommit(world: ChaosWorld): Promise<{ ok: boolean; reason: string }> {
    const no = (reason: string) => ({ ok: false, reason });
    const mutex = await world.logA.peek(decisionKey(OP));
    if (!mutex) return no("no decision mutex");
    if (decisionRecord(mutex.body).decision !== "COMMIT") return no("decision is not COMMIT");
    const log = await readLog(world.logA);
    const commits = log.filter((e) => e.kind === "COMMIT" && e.op_id === OP);
    if (commits.length !== 1) return no(`${commits.length} sequenced COMMIT entries`);
    const commit = commits[0]!;
    if (commit.decision_hash !== sha256Hex(mutex.body)) return no("decision_hash does not match the mutex bytes");
    const prop = log.find((e) => e.kind === "PROPOSE" && e.op_id === OP);
    if (!prop || commit.ref_seq !== prop.seq) return no("COMMIT does not reference the PROPOSE");
    const head = await world.witness.peekHead();
    const chain = (await auditLedger(world.logA, head)).chainViolations;
    if (chain.length > 0) return no(chain.join("; "));
    if (!head || commit.seq > head.seq) return no("COMMIT is not witnessed");
    return { ok: true, reason: "witnessed" };
  }

  function activated(world: ChaosWorld): boolean {
    const approvalId = world.primary.pointers.get(EDITION)?.approvalId;
    return approvalId !== undefined && world.primary.consumedApprovals.has(approvalId);
  }

  async function assertLeaseRetainedWhileOutstanding(world: ChaosWorld, label: string) {
    if ((await readDecisions(world.logA)).get(OP)?.record.decision !== "COMMIT") return;
    if ((await witnessedCommit(world)).ok && activated(world)) return;
    expect(await leaseOf(world), `${label}: lease retained while the COMMIT is outstanding`).not.toBeNull();
    expect(world.vercel.productionDeploymentId, `${label}: shell not rolled back`).toBe("dpl-B");
  }

  /** Models the primary activation worker. It refuses anything but a witnessed COMMIT. */
  async function driveActivation(world: ChaosWorld): Promise<void> {
    const commit = await witnessedCommit(world);
    if (!commit.ok) throw new Error(`refusing to activate ${OP}: ${commit.reason}`);
    const p = await world.newLedger().getProposalPayload(OP);
    if (!p) throw new Error("no proposal payload");
    await world.primary.activatePointerAndConsumeApproval({
      editionId: String(p.edition_id),
      bundleSha256: String(p.bundle_sha256),
      minShellVersion: String(p.min_shell_version),
      publicationRev: Number(p.publication_rev),
      releaseEpoch: Number(p.release_epoch),
      approvalId: String(p.approval_id),
    });
    expect(activated(world), "activation and approval consumption took effect").toBe(true);
  }

  async function resolveLease(world: ChaosWorld, label: string): Promise<string[]> {
    const statuses: string[] = [];
    for (let attempt = 0; attempt < 6 && (await peekHeldLease(world.logA)); attempt++) {
      const r = await takeover(world);
      statuses.push(r.status);
      expect(await playable(world), `${label}: never playable during takeover`).toBe(false);
      await assertLeaseRetainedWhileOutstanding(world, `${label} takeover #${attempt + 1}`);
      if (r.status === "blocked_pending_primary_activation") await driveActivation(world);
    }
    expect(await leaseOf(world), `${label}: lease released`).toBeNull();
    return statuses;
  }

  async function assertReleaseFollowsActivation(rig: Rig, label: string): Promise<void> {
    expect(rig.heldAtActivation, `${label}: lease held when activation starts`).not.toContain(false);
    if ((await readDecisions(rig.world.logA)).get(OP)?.record.decision !== "COMMIT") return;
    expect(rig.activatedAtRelease.length, `${label}: the lease was released`).toBeGreaterThan(0);
    expect(rig.activatedAtRelease, `${label}: released only after activation`).not.toContain(false);
  }

  async function assertRetryRefused(world: ChaosWorld): Promise<void> {
    await expect(world.primary.validatePreconditions(makeApproval())).resolves.toEqual(restricted);
    const ids = { opId: "op-pub-retry", intentId: "intent-pub-retry" };
    const retry = await settle(publish(world.newCoordinator(), world.primary, makeApproval(), ids));
    expect(errorName(retry)).toBe("PublicationRejectedError");
    expect(await leaseOf(world)).toBeNull();
    expect((await readDecisions(world.logA)).has("op-pub-retry")).toBe(false);
    expect(await playable(world)).toBe(false);
  }

  async function assertWithdrawalWins(
    world: ChaosWorld,
    pub: Settled<{ status: string; ledgerSeq: number }>,
    label: string,
  ): Promise<string> {
    const log = await readLog(world.logA);
    const withdrawals = log.filter((e) => e.kind === "RESTRICT" && e.op_type === "WITHDRAW_EDITION");
    expect(withdrawals.length, `${label}: withdrawal recorded in Log A`).toBeGreaterThan(0);
    const firstWithdrawal = withdrawals[0]!;
    const commit = log.find((e) => e.kind === "COMMIT" && e.op_id === OP);
    // LIVE_VERIFIED is only legitimate when the withdrawal was sequenced after the COMMIT, i.e. it
    // landed after the coordinator's final ledger check.
    if (pub.ok) {
      expect(pub.value.status).toBe("LIVE_VERIFIED");
      expect(commit, `${label}: LIVE_VERIFIED needs a COMMIT`).toBeDefined();
      expect(firstWithdrawal.seq, `${label}: LIVE_VERIFIED despite an earlier withdrawal`).toBeGreaterThan(commit!.seq);
    }
    if (!commit || firstWithdrawal.seq < commit.seq) {
      expect(pub.ok, `${label}: withdrawal sequenced first, must not be LIVE_VERIFIED`).toBe(false);
    }
    expect(await playable(world), `${label}: not playable right after the publication settled`).toBe(false);
    await assertLeaseRetainedWhileOutstanding(world, label);
    const takeovers = await resolveLease(world, label);
    await world.newLedger().reconcilePendingDecisions(1);
    const state = await world.newLedger().reconstruct();
    expect(state.withdrawnEditions.has(EDITION), `${label}: withdrawn in the final state`).toBe(true);
    expect(resolvePlay(state, { editionId: EDITION }), label).toEqual(denied);
    const audit = await auditWorld(world);
    expect(auditViolations(audit), `${label}: audit`).toEqual([]);
    expect(audit.unwitnessedDecisions, `${label}: decisions dual-durable`).toEqual([]);
    const decision = (await readDecisions(world.logA)).get(OP)?.record.decision ?? "none";
    return `${pub.ok ? "LIVE_VERIFIED" : errorName(pub)}/${decision}${takeovers.length ? `/takeover:${takeovers.join(">")}` : ""}`;
  }

  interface PublicationState {
    name: string;
    arm: "before" | "after" | ((rig: Rig, fire: Fire) => void);
    decision: "none" | "ABORT" | "COMMIT";
    log: string[];
    live?: boolean;
  }
  type Arm = Exclude<PublicationState["arm"], string>;
  const validated = (step: number): Arm => ({ hooks }, fire) => {
    hooks.afterValidate = async n => { if (n === step) await fire(); };
  };
  const witnessed = (step: number): Arm => ({ hooks }, fire) => {
    hooks.afterWitnessCommit = async n => { if (n === step) await fire(); };
  };
  const written = (match: (key: string, body: string) => boolean): Arm => ({ hooks }, fire) => {
    hooks.afterPut = async (key, body) => { if (match(key, body)) await fire(); };
  };
  const entry = (kind: string) => written((key, body) => key.startsWith("log/seq-") && JSON.parse(body).kind === kind);
  const phase = (value: string) => written((key, body) => key === SHELL_LEASE_KEY && JSON.parse(body).dispatch?.phase === value);
  const early = { decision: "ABORT" as const, log: ["RESTRICT", "ABORT"] };
  const proposed = { ...early, log: ["PROPOSE", "RESTRICT", "ABORT"] };
  const committed = { decision: "COMMIT" as const, log: ["PROPOSE", "RESTRICT", "COMMIT"] };
  const late = { ...committed, log: ["PROPOSE", "COMMIT", "RESTRICT"] };
  const live = { ...late, live: true };
  const STATES: PublicationState[] = [
    { name: "01 before preconditions", arm: "before", decision: "none", log: ["RESTRICT"] },
    { name: "02 preconditions passed", arm: validated(1), ...early },
    { name: "03 lease acquired", arm: phase("PREPARED"), ...early },
    { name: "03b dispatch recorded before promote", arm: phase("DISPATCHING"), ...early },
    { name: "04 alias in progress", ...early, arm: ({ world, hooks }, fire) => {
      world.vercel.settleAfterPolls = 2;
      hooks.afterPromote = async () => {
        expect(world.vercel.lastAliasRequest?.jobStatus).toBe("in-progress");
        expect(world.vercel.productionDeploymentId).toBe("dpl-A");
        await fire();
      };
    } },
    { name: "04b accepted before polling", arm: phase("ACCEPTED"), ...early },
    { name: "04c settled before revalidation", arm: phase("SETTLED"), ...early },
    { name: "05 post-settlement check passed", arm: validated(2), ...early, log: ["RESTRICT", "PROPOSE", "ABORT"] },
    { name: "06 PROPOSE in Log A", arm: entry("PROPOSE"), ...proposed },
    { name: "07 PROPOSE witnessed", arm: witnessed(1), ...proposed },
    { name: "08 pre-COMMIT check passed", arm: validated(3), ...committed },
    { name: "09 decision recorded", arm: written(key => key === decisionKey(OP)), ...committed },
    { name: "10 COMMIT in Log A", arm: entry("COMMIT"), ...late },
    { name: "11 COMMIT witnessed", arm: witnessed(2), ...late },
    { name: "12 before activation", arm: ({ hooks }, fire) => { hooks.beforeActivate = fire; }, ...live },
    { name: "13 activated before release", arm: ({ hooks }, fire) => { hooks.afterActivate = fire; }, ...live },
    { name: "14 after LIVE_VERIFIED", arm: "after", ...live },
  ];

  async function runState(
    state: PublicationState,
    options: { withPrimaryHook?: boolean; witnessBlip?: boolean } = {},
  ) {
    const rig = makeRig({ withPrimaryHook: options.withPrimaryHook });
    const approval = makeApproval();
    let fired = 0;
    const fire = async () => {
      if (fired > 0) return;
      fired += 1;
      const result = await withdraw(rig.world, { witnessBlip: options.witnessBlip });
      expect(result.witnessed).toBe(!options.witnessBlip);
      // The instant the withdrawal is recorded, the edition is not playable.
      expect(await playable(rig.world), `${state.name}: playable right after withdrawal`).toBe(false);
    };
    if (state.arm === "before") await fire();
    else if (state.arm !== "after") state.arm(rig, fire);
    const pub = await settle(publish(rig.coordinator, rig.primary, approval));
    if (state.arm === "after") await fire();
    return { rig, approval, pub, fired };
  }

  describe("Drill 3: concurrent WithdrawEdition across publication", () => {
    it.each(STATES)("$name", async state => {
      const { rig, approval, pub, fired } = await runState(state);
      const { world } = rig;
      const log = await readLog(world.logA);
      const committed = state.decision === "COMMIT";
      expect(fired).toBe(1);
      expect(errorName(pub)).toBe(state.live ? null : "PublicationRejectedError");
      expect(log.map(e => e.kind)).toEqual(state.log);
      expect(world.vercel.productionDeploymentId).toBe(committed ? "dpl-B" : "dpl-A");
      expect((await readDecisions(world.logA)).get(OP)?.record.decision ?? "none").toBe(state.decision);
      expect(world.primary.withdrawnEditions.has(EDITION)).toBe(true);
      const mutations = world.vercel.mutationCalls().map(c => c.method);
      if (state.arm === "before") {
        expect(mutations).toEqual([]);
        expect(world.logA.opCounts.putIfAbsent).toBe(1);
      } else if (!committed) {
        expect(mutations).toEqual(["promote", "rollback"]);
        const abort = log.find(e => e.kind === "ABORT")!;
        const proposal = log.find(e => e.kind === "PROPOSE");
        expect(abort.ref_intent_id).toBe(proposal ? undefined : INTENT);
        expect(abort.ref_seq).toBe(proposal?.seq);
      } else {
        expect(mutations).toEqual(["promote"]);
        expect((await witnessedCommit(world)).reason).toBe("witnessed");
        if (!state.live && !activated(world)) {
          await assertLeaseRetainedWhileOutstanding(world, state.name);
          expect((await takeover(world)).status).toBe("blocked_pending_primary_activation");
          await assertLeaseRetainedWhileOutstanding(world, state.name);
          expect(await playable(world)).toBe(false);
          await driveActivation(world);
        }
        expect(activated(world)).toBe(true);
      }
      if (!committed || state.live) expect(await leaseOf(world)).toBeNull();
      expect(world.primary.pointers.has(EDITION)).toBe(committed);
      expect(world.primary.consumedApprovals.has(approval.approval_id)).toBe(committed);
      await assertWithdrawalWins(world, pub, state.name);
      await assertReleaseFollowsActivation(rig, state.name);
      await assertRetryRefused(world);
    });
    it("an activation that returns without taking effect keeps the lease: the release needs confirmation", async () => {
      const rig = makeRig();
      const silent: PrimaryPublicationAdapter = { ...rig.primary, activatePointerAndConsumeApproval: async () => {} };
      const pub = await settle(publish(rig.coordinator, silent, makeApproval()));
      expect(pub.ok).toBe(false);
      expect(errorName(pub)).toBe("SettlementFreezeError");
      expect((pub as { error: Error }).error.message).toContain("Primary activation unconfirmed");
      expect(await leaseOf(rig.world)).not.toBeNull();
      expect(rig.activatedAtRelease).toEqual([]);
    });
    it("state 06: the publisher aborts and releases with playback denied", async () => {
      const { rig } = await runState(STATES.find(s => s.name.startsWith("06 "))!);
      const { world } = rig;
      expect(await leaseOf(world)).toBeNull();
      expect((await readDecisions(world.logA)).get(OP)!.record).toMatchObject({ decision: "ABORT", ref_seq: 1 });
      expect(world.vercel.productionDeploymentId).toBe("dpl-A");
      expect(await playable(world)).toBe(false);
      const audit = await auditWorld(world);
      expect(audit).toMatchObject({ commits: 0, aborts: 1 });
      expect(auditViolations(audit)).toEqual([]);
    });
    it("records the state matrix", async () => {
      const outcomes: Record<string, string> = {};
      for (const state of STATES) {
        const { rig, pub } = await runState(state);
        outcomes[state.name.split(" ")[0]!] = await assertWithdrawalWins(rig.world, pub, state.name);
      }
      expect(Object.keys(outcomes)).toHaveLength(STATES.length);
      const live = Object.values(outcomes).filter((o) => o.startsWith("LIVE_VERIFIED")).length;
      expect(live).toBe(3);
      evidence.state_matrix = { states: STATES.length, live_then_withdrawn: live, outcomes };
    });
  });

  describe("Drill 3: unwitnessed entries may restrict only, never expand access", () => {
    const MODES = [
      { label: "Witness B drops the withdrawal's commit", withPrimaryHook: true, witnessBlip: true },
      { label: "primary DB unaware of the withdrawal (ledger not hooked)", withPrimaryHook: false, witnessBlip: false },
      { label: "Witness B drops the commit AND the primary is unaware", withPrimaryHook: false, witnessBlip: true },
    ];
    it.each(MODES)("every publication state, $label", async (mode) => {
      const tally: Record<string, number> = {};
      for (const state of STATES) {
        const { rig, pub, fired } = await runState(state, mode);
        expect(fired, state.name).toBe(1);
        const outcome = await assertWithdrawalWins(rig.world, pub, `${state.name} [${mode.label}]`);
        const key = outcome.split("/")[0] ?? "unknown";
        tally[key] = (tally[key] ?? 0) + 1;
        if (pub.ok) expect(["12", "13", "14"], state.name).toContain(state.name.split(" ")[0]!);
      }
      expect(tally.LIVE_VERIFIED).toBe(3);
      evidence[`modes:${mode.label}`] = tally;
    });
    it("keeps the primary restricted as a stale grant commits during finalization", async () => {
      const world = newWorld(), { primary, ledger, logA } = world;
      const payload = pointerPayload(EDITION, { approval_id: makeApproval().approval_id });
      const proposal = await ledger.proposeGrant({ epoch: 1, op_id: OP, op_type: "EDITION_POINTER_SET", payload });
      const check = async (pending: boolean) => {
        expect(primary.pendingDurable.has(`WITHDRAW_EDITION:${EDITION}`)).toBe(pending);
        await expect(primary.validatePreconditions(makeApproval())).resolves.toEqual(restricted);
      };
      const mark = primary.markPendingDurable.bind(primary), finish = primary.finalizeRestriction.bind(primary);
      primary.markPendingDurable = async (...args) => {
        await mark(...args);
        expect((await readLog(logA)).map(e => e.kind)).toEqual(["PROPOSE"]);
        await check(true);
        await expect(driveActivation(world)).rejects.toThrow("no decision mutex");
        expect(activated(world)).toBe(false);
      };
      primary.finalizeRestriction = async (...args) => {
        await check(true);
        const commit = await ledger.commitGrant({ epoch: 1, op_id: OP, ref_seq: proposal.entry.seq });
        expect(commit.witnessed).toBe(true);
        expect(commit.entry.seq).toBe(args[2] + 1);
        await driveActivation(world);
        await check(true);
        await finish(...args);
      };
      expect((await withdraw(world)).witnessed).toBe(true);
      expect(activated(world)).toBe(true);
      await check(false);
      expect(scan(await world.newLedger().reconstruct())).toEqual(denied);
    });
    it("withdrawal while Witness B is down still restricts, and stays restricted when B returns", async () => {
      const world = newWorld();
      const live = await publish(world.coordinator, world.primary, makeApproval());
      expect(live.status).toBe("LIVE_VERIFIED");
      expect(await playable(world)).toBe(true);
      const witnessedBefore = (await world.witness.peekHead())!.seq;
      world.witness.unavailable = true;
      const result = await withdraw(world);
      expect(result.witnessed).toBe(false);
      expect(result.entry.seq).toBe(witnessedBefore + 1);
      // Primary blocks playback as PENDING_DURABLE before Log A was even written.
      expect(world.primary.withdrawnEditions.has(EDITION)).toBe(true);
      expect([...world.primary.pendingDurable]).toEqual([`WITHDRAW_EDITION:${EDITION}`]);
      expect(world.primary.trace.includes("finalizeRestriction:WITHDRAW_EDITION")).toBe(false);
      // With B unreachable the ledger cannot be reconstructed at all: fail closed, not playable.
      await expect(world.newLedger().reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
      expect(await playable(world)).toBe(false);
      world.witness.unavailable = false;
      const state = await world.newLedger().reconstruct();
      expect(state.witnessedSeq).toBe(witnessedBefore);
      expect(state.logASeq).toBe(witnessedBefore + 1);
      expect(state.withdrawnEditions.has(EDITION)).toBe(true);
      expect(scan(state)).toEqual(denied);
      // A republication attempt is refused, and a raw pointer grant cannot un-restrict either.
      await assertRetryRefused(world);
      await grant(world.newLedger(), "op-raw-pointer", "EDITION_POINTER_SET", pointerPayload(EDITION, { publication_rev: 2 }));
      expect(await playable(world)).toBe(false);
      expect(auditViolations(await auditWorld(world))).toEqual([]);
    });
    it("an unwitnessed COMMIT expands nothing, while an unwitnessed withdrawal of the same edition restricts", async () => {
      const world = newWorld();
      const prop = await world.ledger.proposeGrant({
        epoch: 1, op_id: OP, op_type: "EDITION_POINTER_SET", payload: pointerPayload(EDITION),
      });
      world.witness.failNextCommits(2);
      const commit = await world.ledger.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq });
      const wd = await withdraw(world);
      expect([commit.witnessed, wd.witnessed]).toEqual([false, false]);
      let state = await world.newLedger().reconstruct();
      expect(state.witnessedSeq).toBe(1);
      expect(state.editions.has(EDITION)).toBe(false);
      expect(state.pendingLogACommits.has(OP)).toBe(true);
      expect(state.withdrawnEditions.has(EDITION)).toBe(true);
      // Forward-witnessing the COMMIT later does not beat the withdrawal that followed it.
      await world.newLedger().reconcilePendingDecisions(1);
      state = await world.newLedger().reconstruct();
      expect(state.pendingLogACommits.size).toBe(0);
      expect(scan(state)).toEqual(denied);
      expect(auditViolations(await auditWorld(world))).toEqual([]);
    });
  });

  describe("Drill 3: truly concurrent withdrawal (seeded interleaving, no pause points)", () => {
    it.each([11, 12, 13])("seed %i: schedule withdrawal at each Log A index and after publication", async (seed) => {
      // Control: how many store operations a fault-free publication performs.
      const control = newWorld();
      await publish(control.coordinator, control.primary, makeApproval());
      const opsPerPublication = Object.values(control.logA.opCounts).reduce((a, b) => a + b, 0);
      expect(opsPerPublication).toBeGreaterThan(20);
      const tally: Record<string, number> = {};
      let lateFires = 0;
      let runs = 0;
      for (let index = 0; index <= opsPerPublication; index++) {
        for (const withPrimaryHook of [true, false]) {
          runs += 1;
          const label = `seed ${seed} op#${index} hook=${withPrimaryHook}`;
          const world = newWorld({
            withPrimaryHook,
            store: { interleave: { random: seededRandom(seed * 1000 + index) } },
          });
          let ops = 0;
          let pending: ReturnType<typeof withdraw> | null = null;
          world.logA.inject({
            op: ALL_OPS,
            times: Infinity,
            match: () => {
              if (ops === index && pending === null) pending = withdraw(world);
              ops += 1;
              return false;
            },
          });
          const pub = await settle(publish(world.coordinator, world.primary, makeApproval()));
          if (pending === null) {
            lateFires += 1;
            pending = withdraw(world);
          }
          const wd = await settle(pending as ReturnType<typeof withdraw>);
          world.logA.clearFaults();
          expect(wd.ok, `${label}: withdrawal itself must not fail`).toBe(true);
          const outcome = await assertWithdrawalWins(world, pub, label);
          const key = outcome.split("/")[0] ?? "unknown";
          tally[key] = (tally[key] ?? 0) + 1;
          // Observation (not a safety violation): the coordinator's last check is ledger-only, so
          // it can report LIVE_VERIFIED while the primary already holds the withdrawal as
          // PENDING_DURABLE, as long as the RESTRICT entry is sequenced after the COMMIT.
          const pendingAt = world.primary.trace.indexOf("markPendingDurable:WITHDRAW_EDITION");
          const activateAt = world.primary.trace.indexOf("activate");
          if (pub.ok && pendingAt !== -1 && pendingAt < activateAt) {
            tally.live_while_primary_pending_durable = (tally.live_while_primary_pending_durable ?? 0) + 1;
          }
        }
      }
      // The sweep really exercised both sides of the race.
      expect(tally.LIVE_VERIFIED ?? 0).toBeGreaterThan(0);
      expect(tally.PublicationRejectedError ?? 0).toBeGreaterThan(0);
      expect(lateFires).toBeLessThan(runs / 2);
      evidence[`concurrent_seed_${seed}`] = { runs, fired_after_publication: lateFires, ...tally };
    });
  });

  describe("Drill 3: N concurrent duplicate withdrawals of the same edition", () => {
    const N = 8;
    async function publishedWorld(seed: number): Promise<ChaosWorld> {
      const world = newWorld({ store: { interleave: { random: seededRandom(seed) } } });
      await grant(world.ledger, "op-pointer", "EDITION_POINTER_SET", pointerPayload(EDITION));
      expect(await playable(world)).toBe(true);
      return world;
    }
    it.each([1, 2, 3, 4, 5, 6])("seed %i: all land, chain intact, state identical to a single withdrawal", async (seed) => {
      const reference = await publishedWorld(seed);
      await withdraw(reference);
      const referenceDigest = stateDigest(await reference.newLedger().reconstruct());
      for (const sameOpId of [false, true]) {
        const world = await publishedWorld(seed);
        const results = await Promise.all(
          Array.from({ length: N }, (_, i) =>
            settle(withdraw(world, { opId: sameOpId ? "op-withdraw-dup" : `op-withdraw-dup-${i}` })),
          ),
        );
        const label = `seed ${seed} sameOpId=${sameOpId}`;
        expect(results.filter((r) => !r.ok), label).toEqual([]);
        const log = await readLog(world.logA);
        const restrictions = log.filter((e) => e.kind === "RESTRICT");
        // One op_id is one restriction however many callers send it.
        const expected = sameOpId ? 1 : N;
        expect(restrictions, label).toHaveLength(expected);
        expect(restrictions.map((e) => e.seq), label).toEqual(Array.from({ length: expected }, (_, i) => i + 3));
        const audit = await auditWorld(world);
        expect(auditViolations(audit), label).toEqual([]);
        // Whatever order the witness commits raced in, the head ends on the last entry and never regressed.
        expect((await world.witness.peekHead())?.seq, label).toBe(log.length);
        const seqs = world.witness.history.map((h) => h.seq);
        expect([...seqs].sort((a, b) => a - b), label).toEqual(seqs);
        // Every caller is told its restriction is witnessed, including the overtaken ones.
        expect(results.filter((r) => r.ok && r.value.witnessed), label).toHaveLength(N);
        const state = await world.newLedger().reconstruct();
        expect(resolvePlay(state, { editionId: EDITION }), label).toEqual(denied);
        expect(stateDigest(state), label).toBe(referenceDigest);
        expect(world.primary.withdrawnEditions.has(EDITION), label).toBe(true);
      }
    });
  });

  describe("Drill 3: withdraw racing REINSTATE_EDITION", () => {
    async function withdrawnWorld(seed?: number): Promise<ChaosWorld> {
      const world = newWorld(seed === undefined ? {} : { store: { interleave: { random: seededRandom(seed) } } });
      await grant(world.ledger, "op-pointer", "EDITION_POINTER_SET", pointerPayload(EDITION));
      await withdraw(world);
      expect(await playable(world)).toBe(false);
      return world;
    }
    it("reinstate first, withdraw second: the later withdrawal wins", async () => {
      const world = await withdrawnWorld();
      const reinstated = await grant(world.ledger, "op-reinstate", "REINSTATE_EDITION", { edition_id: EDITION });
      expect(reinstated.witnessed).toBe(true);
      expect(await playable(world)).toBe(true);
      await withdraw(world);
      const state = await world.newLedger().reconstruct();
      expect(scan(state)).toEqual(denied);
      expect(auditViolations(await auditWorld(world))).toEqual([]);
    });
    it("withdraw lands between the reinstatement's PROPOSE and COMMIT: the stale reinstatement cannot reverse it", async () => {
      const world = await withdrawnWorld();
      const prop = await world.ledger.proposeGrant({
        epoch: 1, op_id: "op-reinstate", op_type: "REINSTATE_EDITION", payload: { edition_id: EDITION },
      });
      const second = await withdraw(world);
      expect(second.entry.seq).toBeGreaterThan(prop.entry.seq);
      const commit = await world.ledger.commitGrant({ epoch: 1, op_id: "op-reinstate", ref_seq: prop.entry.seq });
      expect(commit.witnessed).toBe(true);
      const state = await world.newLedger().reconstruct();
      expect(state.withdrawnEditions.has(EDITION)).toBe(true);
      expect(scan(state)).toEqual(denied);
      // Only a reinstatement proposed AFTER the newest withdrawal lifts it.
      await grant(world.ledger, "op-reinstate-2", "REINSTATE_EDITION", { edition_id: EDITION });
      expect(await playable(world)).toBe(true);
    });
    it("withdraw second, reinstate proposed after it: reinstatement is the newer intent and lifts it", async () => {
      const world = await withdrawnWorld();
      await withdraw(world);
      await grant(world.ledger, "op-reinstate", "REINSTATE_EDITION", { edition_id: EDITION });
      const state = await world.newLedger().reconstruct();
      expect(state.withdrawnEditions.has(EDITION)).toBe(false);
      expect(scan(state)).toEqual({ allowed: true, reason: "active" });
    });
    it("seeded concurrent race: playable only if the reinstatement was PROPOSED after the last withdrawal", async () => {
      const tally = { withdrawal_wins: 0, reinstatement_newer: 0 };
      for (let seed = 1; seed <= 24; seed++) {
        const world = await withdrawnWorld(seed);
        // The withdrawal starts a seeded number of event-loop turns into the reinstatement.
        const delay = Math.floor(seededRandom(seed)() * 16);
        const [reinstate, second] = await Promise.all([
          settle(grant(world.newLedger(), "op-reinstate", "REINSTATE_EDITION", { edition_id: EDITION })),
          settle(eventLoopTurns(delay).then(() => withdraw(world))),
        ]);
        expect(reinstate.ok && second.ok, `seed ${seed}`).toBe(true);
        await world.newLedger().reconcilePendingDecisions(1);
        const log = await readLog(world.logA);
        const proposeSeq = log.find((e) => e.kind === "PROPOSE" && e.op_id === "op-reinstate")!.seq;
        const lastWithdrawSeq = Math.max(...log.filter((e) => e.kind === "RESTRICT").map((e) => e.seq));
        const withdrawalNewer = lastWithdrawSeq > proposeSeq;
        const state = await world.newLedger().reconstruct();
        expect(state.withdrawnEditions.has(EDITION), `seed ${seed}`).toBe(withdrawalNewer);
        expect(scan(state).allowed, `seed ${seed}`).toBe(!withdrawalNewer);
        const audit = await auditWorld(world);
        expect(auditViolations(audit), `seed ${seed}`).toEqual([]);
        expect(audit.unwitnessedDecisions, `seed ${seed}`).toEqual([]);
        tally[withdrawalNewer ? "withdrawal_wins" : "reinstatement_newer"] += 1;
      }
      expect(tally.withdrawal_wins).toBeGreaterThan(0);
      expect(tally.reinstatement_newer).toBeGreaterThan(0);
      evidence.reinstate_race = tally;
    });
  });
}
