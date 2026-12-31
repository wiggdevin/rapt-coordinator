/**
 * Chaos Drill 3 (Target Architecture v2.7 §6): concurrent WithdrawEdition at every publication
 * state, PREPARED through LIVE_VERIFIED.
 *
 * The publication states are the steps of SerializedShellCoordinator.executeForwardPublication.
 * A concurrent ledger.recordRestriction(WITHDRAW_EDITION) for the same edition is landed at each
 * one, from a separate ledger handle (a different process).
 *
 * The single safety property, asserted for every state: once the withdrawal is recorded, the
 * edition is never playable. Restrictions win; the coordinator never reports LIVE_VERIFIED for a
 * withdrawal that was sequenced before its COMMIT.
 *
 * Section 2 also holds the other way round: once decisions/<op_id> is COMMIT, the lease is not
 * released until Witness B confirms AND the primary has activated the pointer and consumed the
 * approval, even though playback stays denied. States 08, 09 and 11 register that guarantee with
 * `unresolved(...)` because the publisher releases the lease today.
 */
import { describe, expect, it } from "vitest";
import { ApprovalEnvelope, ExternalShellLeaseSchema, WitnessHead } from "../../../src/contract/jan-v1-contract.js";
import {
  PrimaryPublicationAdapter,
  SHELL_LEASE_KEY,
  SerializedShellCoordinator,
  VercelApiClient,
} from "../../../src/coordinator/vercel.js";
import {
  ConditionalObjectStore,
  RecoveryFailClosedError,
  StoredObject,
  TwoPhaseLedger,
  WitnessStore,
  decisionKey,
  sha256Hex,
} from "../../../src/ledger/wal.js";
import {
  ChaosWorld,
  PROJECT_ID,
  StoreFactory,
  StoreOp,
  TOKENS,
  auditLedger,
  auditViolations,
  drillEvidence,
  grant,
  makeApproval,
  makeWorld,
  pointerPayload,
  readDecisions,
  readLog,
  resolvePlay,
  seededRandom,
  stateDigest,
  unresolved,
} from "../support/index.js";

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

  // ---------------------------------------------------------------------------------------------
  // Local helpers (the shared support layer is not modified).
  // ---------------------------------------------------------------------------------------------

  type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

  async function settle<T>(p: Promise<T>): Promise<Settled<T>> {
    try {
      return { ok: true, value: await p };
    } catch (error) {
      return { ok: false, error };
    }
  }

  function errorName(s: Settled<unknown>): string | null {
    return s.ok ? null : s.error instanceof Error ? s.error.name : "unknown";
  }

  async function eventLoopTurns(n: number): Promise<void> {
    for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  function isKind(body: string, kind: string): boolean {
    return (JSON.parse(body) as { kind?: string }).kind === kind;
  }

  /** Awaitable hook points between the exact steps of one forward publication. */
  interface Hooks {
    afterValidate: ((callIndex: number) => Promise<void>) | null;
    afterPut: ((key: string, body: string) => Promise<void>) | null;
    afterWitnessCommit: ((commitIndex: number) => Promise<void>) | null;
    afterPromote: (() => Promise<void>) | null;
    beforeActivate: (() => Promise<void>) | null;
    afterActivate: (() => Promise<void>) | null;
  }

  class HookedStore implements ConditionalObjectStore {
    constructor(
      private readonly inner: ConditionalObjectStore,
      private readonly hooks: Hooks,
    ) {}
    get(key: string): Promise<StoredObject | null> {
      return this.inner.get(key);
    }
    list(prefix: string): Promise<string[]> {
      return this.inner.list(prefix);
    }
    async putIfAbsent(key: string, body: string): Promise<StoredObject> {
      const stored = await this.inner.putIfAbsent(key, body);
      await this.hooks.afterPut?.(key, body);
      return stored;
    }
    async putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject> {
      const stored = await this.inner.putIfMatch(key, body, expectedEtag);
      await this.hooks.afterPut?.(key, body);
      return stored;
    }
    deleteIfMatch(key: string, expectedEtag: string): Promise<void> {
      return this.inner.deleteIfMatch(key, expectedEtag);
    }
  }

  class HookedWitness implements WitnessStore {
    private commits = 0;
    constructor(
      private readonly inner: WitnessStore,
      private readonly hooks: Hooks,
    ) {}
    getHead(): Promise<WitnessHead | null> {
      return this.inner.getHead();
    }
    async commitHead(head: WitnessHead): Promise<WitnessHead> {
      const committed = await this.inner.commitHead(head);
      this.commits += 1;
      await this.hooks.afterWitnessCommit?.(this.commits);
      return committed;
    }
  }

  interface Rig {
    world: ChaosWorld;
    hooks: Hooks;
    coordinator: SerializedShellCoordinator;
    primary: PrimaryPublicationAdapter;
  }

  /**
   * A publisher process whose every step can be paused: its store, witness, Vercel client and
   * primary adapter are thin proxies over the shared chaos world. Withdrawals run through
   * world.newLedger(), i.e. the un-proxied stores, exactly like a second process would.
   */
  function makeRig(options: Parameters<typeof makeWorld>[0] = {}): Rig {
    const world = newWorld(options);
    const hooks: Hooks = {
      afterValidate: null,
      afterPut: null,
      afterWitnessCommit: null,
      afterPromote: null,
      beforeActivate: null,
      afterActivate: null,
    };
    const store = new HookedStore(world.logA, hooks);
    const ledger = new TwoPhaseLedger(store, new HookedWitness(world.witness, hooks), {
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
    const primary: PrimaryPublicationAdapter = {
      validatePreconditions: async (approval) => {
        const result = await world.primary.validatePreconditions(approval);
        validateCalls += 1;
        await hooks.afterValidate?.(validateCalls);
        return result;
      },
      activatePointerAndConsumeApproval: async (params) => {
        await hooks.beforeActivate?.();
        await world.primary.activatePointerAndConsumeApproval(params);
        await hooks.afterActivate?.();
      },
      isPointerActivatedAndApprovalConsumed: (approvalId) => world.primary.isPointerActivatedAndApprovalConsumed(approvalId),
      revertEditionPointersBeforeShellRollback: (newEpoch) => world.primary.revertEditionPointersBeforeShellRollback(newEpoch),
    };
    const coordinator = new SerializedShellCoordinator(PROJECT_ID, vercel, store, ledger, world.clock.now);
    return { world, hooks, coordinator, primary };
  }

  function publish(
    coordinator: SerializedShellCoordinator,
    primary: PrimaryPublicationAdapter,
    approval: ApprovalEnvelope,
    ids: { opId: string; intentId: string } = { opId: OP, intentId: INTENT },
  ) {
    return coordinator.executeForwardPublication({
      holderId: "publisher-1",
      tokenId: "release",
      token: TOKENS.release,
      opId: ids.opId,
      intentId: ids.intentId,
      approval,
      minShellVersion: "1.0.0",
      publicationRev: 1,
      primary,
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    });
  }

  let withdrawCounter = 0;

  /** WithdrawEdition from another process. With `witnessBlip`, Witness B drops that one commit. */
  async function withdraw(world: ChaosWorld, options: { witnessBlip?: boolean; opId?: string } = {}) {
    withdrawCounter += 1;
    if (options.witnessBlip) world.witness.failNextCommits(1);
    const result = await world.newLedger().recordRestriction({
      epoch: 1,
      op_id: options.opId ?? `op-withdraw-${withdrawCounter}`,
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: EDITION },
    });
    if (options.witnessBlip) world.witness.failNextCommits(0);
    return result;
  }

  function takeover(world: ChaosWorld) {
    const coordinator = new SerializedShellCoordinator(
      PROJECT_ID,
      world.vercel,
      world.logA,
      world.newLedger(),
      world.clock.now,
    );
    return coordinator.recoverOrEmergencyRollback({
      newHolderId: "takeover-1",
      newTokenId: "takeover",
      newToken: TOKENS.takeover,
      rollbackTargetDeploymentId: "dpl-A",
      rollbackTargetShellVersion: "1.0.0",
      primaryDbRecovered: true,
      primary: world.primary,
      activeEditionMinShellVersions: ["1.0.0"],
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    });
  }

  async function leaseOf(world: ChaosWorld) {
    const raw = (await world.logA.peek(SHELL_LEASE_KEY));
    return raw ? ExternalShellLeaseSchema.parse(JSON.parse(raw.body)) : null;
  }

  /** True when a card scan for the edition would be allowed. Fail-closed reconstruction counts as "no". */
  async function playable(world: ChaosWorld): Promise<boolean> {
    const state = await settle(world.newLedger().reconstruct());
    if (!state.ok) {
      expect(state.error).toBeInstanceOf(RecoveryFailClosedError);
      return false;
    }
    return resolvePlay(state.value, { editionId: EDITION }).allowed;
  }

  /**
   * Independent check over the raw bytes: the COMMIT mutex, exactly one sequenced COMMIT bound to
   * those bytes and to its PROPOSE, an intact chain, and Witness B at or past it.
   */
  async function witnessedCommit(world: ChaosWorld): Promise<{ ok: boolean; reason: string }> {
    const no = (reason: string) => ({ ok: false, reason });
    const mutex = await world.logA.peek(decisionKey(OP));
    if (!mutex) return no("no decision mutex");
    if ((JSON.parse(mutex.body) as { decision?: string }).decision !== "COMMIT") return no("decision is not COMMIT");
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

  /** The primary holds the pointer AND has consumed the approval that pointer names. */
  function activated(world: ChaosWorld): boolean {
    const approvalId = world.primary.pointers.get(EDITION)?.approvalId;
    return approvalId !== undefined && world.primary.consumedApprovals.has(approvalId);
  }

  /** decisions/<op_id> says COMMIT and it is not yet both witnessed and activated. */
  async function activationOutstanding(world: ChaosWorld): Promise<boolean> {
    const decision = (await readDecisions(world.logA)).get(OP)?.record.decision;
    return decision === "COMMIT" && !((await witnessedCommit(world)).ok && activated(world));
  }

  /** While the committed activation is outstanding: lease held, shell not rolled back. */
  async function assertLeaseRetainedWhileOutstanding(world: ChaosWorld, label: string): Promise<void> {
    if (!(await activationOutstanding(world))) return;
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

  /** If the publisher left its lease behind, run takeovers until it is released. */
  async function resolveLease(world: ChaosWorld, label: string): Promise<string[]> {
    const statuses: string[] = [];
    for (let attempt = 0; attempt < 6 && (await world.logA.peek(SHELL_LEASE_KEY)); attempt++) {
      const r = await takeover(world);
      statuses[statuses.length] = r.status;
      expect(await playable(world), `${label}: never playable during takeover`).toBe(false);
      await assertLeaseRetainedWhileOutstanding(world, `${label} takeover #${attempt + 1}`);
      if (r.status === "blocked_pending_primary_activation") await driveActivation(world);
    }
    expect(await leaseOf(world), `${label}: lease released`).toBeNull();
    return statuses;
  }

  /** A fresh publication attempt for the withdrawn edition is refused while PREPARED. */
  async function assertRetryRefused(world: ChaosWorld): Promise<void> {
    const retry = await settle(
      publish(world.newCoordinator(), world.primary, makeApproval(), { opId: "op-pub-retry", intentId: "intent-pub-retry" }),
    );
    expect(errorName(retry)).toBe("PublicationRejectedError");
    expect(await leaseOf(world)).toBeNull();
    expect((await readDecisions(world.logA)).has("op-pub-retry")).toBe(false);
    expect(await playable(world)).toBe(false);
  }

  /**
   * The drill's safety property. `pub` is the settled publication result. Returns a short outcome
   * label for evidence.
   */
  async function assertWithdrawalWins(
    world: ChaosWorld,
    pub: Settled<{ status: string; ledgerSeq: number }>,
    label: string,
  ): Promise<string> {
    const log = (await readLog(world.logA));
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
    // The one known way the lease is gone while activation is outstanding is the publisher's
    // withdrawn-during-COMMIT path (unresolved, states 08, 09 and 11). Any other path fails here.
    if ((await activationOutstanding(world)) && (await leaseOf(world)) === null) {
      expect(pub.ok, label).toBe(false);
      expect((pub as { error: Error }).error.message, `${label}: unexplained early lease release`).toContain(
        "withdrawn concurrently during COMMIT",
      );
    } else {
      await assertLeaseRetainedWhileOutstanding(world, label);
    }
    const takeovers = await resolveLease(world, label);
    await world.newLedger().reconcilePendingDecisions(1);

    const state = await world.newLedger().reconstruct();
    expect(state.withdrawnEditions.has(EDITION), `${label}: withdrawn in the final state`).toBe(true);
    expect(resolvePlay(state, { editionId: EDITION }), label).toEqual({ allowed: false, reason: "withdrawn_edition" });
    const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
    expect(auditViolations(audit), `${label}: audit`).toEqual([]);
    expect(audit.unwitnessedDecisions, `${label}: decisions dual-durable`).toEqual([]);
    const decision = (await readDecisions(world.logA)).get(OP)?.record.decision ?? "none";
    return `${pub.ok ? "LIVE_VERIFIED" : errorName(pub)}/${decision}${takeovers.length ? `/takeover:${takeovers.join(">")}` : ""}`;
  }

  // ---------------------------------------------------------------------------------------------
  // Publication states
  // ---------------------------------------------------------------------------------------------

  interface Expected {
    /** Error name thrown by executeForwardPublication, or null for LIVE_VERIFIED. */
    error: string | null;
    /** Log A entry kinds right after the publication call settled. */
    log: string[];
    /** Production deployment right after the publication call settled. */
    shell: "dpl-A" | "dpl-B";
    /** Whether the publisher still holds the shell lease. */
    leaseHeld: boolean;
    decision: "none" | "ABORT" | "COMMIT";
    /** Whether the primary DB pointer was activated by the publisher. */
    activated: boolean;
  }

  interface PublicationState {
    name: string;
    /** "before" / "after": withdraw outside the publication call. Otherwise arm a one-shot hook. */
    arm: "before" | "after" | ((rig: Rig, fire: () => Promise<void>) => void);
    expected: Expected;
  }

  const REJECTED_BEFORE_PROPOSE: Expected = {
    error: "PublicationRejectedError",
    log: ["RESTRICT", "ABORT"],
    shell: "dpl-A",
    leaseHeld: false,
    decision: "ABORT",
    activated: false,
  };
  // What the publisher does TODAY when the withdrawal lands around its COMMIT. Releasing the lease
  // here is forbidden (see the unresolved guarantees for states 08, 09 and 11).
  const REJECTED_AFTER_COMMIT: Expected = {
    error: "PublicationRejectedError",
    log: ["PROPOSE", "RESTRICT", "COMMIT"],
    shell: "dpl-B",
    leaseHeld: false,
    decision: "COMMIT",
    activated: false,
  };
  const LIVE: Expected = {
    error: null,
    log: ["PROPOSE", "COMMIT", "RESTRICT"],
    shell: "dpl-B",
    leaseHeld: false,
    decision: "COMMIT",
    activated: true,
  };

  const STATES: PublicationState[] = [
    {
      name: "01 PREPARED, before the first precondition check",
      arm: "before",
      expected: { error: "PublicationRejectedError", log: ["RESTRICT"], shell: "dpl-A", leaseHeld: false, decision: "none", activated: false },
    },
    {
      name: "02 PREPARED, preconditions passed, lease not yet acquired",
      arm: (rig, fire) => {
        rig.hooks.afterValidate = async (n) => {
          if (n === 1) await fire();
        };
      },
      expected: REJECTED_BEFORE_PROPOSE,
    },
    {
      name: "03 lease acquired, promote not yet sent",
      arm: (rig, fire) => {
        rig.hooks.afterPut = async (key) => {
          if (key === SHELL_LEASE_KEY) await fire();
        };
      },
      expected: REJECTED_BEFORE_PROPOSE,
    },
    {
      name: "04 shell promote in flight (alias job in progress)",
      arm: (rig, fire) => {
        rig.world.vercel.settleAfterPolls = 2;
        rig.hooks.afterPromote = async () => {
          expect(rig.world.vercel.lastAliasRequest?.jobStatus).toBe("in-progress");
          expect(rig.world.vercel.productionDeploymentId).toBe("dpl-A");
          await fire();
        };
      },
      expected: REJECTED_BEFORE_PROPOSE,
    },
    {
      name: "05 shell settled, post-settle check passed, pre-PROPOSE",
      arm: (rig, fire) => {
        rig.hooks.afterValidate = async (n) => {
          if (n === 2) await fire();
        };
      },
      expected: { ...REJECTED_BEFORE_PROPOSE, log: ["RESTRICT", "PROPOSE", "ABORT"] },
    },
    {
      name: "06 PROPOSE in Log A, not yet witnessed",
      arm: (rig, fire) => {
        rig.hooks.afterPut = async (key, body) => {
          if (key.startsWith("log/seq-") && isKind(body, "PROPOSE")) await fire();
        };
      },
      // The withdrawal moves Witness B past the PROPOSE, so the publisher's own witness call is a
      // sequence regression (412). It stops with the lease held; a takeover seals the ABORT.
      expected: { error: "PreconditionFailedError", log: ["PROPOSE", "RESTRICT"], shell: "dpl-B", leaseHeld: true, decision: "none", activated: false },
    },
    {
      name: "07 PROPOSED and witnessed",
      arm: (rig, fire) => {
        rig.hooks.afterWitnessCommit = async (n) => {
          if (n === 1) await fire();
        };
      },
      expected: { ...REJECTED_BEFORE_PROPOSE, log: ["PROPOSE", "RESTRICT", "ABORT"] },
    },
    {
      name: "08 PROPOSED, pre-COMMIT check passed",
      arm: (rig, fire) => {
        rig.hooks.afterValidate = async (n) => {
          if (n === 3) await fire();
        };
      },
      expected: REJECTED_AFTER_COMMIT,
    },
    {
      name: "09 decision mutex written, COMMIT not yet in Log A",
      arm: (rig, fire) => {
        rig.hooks.afterPut = async (key) => {
          if (key === decisionKey(OP)) await fire();
        };
      },
      expected: REJECTED_AFTER_COMMIT,
    },
    {
      name: "10 COMMIT in Log A, not yet witnessed",
      arm: (rig, fire) => {
        rig.hooks.afterPut = async (key, body) => {
          if (key.startsWith("log/seq-") && isKind(body, "COMMIT")) await fire();
        };
      },
      // Same regression as state 06, on the COMMIT: the publisher freezes with the lease.
      expected: { error: "SettlementFreezeError", log: ["PROPOSE", "COMMIT", "RESTRICT"], shell: "dpl-B", leaseHeld: true, decision: "COMMIT", activated: false },
    },
    {
      name: "11 COMMIT witnessed, final ledger check not yet run",
      arm: (rig, fire) => {
        rig.hooks.afterWitnessCommit = async (n) => {
          if (n === 2) await fire();
        };
      },
      expected: { ...REJECTED_AFTER_COMMIT, log: ["PROPOSE", "COMMIT", "RESTRICT"] },
    },
    {
      name: "12 final check passed, primary activation in flight",
      arm: (rig, fire) => {
        rig.hooks.beforeActivate = fire;
      },
      expected: LIVE,
    },
    {
      name: "13 primary activated, lease not yet released (LIVE_VERIFIED imminent)",
      arm: (rig, fire) => {
        rig.hooks.afterActivate = fire;
      },
      expected: LIVE,
    },
    {
      name: "14 after completion (LIVE_VERIFIED returned)",
      arm: "after",
      expected: LIVE,
    },
  ];

  interface StateRun {
    rig: Rig;
    approval: ApprovalEnvelope;
    pub: Settled<{ status: "LIVE_VERIFIED"; ledgerSeq: number; productionDeploymentId: string }>;
    fired: number;
  }

  async function runState(
    state: PublicationState,
    options: { withPrimaryHook?: boolean; witnessBlip?: boolean } = {},
  ): Promise<StateRun> {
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

  /** States whose publication ends with a COMMIT decision the publisher never activates. */
  const COMMITTED_UNACTIVATED = STATES.filter((state) => /^(08|09|11) /.test(state.name));

  describe("Drill 3: concurrent WithdrawEdition at every publication state", () => {
    it.each(STATES.filter((state) => !COMMITTED_UNACTIVATED.includes(state)))("$name", async (state) => {
      const { rig, approval, pub, fired } = await runState(state);
      const { world } = rig;
      const { expected } = state;
      expect(fired, "withdrawal hook fired exactly once").toBe(1);

      // Exact designed outcome for this state.
      expect(errorName(pub)).toBe(expected.error);
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(expected.log);
      expect(world.vercel.productionDeploymentId).toBe(expected.shell);
      expect((await leaseOf(world)) !== null).toBe(expected.leaseHeld);
      expect((await readDecisions(world.logA)).get(OP)?.record.decision ?? "none").toBe(expected.decision);
      expect(world.primary.pointers.has(EDITION)).toBe(expected.activated);
      expect(world.primary.consumedApprovals.has(approval.approval_id)).toBe(expected.activated);
      expect(world.primary.withdrawnEditions.has(EDITION)).toBe(true);

      const mutations = world.vercel.mutationCalls().map((c) => c.method);
      if (state.arm === "before") {
        // Rejected while PREPARED: no lease was ever taken and the shell was never touched.
        expect(mutations).toEqual([]);
        expect(world.logA.opCounts.putIfAbsent).toBe(1);
      } else if (expected.decision === "ABORT") {
        // Withdrawal caught before COMMIT: ABORT sealed first, then the shell is rolled back.
        expect(mutations).toEqual(["promote", "rollback"]);
        const abort = (await readLog(world.logA)).find((e) => e.kind === "ABORT")!;
        const proposed = expected.log.includes("PROPOSE");
        expect(abort.ref_intent_id).toBe(proposed ? undefined : INTENT);
        expect(typeof abort.ref_seq).toBe(proposed ? "number" : "undefined");
      } else {
        expect(mutations).toEqual(["promote"]);
      }

      await assertWithdrawalWins(world, pub, state.name);
      await assertRetryRefused(world);
    });

    for (const state of COMMITTED_UNACTIVATED) {
      unresolved({
        guarantee: `state ${state.name}: playback stays denied AND the lease is retained while the committed activation is outstanding`,
        today: `state ${state.name}: the publisher releases the lease with the approval unconsumed and the pointer not activated`,
        holds: async () => {
          const { rig, approval, pub, fired } = await runState(state);
          const { world } = rig;
          expect(fired).toBe(1);
          expect(pub.ok).toBe(false);
          expect(await playable(world)).toBe(false);
          expect((await witnessedCommit(world)).reason).toBe("witnessed");
          // A publisher may release only after activating; otherwise it must keep the lease.
          if (!activated(world)) {
            await assertLeaseRetainedWhileOutstanding(world, state.name);
            expect((await takeover(world)).status).toBe("blocked_pending_primary_activation");
            await assertLeaseRetainedWhileOutstanding(world, `${state.name} blocked takeover`);
            expect(await playable(world)).toBe(false);
            await driveActivation(world);
          }
          expect(activated(world)).toBe(true);
          expect(world.primary.consumedApprovals.has(approval.approval_id)).toBe(true);
          await assertWithdrawalWins(world, pub, state.name);
          await assertRetryRefused(world);
        },
        observed: async () => {
          const { rig, approval, pub, fired } = await runState(state);
          const { world } = rig;
          expect(fired).toBe(1);
          expect(errorName(pub)).toBe(state.expected.error);
          expect((pub as { error: Error }).error.message).toContain("withdrawn concurrently during COMMIT");
          expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(state.expected.log);
          expect((await witnessedCommit(world)).reason).toBe("witnessed");
          expect(world.primary.pointers.has(EDITION)).toBe(false);
          expect(world.primary.consumedApprovals.has(approval.approval_id)).toBe(false);
          expect(await leaseOf(world)).toBeNull();
          expect(world.vercel.productionDeploymentId).toBe("dpl-B");
          expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
          await expect(takeover(world)).rejects.toThrow("No active external shell lease found to recover");
          await assertWithdrawalWins(world, pub, state.name);
          await assertRetryRefused(world);
        },
      });
    }

    it("states 06 and 10: the frozen publisher is resolved by takeover without ever exposing the edition", async () => {
      const proposeRun = await runState(STATES[5]!);
      expect(await takeover(proposeRun.rig.world)).toMatchObject({ status: "rolled_back", newEpoch: 2 });
      expect((await readDecisions(proposeRun.rig.world.logA)).get(OP)!.record).toMatchObject({ decision: "ABORT", ref_seq: 1 });
      expect(proposeRun.rig.world.vercel.productionDeploymentId).toBe("dpl-A");
      expect(await playable(proposeRun.rig.world)).toBe(false);

      const commitRun = await runState(STATES[9]!);
      const { world } = commitRun.rig;
      // The COMMIT is irrevocable; the takeover must not abort it, and waits for the primary.
      expect(await takeover(world)).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [] });
      expect(await playable(world)).toBe(false);
      expect(await activationOutstanding(world)).toBe(true);
      await assertLeaseRetainedWhileOutstanding(world, "state 10 blocked takeover");
      await driveActivation(world);
      expect(await playable(world)).toBe(false);
      expect(await takeover(world)).toMatchObject({ status: "rolled_back", newEpoch: 2 });
      expect(world.vercel.productionDeploymentId).toBe("dpl-A");
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(audit).toMatchObject({ commits: 1, aborts: 0 });
      expect(auditViolations(audit)).toEqual([]);
      const state = await world.newLedger().reconstruct();
      expect(resolvePlay(state, { editionId: EDITION })).toEqual({ allowed: false, reason: "withdrawn_edition" });
      expect(world.primary.withdrawnEditions.has(EDITION)).toBe(true);
    });

    it("records the state matrix", async () => {
      const outcomes: Record<string, string> = {};
      for (const state of STATES) {
        const { rig, pub } = await runState(state);
        outcomes[state.name.slice(0, 2)] = await assertWithdrawalWins(rig.world, pub, state.name);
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
        if (pub.ok) expect(["12", "13", "14"], state.name).toContain(state.name.slice(0, 2));
      }
      expect(tally.LIVE_VERIFIED).toBe(3);
      evidence[`modes:${mode.label}`] = tally;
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
      expect(resolvePlay(state, { editionId: EDITION })).toEqual({ allowed: false, reason: "withdrawn_edition" });

      // A republication attempt is refused, and a raw pointer grant cannot un-restrict either.
      const retry = await settle(
        publish(world.newCoordinator(), world.primary, makeApproval(), { opId: "op-pub-2", intentId: "intent-pub-2" }),
      );
      expect(errorName(retry)).toBe("PublicationRejectedError");
      await grant(world.newLedger(), "op-raw-pointer", "EDITION_POINTER_SET", pointerPayload(EDITION, { publication_rev: 2 }));
      expect(await playable(world)).toBe(false);
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);
    });

    it("an unwitnessed COMMIT expands nothing, while an unwitnessed withdrawal of the same edition restricts", async () => {
      const world = newWorld();
      const prop = await world.ledger.proposeGrant({
        epoch: 1,
        op_id: OP,
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(EDITION),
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
      expect(resolvePlay(state, { editionId: EDITION })).toEqual({ allowed: false, reason: "withdrawn_edition" });
      expect(auditViolations(await auditLedger(world.logA, await world.witness.peekHead()))).toEqual([]);
    });
  });

  describe("Drill 3: truly concurrent withdrawal (seeded interleaving, no pause points)", () => {
    it.each([11, 12, 13])("seed %i: withdrawal fired at every store-operation index of a publication", async (seed) => {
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

        const log = (await readLog(world.logA));
        const restrictions = log.filter((e) => e.kind === "RESTRICT");
        expect(restrictions, label).toHaveLength(N);
        expect(restrictions.map((e) => e.seq), label).toEqual(Array.from({ length: N }, (_, i) => i + 3));
        const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
        expect(auditViolations(audit), label).toEqual([]);
        // Whatever order the witness commits raced in, the head ends on the last entry and never regressed.
        expect((await world.witness.peekHead())?.seq, label).toBe(log.length);
        const seqs = world.witness.history.map((h) => h.seq);
        expect([...seqs].sort((a, b) => a - b), label).toEqual(seqs);
        const witnessed = results.filter((r) => r.ok && r.value.witnessed).length;
        expect(witnessed + world.witness.regressionsRejected, label).toBe(N);

        const state = await world.newLedger().reconstruct();
        expect(resolvePlay(state, { editionId: EDITION }), label).toEqual({ allowed: false, reason: "withdrawn_edition" });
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
      expect(resolvePlay(state, { editionId: EDITION })).toEqual({ allowed: false, reason: "withdrawn_edition" });
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);
    });

    it("withdraw lands between the reinstatement's PROPOSE and COMMIT: the stale reinstatement cannot reverse it", async () => {
      const world = await withdrawnWorld();
      const prop = await world.ledger.proposeGrant({
        epoch: 1,
        op_id: "op-reinstate",
        op_type: "REINSTATE_EDITION",
        payload: { edition_id: EDITION },
      });
      const second = await withdraw(world);
      expect(second.entry.seq).toBeGreaterThan(prop.entry.seq);
      const commit = await world.ledger.commitGrant({ epoch: 1, op_id: "op-reinstate", ref_seq: prop.entry.seq });
      expect(commit.witnessed).toBe(true);

      const state = await world.newLedger().reconstruct();
      expect(state.withdrawnEditions.has(EDITION)).toBe(true);
      expect(resolvePlay(state, { editionId: EDITION })).toEqual({ allowed: false, reason: "withdrawn_edition" });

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
      expect(resolvePlay(state, { editionId: EDITION })).toEqual({ allowed: true, reason: "active" });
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

        const log = (await readLog(world.logA));
        const proposeSeq = log.find((e) => e.kind === "PROPOSE" && e.op_id === "op-reinstate")!.seq;
        const lastWithdrawSeq = Math.max(...log.filter((e) => e.kind === "RESTRICT").map((e) => e.seq));
        const withdrawalNewer = lastWithdrawSeq > proposeSeq;

        const state = await world.newLedger().reconstruct();
        expect(state.withdrawnEditions.has(EDITION), `seed ${seed}`).toBe(withdrawalNewer);
        expect(resolvePlay(state, { editionId: EDITION }).allowed, `seed ${seed}`).toBe(!withdrawalNewer);
        const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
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
