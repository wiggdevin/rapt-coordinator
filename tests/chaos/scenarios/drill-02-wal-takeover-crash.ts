/**
 * Chaos Drill 2 (Target Architecture v2.7 §6): combined WAL + takeover + pre-PROPOSE crash drill.
 *
 * "Crash before PROPOSE (testing ABORT(op_id, ref_intent_id)), crash after Log-A COMMIT before
 *  Witness B, crash after Witness B before primary DB activation, delayed conflicting
 *  COMMIT/ABORT (412 rejection), primary DB destruction, and token-revoked takeover."
 *
 * Every crash is a real fault injected into executeForwardPublication. Recovery always runs on a
 * NEW coordinator and a NEW ledger handle over the same stores, with the takeover token.
 *
 * Recovery never activates the primary without an independently verified, sequenced, WITNESSED
 * COMMIT, and the shell and lease invariant is asserted after every recovery step, before any
 * operator intervention. Operator repair is counted separately in the evidence.
 *
 * Guarantees `src/` does not yet meet are registered with `unresolved(...)`.
 */
import { describe, expect, it } from "vitest";
import { ApprovalEnvelope, ExternalShellLeaseSchema } from "../../../src/contract/jan-v1-contract.js";
import {
  RevokedTokenError,
  SHELL_LEASE_KEY,
  SerializedShellCoordinator,
  SettlementFreezeError,
} from "../../../src/coordinator/vercel.js";
import {
  ConditionalObjectStore,
  PreconditionFailedError,
  RecoveryFailClosedError,
  StoredObject,
  TwoPhaseLedger,
  decisionKey,
  sha256Hex,
} from "../../../src/ledger/wal.js";
import {
  ChaosWorld,
  FaultHandle,
  InjectedFault,
  PROJECT_ID,
  SimulatedCrash,
  StoreFactory,
  StoreOp,
  TOKENS,
  auditLedger,
  auditViolations,
  drillEvidence,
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

export function defineDrill02(stores: StoreFactory): void {
  const EDITION = "edition-fixture-1";
  const OP = "op-pub-1";
  const INTENT = "intent-pub-1";
  const RECONCILE_LOCK_KEY = "locks/wal-reconcile.json";
  const WRITE_OPS: StoreOp[] = ["putIfAbsent", "putIfMatch", "deleteIfMatch"];
  const ALL_OPS: StoreOp[] = ["get", "list", ...WRITE_OPS];

  const evidence: Record<string, unknown> = {};

  drillEvidence("drill-02-wal-takeover-crash", () => evidence, [
    "process kill and takeover against real R2 and B2 on staging",
    "real Vercel alias job settlement, token revocation and primary database loss",
  ]);

  // ---------------------------------------------------------------------------------------------
  // Local helpers (the shared support layer is not modified).
  // ---------------------------------------------------------------------------------------------

  const newWorld = (options: Parameters<typeof makeWorld>[0] = {}) => makeWorld({ ...options, stores });

  type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

  async function settle<T>(p: Promise<T>): Promise<Settled<T>> {
    try {
      return { ok: true, value: await p };
    } catch (error) {
      return { ok: false, error };
    }
  }

  function errorName(s: Settled<unknown>): string {
    return s.ok ? "none" : s.error instanceof Error ? s.error.name : "unknown";
  }

  function publish(world: ChaosWorld, approval: ApprovalEnvelope, coordinator = world.coordinator) {
    return coordinator.executeForwardPublication({
      holderId: "publisher-1",
      tokenId: "release",
      token: TOKENS.release,
      opId: OP,
      intentId: INTENT,
      approval,
      minShellVersion: "1.0.0",
      publicationRev: 1,
      primary: world.primary,
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    });
  }

  type TakeoverParams = Parameters<SerializedShellCoordinator["recoverOrEmergencyRollback"]>[0];

  /** A takeover process: brand-new coordinator AND brand-new ledger handle over the same stores. */
  function takeover(world: ChaosWorld, overrides: Partial<TakeoverParams> = {}) {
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
      ...overrides,
    });
  }

  async function readLease(world: ChaosWorld) {
    const raw = (await world.logA.peek(SHELL_LEASE_KEY));
    return raw ? ExternalShellLeaseSchema.parse(JSON.parse(raw.body)) : null;
  }

  function isKind(kind: string) {
    return (_key: string, body?: string): boolean =>
      body !== undefined && (JSON.parse(body) as { kind?: string }).kind === kind;
  }

  async function editionPlayable(world: ChaosWorld): Promise<boolean> {
    const state = await world.newLedger().reconstruct();
    return resolvePlay(state, { editionId: EDITION }).allowed;
  }

  /**
   * Independent check over the raw bytes, not through reconstruct(): the COMMIT mutex, exactly one
   * sequenced COMMIT bound to those bytes and to its PROPOSE, an intact chain, and Witness B at or
   * past it. `reason` is "witnessed" only when all of that holds.
   */
  async function witnessedCommit(world: ChaosWorld, opId = OP): Promise<{ ok: boolean; reason: string }> {
    const no = (reason: string) => ({ ok: false, reason });
    const mutex = await world.logA.peek(decisionKey(opId));
    if (!mutex) return no("no decision mutex");
    if ((JSON.parse(mutex.body) as { decision?: string }).decision !== "COMMIT") return no("decision is not COMMIT");
    const log = await readLog(world.logA);
    const commits = log.filter((e) => e.kind === "COMMIT" && e.op_id === opId);
    if (commits.length !== 1) return no(`${commits.length} sequenced COMMIT entries`);
    const commit = commits[0]!;
    if (commit.decision_hash !== sha256Hex(mutex.body)) return no("decision_hash does not match the mutex bytes");
    const prop = log.find((e) => e.kind === "PROPOSE" && e.op_id === opId);
    if (!prop || commit.ref_seq !== prop.seq) return no("COMMIT does not reference the PROPOSE");
    const head = await world.witness.peekHead();
    const chain = (await auditLedger(world.logA, head)).chainViolations;
    if (chain.length > 0) return no(chain.join("; "));
    if (!head || commit.seq > head.seq) return no("COMMIT is not witnessed");
    return { ok: true, reason: "witnessed" };
  }

  /** Every sequenced decision must carry the hash of the raw mutex bytes. */
  async function expectDecisionHash(world: ChaosWorld, label: string, opId = OP): Promise<void> {
    const mutex = await world.logA.peek(decisionKey(opId));
    for (const e of await readLog(world.logA)) {
      if ((e.kind !== "COMMIT" && e.kind !== "ABORT") || e.op_id !== opId) continue;
      expect(mutex, `${label}: sequenced ${e.kind} needs its mutex`).not.toBeNull();
      expect(e.decision_hash, `${label}: ${e.kind} decision_hash`).toBe(sha256Hex(mutex!.body));
    }
  }

  /** Write the proposal into the primary DB without any safety check (what a faulty worker would do). */
  async function activateFromProposal(world: ChaosWorld, opId = OP): Promise<void> {
    const p = await world.newLedger().getProposalPayload(opId);
    if (!p) throw new Error(`no proposal payload for ${opId}`);
    await world.primary.activatePointerAndConsumeApproval({
      editionId: String(p.edition_id),
      bundleSha256: String(p.bundle_sha256),
      minShellVersion: String(p.min_shell_version),
      publicationRev: Number(p.publication_rev),
      releaseEpoch: Number(p.release_epoch),
      approvalId: String(p.approval_id),
    });
  }

  /** Models the primary activation worker. It refuses anything but a witnessed COMMIT. */
  async function driveActivation(world: ChaosWorld, opId = OP): Promise<void> {
    const commit = await witnessedCommit(world, opId);
    if (!commit.ok) throw new Error(`refusing to activate ${opId}: ${commit.reason}`);
    await activateFromProposal(world, opId);
  }

  /**
   * Architecture section 2: the primary is only activated from a witnessed COMMIT, and once
   * decisions/<op_id> is COMMIT the shell is not rolled back and the lease is not released until
   * Witness B confirms AND the primary activates.
   */
  async function assertShellAndLeaseInvariant(world: ChaosWorld, label: string, opId = OP): Promise<void> {
    const commit = await witnessedCommit(world, opId);
    const pointer = world.primary.pointers.get(EDITION);
    if (pointer || world.primary.consumedApprovals.size > 0) {
      expect(commit.reason, `${label}: primary activation needs a witnessed COMMIT`).toBe("witnessed");
    }
    const activated = pointer?.approvalId !== undefined && world.primary.consumedApprovals.has(pointer.approvalId);
    const decision = (await readDecisions(world.logA)).get(opId)?.record.decision;
    if (decision === "COMMIT" && !(commit.ok && activated)) {
      expect(await readLease(world), `${label}: lease retained while the COMMIT is outstanding`).not.toBeNull();
      expect(world.vercel.productionDeploymentId, `${label}: shell not rolled back`).toBe("dpl-B");
      expect(
        world.vercel.mutationCalls().filter((c) => c.method === "rollback"),
        `${label}: no rollback sent`,
      ).toEqual([]);
    }
  }

  /** Grant-safety invariant: the edition is only ever in the active set with a WITNESSED COMMIT. */
  async function assertActiveOnlyIfWitnessedCommit(world: ChaosWorld, label: string, opId = OP): Promise<boolean> {
    const state = await world.newLedger().reconstruct();
    const active = state.editions.has(EDITION);
    if (active) {
      const decision = (await readDecisions(world.logA)).get(opId);
      expect(decision?.record.decision, `${label}: active edition needs a COMMIT mutex`).toBe("COMMIT");
      const commit = (await readLog(world.logA)).find((e) => e.kind === "COMMIT" && e.op_id === opId);
      expect(commit, `${label}: active edition needs a sequenced COMMIT`).toBeDefined();
      expect(commit!.seq, `${label}: COMMIT must be witnessed`).toBeLessThanOrEqual((await world.witness.peekHead())?.seq ?? 0);
    }
    return active;
  }

  /**
   * Process death on the k-th store write. After the crash fires, EVERY later store call from that
   * process fails too (a dead process runs no `finally` or `catch` cleanup against the bucket).
   * Call disarm() once the crashed call has rejected, before starting the recovery process.
   */
  function armProcessDeath(world: ChaosWorld, k: number, when: "before" | "after") {
    let dead: FaultHandle | null = null;
    const trigger = world.logA.inject({
      op: WRITE_OPS,
      skip: k,
      when,
      error: () => {
        dead = world.logA.inject({ op: ALL_OPS, times: Infinity });
        return new SimulatedCrash(`process died ${when} store write #${k}`);
      },
    });
    return {
      fired: () => trigger.fired() > 0,
      disarm: () => {
        trigger.remove();
        (dead as FaultHandle | null)?.remove();
      },
    };
  }

  /**
   * Run takeovers until the lease is released. Primary activation is driven only from a witnessed
   * COMMIT; otherwise recovery stops and reports `blockedUnwitnessed`. No operator action happens
   * in here.
   */
  async function recoverUntilResolved(
    world: ChaosWorld,
    label: string,
    opId = OP,
  ): Promise<{ statuses: string[]; wedged: Settled<unknown> | null; blockedUnwitnessed: boolean }> {
    const statuses: string[] = [];
    for (let attempt = 0; attempt < 6 && (await world.logA.peek(SHELL_LEASE_KEY)); attempt++) {
      const step = `${label} takeover #${attempt + 1}`;
      const r = await settle(takeover(world));
      await assertShellAndLeaseInvariant(world, step, opId);
      if (!r.ok) return { statuses, wedged: r, blockedUnwitnessed: false };
      statuses[statuses.length] = r.value.status;
      if (r.value.status === "blocked_pending_primary_activation") {
        if (!(await witnessedCommit(world, opId)).ok) return { statuses, wedged: null, blockedUnwitnessed: true };
        await driveActivation(world, opId);
        await assertShellAndLeaseInvariant(world, `${step} activation`, opId);
      }
    }
    return { statuses, wedged: null, blockedUnwitnessed: false };
  }

  /** A newly minted takeover credential: never one that a previous holder used. */
  function freshCredential(world: ChaosWorld): { newToken: string; newTokenId: string } {
    const newToken = "fixture-takeover-token-2";
    world.vercel.addToken(newToken, "takeover-2");
    return { newToken, newTokenId: "takeover-2" };
  }

  /** The settlement gate ran out of polls on a job the provider never reported. */
  function expectFrozen(r: Settled<unknown>): void {
    expect(r.ok).toBe(false);
    const error = (r as { error: Error }).error;
    expect(error).toBeInstanceOf(SettlementFreezeError);
    expect(error.message).toContain("did not settle within 10 polls");
  }

  /** Store proxy with awaitable hooks, to land another process's work between two exact writes. */
  class HookedStore implements ConditionalObjectStore {
    afterPut: ((key: string, body: string) => Promise<void>) | null = null;
    constructor(private readonly inner: ConditionalObjectStore) {}
    get(key: string): Promise<StoredObject | null> {
      return this.inner.get(key);
    }
    list(prefix: string): Promise<string[]> {
      return this.inner.list(prefix);
    }
    async putIfAbsent(key: string, body: string): Promise<StoredObject> {
      const stored = await this.inner.putIfAbsent(key, body);
      await this.afterPut?.(key, body);
      return stored;
    }
    async putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject> {
      const stored = await this.inner.putIfMatch(key, body, expectedEtag);
      await this.afterPut?.(key, body);
      return stored;
    }
    deleteIfMatch(key: string, expectedEtag: string): Promise<void> {
      return this.inner.deleteIfMatch(key, expectedEtag);
    }
  }

  /** Crash the publication at a store fault and return the world in its post-crash state. */
  async function crashedWorld(rule: Parameters<ChaosWorld["logA"]["inject"]>[0]): Promise<ChaosWorld> {
    const world = newWorld();
    world.logA.inject(rule);
    await expect(publish(world, makeApproval())).rejects.toBeInstanceOf(SimulatedCrash);
    return world;
  }

  // ---------------------------------------------------------------------------------------------

  describe("Drill 2: crash before PROPOSE -> takeover seals ABORT(op_id, ref_intent_id)", () => {
    it("shell settled, crash before the payload blob: takeover aborts by intent id and rolls back", async () => {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });

      // Post-crash: shell is on the new deployment, the lease is held, the ledger is untouched.
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      expect((await readLease(world))).toMatchObject({ lease_generation: 1, holder_id: "publisher-1" });
      expect((await readLease(world))!.intent).toMatchObject({ op_id: OP, intent_id: INTENT, action: "PROMOTE" });
      expect((await world.logA.keys("log/"))).toEqual([]);
      expect((await world.logA.keys("decisions/"))).toEqual([]);

      const result = await takeover(world);
      expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });

      const decision = (await readDecisions(world.logA)).get(OP)!.record;
      expect(decision.decision).toBe("ABORT");
      expect(decision.ref_intent_id).toBe(INTENT);
      expect(decision.ref_seq).toBeUndefined();

      const log = (await readLog(world.logA));
      expect(log.map((e) => e.kind)).toEqual(["ABORT", "RESTRICT"]);
      expect(log[0]).toMatchObject({ op_id: OP, ref_intent_id: INTENT });
      expect(log[0]!.ref_seq).toBeUndefined();
      await expectDecisionHash(world, "pre-PROPOSE ABORT");
      expect(log[1]).toMatchObject({ op_type: "EPOCH_INCREMENT", epoch: 2 });
      expect((await world.witness.peekHead())?.seq).toBe(2);

      expect((await readLease(world))).toBeNull();
      expect(world.vercel.productionDeploymentId).toBe("dpl-A");
      expect(world.primary.revertCalls).toEqual([2]);
      expect(world.vercel.mutationCalls().map((c) => `${c.method}:${c.tokenLabel}:${c.result}`)).toEqual([
        "promote:release:202",
        "rollback:takeover:201",
      ]);
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);

      // The crashed publisher wakes up late and retries its grant: nothing may get through.
      const late = world.newLedger();
      const before = stateDigest(await late.reconstruct());
      await expect(
        late.proposeGrant({ epoch: 1, op_id: OP, op_type: "EDITION_POINTER_SET", payload: pointerPayload(EDITION) }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      await expect(late.commitGrant({ epoch: 1, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(PreconditionFailedError);
      await expect(late.commitGrant({ epoch: 2, op_id: OP, ref_seq: 3 })).rejects.toBeInstanceOf(PreconditionFailedError);
      const after = await late.reconstruct();
      expect(stateDigest(after)).toBe(before);
      expect(after.editions.has(EDITION)).toBe(false);
      expect((await readLog(world.logA)).filter((e) => e.kind === "PROPOSE" || e.kind === "COMMIT")).toEqual([]);
      evidence.pre_propose_abort = { decision: decision.decision, ref: "ref_intent_id", takeover: result.status };
    });

    it("a delayed PROPOSE that does land after a sealed pre-PROPOSE ABORT can never be committed", async () => {
      const world = newWorld();
      await world.ledger.abortGrant({ epoch: 1, op_id: OP, ref_intent_id: INTENT });

      // proposeGrant does not consult the decision mutex, so the late PROPOSE is sequenced ...
      const late = world.newLedger();
      const prop = await late.proposeGrant({
        epoch: 1,
        op_id: OP,
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(EDITION),
      });
      expect(prop.entry.seq).toBe(2);

      // ... but the mutex is already ABORT, so COMMIT is rejected with 412 and a second ABORT too.
      const commitErr = await settle(late.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));
      expect(commitErr.ok).toBe(false);
      expect((commitErr as { error: PreconditionFailedError }).error).toBeInstanceOf(PreconditionFailedError);
      expect((commitErr as { error: PreconditionFailedError }).error.status).toBe(412);
      await expect(late.abortGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );

      const reconciled = await late.reconcilePendingDecisions(1);
      expect(reconciled).toEqual({ drivenCommits: [], drivenAborts: [] });
      const state = await late.reconstruct();
      expect(state.editions.has(EDITION)).toBe(false);
      expect(state.pendingLogACommits.size).toBe(0);
      expect(resolvePlay(state, { editionId: EDITION })).toEqual({ allowed: false, reason: "unavailable" });
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(auditViolations(audit)).toEqual([]);
      expect(audit).toMatchObject({ proposals: 1, commits: 0, aborts: 1, decisions: 1 });
    });

    it("crash after the payload blob upload but before the PROPOSE entry: still a pre-PROPOSE ABORT", async () => {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "after" });
      expect((await world.logA.keys("payloads/"))).toHaveLength(1);
      expect((await world.logA.keys("log/"))).toEqual([]);

      const result = await takeover(world);
      expect(result.status).toBe("rolled_back");
      const decision = (await readDecisions(world.logA)).get(OP)!.record;
      expect(decision).toMatchObject({ decision: "ABORT", ref_intent_id: INTENT });
      expect(decision.ref_seq).toBeUndefined();

      // The orphan blob is inert: no PROPOSE references it, and reconstruct never activates it.
      expect((await world.logA.keys("payloads/"))).toHaveLength(1);
      expect(await editionPlayable(world)).toBe(false);
      expect((await readLease(world))).toBeNull();
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);
    });
  });

  describe("Drill 2: crash between PROPOSE and the decision", () => {
    it("PROPOSE witnessed, crash before decisions/<op_id>.json: takeover seals ABORT with ref_seq", async () => {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "decisions/", when: "before" });
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE"]);
      expect((await world.witness.peekHead())?.seq).toBe(1);
      expect(await editionPlayable(world)).toBe(false);

      const result = await takeover(world);
      expect(result.status).toBe("rolled_back");
      const decision = (await readDecisions(world.logA)).get(OP)!.record;
      expect(decision).toMatchObject({ decision: "ABORT", ref_seq: 1 });
      expect(decision.ref_intent_id).toBeUndefined();
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE", "ABORT", "RESTRICT"]);
      await expectDecisionHash(world, "post-PROPOSE ABORT");

      // The delayed COMMIT from the dead publisher is rejected by the mutex.
      await expect(world.newLedger().commitGrant({ epoch: 2, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );
      expect(await editionPlayable(world)).toBe(false);
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);
    });

    it("PROPOSE in Log A but never witnessed: takeover still aborts it and the witness catches up", async () => {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "log/seq-", match: isKind("PROPOSE"), when: "after" });
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE"]);
      expect((await world.witness.peekHead())).toBeNull();

      const result = await takeover(world);
      expect(result.status).toBe("rolled_back");
      expect((await readDecisions(world.logA)).get(OP)!.record).toMatchObject({ decision: "ABORT", ref_seq: 1 });
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(auditViolations(audit)).toEqual([]);
      expect(audit.unwitnessedDecisions).toEqual([]);
      expect((await world.witness.peekHead())?.seq).toBe(audit.entries);
      expect(await editionPlayable(world)).toBe(false);
    });
  });

  describe("Drill 2: orphaned decision (COMMIT mutex written, sequenced Log A COMMIT missing)", () => {
    it("reconcile drives the orphan forward exactly once, never to ABORT", async () => {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "decisions/", when: "after" });

      const orphaned = await world.newLedger().reconstruct();
      expect([...orphaned.orphanedDecisions.keys()]).toEqual([OP]);
      expect(orphaned.pendingLogACommits.has(OP)).toBe(true);
      expect(orphaned.editions.has(EDITION)).toBe(false);
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE"]);

      // The decision is irrevocable: an ABORT is rejected with 412 before and after reconcile.
      await expect(world.newLedger().abortGrant({ epoch: 1, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );

      const first = await takeover(world);
      expect(first).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [OP] });
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE", "COMMIT"]);
      expect((await readLog(world.logA))[1]).toMatchObject({ op_id: OP, ref_seq: 1 });
      await expectDecisionHash(world, "driven COMMIT");
      expect((await world.witness.peekHead())?.seq).toBe(2);
      expect(await assertActiveOnlyIfWitnessedCommit(world, "after reconcile")).toBe(true);
      expect(world.primary.pointers.has(EDITION)).toBe(false);

      // Reconciling again (another takeover, or a bare reconcile) appends nothing.
      const again = await takeover(world);
      expect(again).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [] });
      expect(await world.newLedger().reconcilePendingDecisions(1)).toEqual({ drivenCommits: [], drivenAborts: [] });
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(audit).toMatchObject({ commits: 1, aborts: 0, decisions: 1, orphanedDecisions: [], duplicateCommits: [] });
      expect(auditViolations(audit)).toEqual([]);
      await expect(world.newLedger().abortGrant({ epoch: 1, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );
      expect((await readLease(world))).toMatchObject({ lease_generation: 3, holder_id: "takeover-1", token_id: "takeover" });
      evidence.orphaned_decision = { driven: first.status, commits: audit.commits, aborts: audit.aborts };
    });

    it.each([1, 2, 3, 4, 5])("concurrent reconcilers, seed %i: one drives, no duplicate COMMIT", async (seed) => {
      const world = newWorld({ store: { interleave: { random: seededRandom(seed) } } });
      const ops = ["op-orphan-a", "op-orphan-b", "op-orphan-c"];
      for (const [i, op] of ops.entries()) {
        const prop = await world.ledger.proposeGrant({
          epoch: 1,
          op_id: op,
          op_type: "EDITION_POINTER_SET",
          payload: pointerPayload(`edition-orphan-${i}`),
        });
        await world.ledger.writeAtomicDecision({ op_id: op, decision: "COMMIT", ref_seq: prop.entry.seq });
      }
      expect((await auditLedger(world.logA, (await world.witness.peekHead()))).orphanedDecisions.sort()).toEqual(ops);

      const results = await Promise.all(
        [0, 1, 2, 3].map(() => world.newLedger().reconcilePendingDecisions(1)),
      );
      const driven = results.flatMap((r) => r.drivenCommits).sort();
      expect(driven).toEqual(ops);
      expect(results.flatMap((r) => r.drivenAborts)).toEqual([]);

      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(auditViolations(audit)).toEqual([]);
      expect(audit).toMatchObject({ commits: 3, aborts: 0, unwitnessedDecisions: [] });
      expect((await world.logA.peek(RECONCILE_LOCK_KEY))).toBeNull();
      const state = await world.newLedger().reconstruct();
      expect([...state.editions.keys()].sort()).toEqual(["edition-orphan-0", "edition-orphan-1", "edition-orphan-2"]);
      expect(state.pendingLogACommits.size).toBe(0);
    });
  });

  describe("Drill 2: a COMMIT decision is irrevocable before it is witnessed", () => {
    /** Orphaned COMMIT mutex, then the first takeover dies holding the reconcile lock. */
    async function orphanBehindStaleLock(): Promise<ChaosWorld> {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "decisions/", when: "after" });
      const death = armProcessDeath(world, 1, "before");
      await expect(takeover(world)).rejects.toBeInstanceOf(SimulatedCrash);
      death.disarm();
      expect(await world.logA.peek(RECONCILE_LOCK_KEY)).not.toBeNull();
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE"]);
      return world;
    }

    it("recovery never activates it: blocked with the lease until an operator clears the dead lock", async () => {
      const world = await orphanBehindStaleLock();
      await assertShellAndLeaseInvariant(world, "post-crash");
      await expect(driveActivation(world)).rejects.toThrow("refusing to activate op-pub-1: 0 sequenced COMMIT entries");

      const automatic = await recoverUntilResolved(world, "stale lock");
      expect(automatic).toEqual({
        statuses: ["blocked_pending_primary_activation"],
        wedged: null,
        blockedUnwitnessed: true,
      });
      expect(world.primary.pointers.has(EDITION)).toBe(false);
      expect(await readLease(world)).not.toBeNull();
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");

      // Manual repair, reported apart from automated recovery.
      expect(await world.logA.destroy(RECONCILE_LOCK_KEY)).toBe(true);
      const repaired = await recoverUntilResolved(world, "after manual repair");
      expect(repaired.statuses).toEqual(["blocked_pending_primary_activation", "rolled_back"]);
      expect(await readLease(world)).toBeNull();
      await expectDecisionHash(world, "after manual repair");
      expect(auditViolations(await auditLedger(world.logA, await world.witness.peekHead()))).toEqual([]);
      evidence.manual_repair = { automated_recovery: "blocked_with_lease", operator_action: "clear reconcile lock" };
    });

    /** A primary that reports activation although Witness B never confirmed the COMMIT. */
    async function falselyActivated(): Promise<ChaosWorld> {
      const world = await orphanBehindStaleLock();
      await activateFromProposal(world);
      expect((await witnessedCommit(world)).ok).toBe(false);
      return world;
    }

    unresolved({
      guarantee:
        "a takeover neither rolls back the shell nor releases the lease over a COMMIT that Witness B has not confirmed, even if the primary reports activation",
      today: "the takeover trusts the primary alone, rolls back and releases the lease with the COMMIT still unsequenced",
      holds: async () => {
        const world = await falselyActivated();
        await settle(takeover(world));
        expect(await readLease(world)).not.toBeNull();
        expect(world.vercel.productionDeploymentId).toBe("dpl-B");
        expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
      },
      observed: async () => {
        const world = await falselyActivated();
        expect(await takeover(world)).toEqual({
          status: "rolled_back",
          opId: OP,
          newEpoch: 2,
          productionDeploymentId: "dpl-A",
        });
        expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE", "RESTRICT"]);
        expect((await auditLedger(world.logA, await world.witness.peekHead())).orphanedDecisions).toEqual([OP]);
        expect(world.vercel.productionDeploymentId).toBe("dpl-A");
        expect(await readLease(world)).toBeNull();
      },
    });
  });

  describe("Drill 2: crash after Log-A COMMIT before Witness B", () => {
    it("Log-A-only COMMIT is forward-witnessed by the takeover, never aborted, inactive until witnessed", async () => {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "log/seq-", match: isKind("COMMIT"), when: "after" });
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE", "COMMIT"]);
      expect((await world.witness.peekHead())?.seq).toBe(1);

      const pending = await world.newLedger().reconstruct();
      expect(pending.pendingLogACommits.has(OP)).toBe(true);
      expect(pending.editions.has(EDITION)).toBe(false);
      expect(resolvePlay(pending, { editionId: EDITION }).allowed).toBe(false);
      await expect(world.newLedger().abortGrant({ epoch: 1, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(
        PreconditionFailedError,
      );

      const result = await takeover(world);
      expect(result).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [OP] });
      expect((await world.witness.peekHead())?.seq).toBe(2);
      expect(await assertActiveOnlyIfWitnessedCommit(world, "after forward witness")).toBe(true);
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(audit).toMatchObject({ commits: 1, aborts: 0, unwitnessedDecisions: [] });
      expect(auditViolations(audit)).toEqual([]);
    });

    it("Witness B outage at COMMIT: coordinator freezes with the lease; takeover fails closed until B returns", async () => {
      const world = newWorld();
      // Witness B goes down at the instant the COMMIT entry is written to Log A.
      world.logA.inject({
        op: "putIfAbsent",
        keyPrefix: "log/seq-",
        times: Infinity,
        match: (key, body) => {
          if (isKind("COMMIT")(key, body)) world.witness.unavailable = true;
          return false;
        },
      });
      await expect(publish(world, makeApproval())).rejects.toBeInstanceOf(SettlementFreezeError);
      world.logA.clearFaults();
      expect((await readLease(world))).toMatchObject({ lease_generation: 1, holder_id: "publisher-1" });
      expect(world.primary.pointers.has(EDITION)).toBe(false);

      // While B is down nothing can be reconstructed (fail closed) and the takeover cannot proceed.
      await expect(world.newLedger().reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
      const snapshot = [...(await world.logA.snapshot())];
      await expect(takeover(world)).rejects.toBeInstanceOf(InjectedFault);
      expect([...(await world.logA.snapshot())]).toEqual(snapshot);
      expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
      expect((await world.logA.peek(RECONCILE_LOCK_KEY))).toBeNull();

      world.witness.unavailable = false;
      expect((await world.newLedger().reconstruct()).editions.has(EDITION)).toBe(false);
      const result = await takeover(world);
      expect(result).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [OP] });
      expect(await assertActiveOnlyIfWitnessedCommit(world, "after B returned")).toBe(true);
      expect((await auditLedger(world.logA, (await world.witness.peekHead()))).commits).toBe(1);
    });

    it("witness applied but ack lost: the COMMIT is already dual-durable and nothing is re-driven", async () => {
      const world = newWorld();
      world.logA.inject({
        op: "putIfAbsent",
        keyPrefix: "log/seq-",
        times: Infinity,
        match: (key, body) => {
          if (isKind("COMMIT")(key, body)) world.witness.failNextCommitsAfterApply(1);
          return false;
        },
      });
      await expect(publish(world, makeApproval())).rejects.toBeInstanceOf(SettlementFreezeError);
      world.logA.clearFaults();

      // The publisher believes the witness lagged, yet Witness B holds the COMMIT head.
      expect((await world.witness.peekHead())?.seq).toBe(2);
      expect(world.witness.history.map((h) => h.seq)).toEqual([1, 2]);
      expect((await readLease(world))).not.toBeNull();
      expect(await assertActiveOnlyIfWitnessedCommit(world, "ack lost")).toBe(true);
      expect(world.primary.pointers.has(EDITION)).toBe(false);

      const result = await takeover(world);
      expect(result).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [] });
      expect(world.witness.history.map((h) => h.seq)).toEqual([1, 2]);
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(audit).toMatchObject({ commits: 1, aborts: 0, entries: 2 });
      expect(auditViolations(audit)).toEqual([]);
    });
  });

  describe("Drill 2: crash after Witness B before primary DB activation", () => {
    it("takeover is blocked until the primary shows the activation, then proceeds", async () => {
      const world = newWorld();
      const approval = makeApproval();
      world.primary.crashNextActivations = 1;
      await expect(publish(world, approval)).rejects.toBeInstanceOf(SimulatedCrash);

      expect((await world.witness.peekHead())?.seq).toBe(2);
      expect(await assertActiveOnlyIfWitnessedCommit(world, "post-crash")).toBe(true);
      expect(world.primary.pointers.has(EDITION)).toBe(false);
      expect(world.primary.consumedApprovals.has(approval.approval_id)).toBe(false);

      for (const generation of [2, 3]) {
        const blocked = await takeover(world);
        expect(blocked).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [] });
        expect((await readLease(world))).toMatchObject({ lease_generation: generation, holder_id: "takeover-1" });
        expect((await readLease(world))!.intent).toMatchObject({ op_id: OP, action: "PROMOTE" });
      }
      // Blocked takeovers never touch the shell, the epoch, or the primary pointers.
      expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      expect(world.primary.revertCalls).toEqual([]);
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE", "COMMIT"]);

      // A caller-supplied "it is activated" flag is ignored when a primary adapter is present.
      const lied = await takeover(world, { primaryPointerActivatedAndApprovalConsumed: true });
      expect(lied.status).toBe("blocked_pending_primary_activation");

      await driveActivation(world);
      expect(await world.primary.isPointerActivatedAndApprovalConsumed(approval.approval_id)).toBe(true);
      const result = await takeover(world);
      expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });
      expect(world.primary.revertCalls).toEqual([2]);
      expect(world.primary.trace.indexOf("activate")).toBeLessThan(world.primary.trace.indexOf("revertPointers:2"));
      expect((await readLease(world))).toBeNull();

      // The COMMIT stays the one terminal decision: the takeover never sealed an ABORT over it.
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(audit).toMatchObject({ commits: 1, aborts: 0, decisions: 1 });
      expect(auditViolations(audit)).toEqual([]);
      const state = await world.newLedger().reconstruct();
      expect(state.epoch).toBe(2);
      expect(state.consumedApprovals.has(approval.approval_id)).toBe(true);
      evidence.blocked_pending_primary_activation = { blocked_takeovers: 3, final: result.status };
    });
  });

  describe("Drill 2: delayed conflicting COMMIT / ABORT are rejected with 412", () => {
    async function expect412(p: Promise<unknown>): Promise<void> {
      const r = await settle(p);
      expect(r.ok).toBe(false);
      const err = (r as { error: unknown }).error;
      expect(err).toBeInstanceOf(PreconditionFailedError);
      expect((err as PreconditionFailedError).status).toBe(412);
    }

    it("COMMIT after ABORT: rejected, state and log unchanged", async () => {
      const world = newWorld();
      const prop = await world.ledger.proposeGrant({
        epoch: 1,
        op_id: OP,
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(EDITION),
      });
      await world.ledger.abortGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq });
      const digest = stateDigest(await world.ledger.reconstruct());
      const bucket = [...(await world.logA.snapshot())];
      const failuresBefore = world.logA.preconditionFailures;

      const late = world.newLedger();
      await expect412(late.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));
      await expect412(late.commitGrant({ epoch: 9, op_id: OP, ref_seq: prop.entry.seq }));
      await expect412(late.writeAtomicDecision({ op_id: OP, decision: "COMMIT", ref_seq: prop.entry.seq }));
      await expect412(late.abortGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));

      expect(world.logA.preconditionFailures).toBe(failuresBefore + 4);
      expect([...(await world.logA.snapshot())]).toEqual(bucket);
      const state = await late.reconstruct();
      expect(stateDigest(state)).toBe(digest);
      expect(state.editions.has(EDITION)).toBe(false);
      expect(await late.reconcilePendingDecisions(1)).toEqual({ drivenCommits: [], drivenAborts: [] });
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);
    });

    it("ABORT after COMMIT: rejected, the grant stays committed", async () => {
      const world = newWorld();
      const prop = await world.ledger.proposeGrant({
        epoch: 1,
        op_id: OP,
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(EDITION),
      });
      const commit = await world.ledger.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq });
      expect(commit.witnessed).toBe(true);
      const digest = stateDigest(await world.ledger.reconstruct());
      const bucket = [...(await world.logA.snapshot())];

      const late = world.newLedger();
      await expect412(late.abortGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));
      // An ABORT that names the wrong reference is rejected before it even reaches the mutex.
      await expect412(late.abortGrant({ epoch: 1, op_id: OP, ref_intent_id: INTENT }));
      await expect412(late.abortGrant({ epoch: 1, op_id: OP, ref_seq: 99 }));
      await expect412(late.writeAtomicDecision({ op_id: OP, decision: "ABORT", ref_seq: prop.entry.seq }));
      await expect412(late.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));

      expect([...(await world.logA.snapshot())]).toEqual(bucket);
      const state = await late.reconstruct();
      expect(stateDigest(state)).toBe(digest);
      expect(state.editions.has(EDITION)).toBe(true);
      expect((await readDecisions(world.logA)).get(OP)!.record.decision).toBe("COMMIT");
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);
    });

    it("racing COMMIT and ABORT for one op across seeds: exactly one wins, the loser gets 412", async () => {
      const outcomes: Record<string, number> = { COMMIT: 0, ABORT: 0 };
      for (let seed = 1; seed <= 12; seed++) {
        const world = newWorld({ store: { interleave: { random: seededRandom(seed) } } });
        const prop = await world.ledger.proposeGrant({
          epoch: 1,
          op_id: OP,
          op_type: "EDITION_POINTER_SET",
          payload: pointerPayload(EDITION),
        });
        const [commit, abort] = await Promise.all([
          settle(world.newLedger().commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq })),
          settle(world.newLedger().abortGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq })),
        ]);
        expect([commit.ok, abort.ok].filter(Boolean), `seed ${seed}`).toHaveLength(1);
        const loser = commit.ok ? abort : commit;
        expect((loser as { error: unknown }).error, `seed ${seed}`).toBeInstanceOf(PreconditionFailedError);

        await world.newLedger().reconcilePendingDecisions(1);
        const winner = (await readDecisions(world.logA)).get(OP)!.record.decision;
        outcomes[winner] = (outcomes[winner] ?? 0) + 1;
        const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
        expect(auditViolations(audit), `seed ${seed}`).toEqual([]);
        expect(audit.commits + audit.aborts, `seed ${seed}`).toBe(1);
        const state = await world.newLedger().reconstruct();
        expect(state.editions.has(EDITION), `seed ${seed}`).toBe(winner === "COMMIT");
      }
      evidence.commit_abort_race = outcomes;
    });
  });

  describe("Drill 2: primary DB destruction", () => {
    it("destroyed after a witnessed COMMIT: takeover is blocked while down, proceeds once restored from the ledger", async () => {
      const world = newWorld();
      const approval = makeApproval();
      world.primary.crashNextActivations = 1;
      await expect(publish(world, approval)).rejects.toBeInstanceOf(SimulatedCrash);
      world.primary.destroy();

      const blocked = await takeover(world, { primaryDbRecovered: false });
      expect(blocked).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [] });
      // Even an operator assertion cannot bypass the gate while the primary is declared down.
      const stillBlocked = await takeover(world, {
        primaryDbRecovered: false,
        primary: undefined,
        primaryPointerActivatedAndApprovalConsumed: true,
      });
      expect(stillBlocked.status).toBe("blocked_pending_primary_activation");
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
      expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE", "COMMIT"]);

      // Primary is rebuilt purely from Log A + Witness B; the committed pointer comes back with it.
      world.primary.restoreFrom(await world.newLedger().reconstruct());
      expect(world.primary.pointers.get(EDITION)?.approvalId).toBe(approval.approval_id);
      const result = await takeover(world);
      expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });
      expect(world.primary.revertCalls).toEqual([2]);
      expect((await readLease(world))).toBeNull();
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(audit).toMatchObject({ commits: 1, aborts: 0 });
      expect(auditViolations(audit)).toEqual([]);
    });

    it("destroyed before PROPOSE, ledger not hooked to the primary: emergency rollback skips the pointer revert", async () => {
      const world = newWorld({ withPrimaryHook: false });
      world.logA.inject({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
      await expect(publish(world, makeApproval())).rejects.toBeInstanceOf(SimulatedCrash);
      world.primary.destroy();
      const traceLength = world.primary.trace.length;

      const result = await takeover(world, { primaryDbRecovered: false });
      expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });
      expect(world.primary.trace.length).toBe(traceLength);
      expect(world.primary.revertCalls).toEqual([]);
      expect((await readDecisions(world.logA)).get(OP)!.record).toMatchObject({ decision: "ABORT", ref_intent_id: INTENT });
      expect((await readLease(world))).toBeNull();

      // The restored primary learns the new epoch and no edition from the ledger alone.
      const state = await world.newLedger().reconstruct();
      world.primary.restoreFrom(state);
      expect(world.primary.epoch).toBe(2);
      expect(world.primary.pointers.size).toBe(0);
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);
    });

    // D2-F4 is wiring dependent: the test above shows the unhooked ledger works. With the documented
    // wiring (PENDING_DURABLE is marked BEFORE Log A), the takeover replaces the lease with the
    // ROLLBACK intent and then recordRestriction(EPOCH_INCREMENT) throws from the primary hook. No
    // primary-down bypass is wired, so the rollback is never sent.
    async function hookedPrimaryDestroyed(): Promise<ChaosWorld> {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
      world.primary.destroy();
      return world;
    }

    unresolved({
      guarantee:
        "a primary-down bypass is wired, so primaryDbRecovered=false completes the emergency rollback with a hooked ledger",
      today: "the hooked ledger still calls the dead primary, so the rollback throws after taking the lease",
      holds: async () => {
        const world = await hookedPrimaryDestroyed();
        await takeover(world, { primaryDbRecovered: false });
        expect(world.vercel.productionDeploymentId).toBe("dpl-A");
        expect(await readLease(world)).toBeNull();
      },
      observed: async () => {
        const world = await hookedPrimaryDestroyed();
        const result = await settle(takeover(world, { primaryDbRecovered: false }));
        expect(result.ok).toBe(false);
        const error = (result as { error: Error }).error;
        expect(error).toBeInstanceOf(InjectedFault);
        expect(error.message).toBe("primary DB down");
        expect(await readLease(world)).toMatchObject({ lease_generation: 2, intent: { action: "ROLLBACK" } });
        expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
        expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      },
    });
  });

  describe("Drill 2: token-revoked takeover", () => {
    it("revoked or unregistered token: RevokedTokenError, zero mutations, lease retained, nothing sealed", async () => {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
      world.vercel.revokeToken(TOKENS.release, 401);
      const bucket = [...(await world.logA.snapshot())];
      const writes = { ...world.logA.opCounts };
      const witnessCommits = world.witness.history.length;
      const primaryTrace = world.primary.trace.length;

      const revoked = await settle(takeover(world, { newToken: TOKENS.release, newTokenId: "release" }));
      expect(revoked.ok).toBe(false);
      expect((revoked as { error: unknown }).error).toBeInstanceOf(RevokedTokenError);
      expect((revoked as { error: RevokedTokenError }).error.statusCode).toBe(401);

      const unregistered = await settle(takeover(world, { newToken: TOKENS.agent, newTokenId: "agent" }));
      expect((unregistered as { error: unknown }).error).toBeInstanceOf(RevokedTokenError);
      expect((unregistered as { error: RevokedTokenError }).error.statusCode).toBe(403);

      expect([...(await world.logA.snapshot())]).toEqual(bucket);
      expect(world.logA.opCounts.putIfAbsent).toBe(writes.putIfAbsent);
      expect(world.logA.opCounts.putIfMatch).toBe(writes.putIfMatch);
      expect(world.logA.opCounts.deleteIfMatch).toBe(writes.deleteIfMatch);
      expect(world.witness.history.length).toBe(witnessCommits);
      expect(world.primary.trace.length).toBe(primaryTrace);
      expect((await world.logA.keys("decisions/"))).toEqual([]);
      expect((await readLease(world))).toMatchObject({ lease_generation: 1, holder_id: "publisher-1", token_id: "release" });
      expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
      expect(world.vercel.calls.slice(-2).map((c) => c.result)).toEqual(["denied-401", "denied-403"]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");

      const result = await takeover(world);
      expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });
      expect((await readDecisions(world.logA)).get(OP)!.record).toMatchObject({ decision: "ABORT", ref_intent_id: INTENT });
      expect((await readLease(world))).toBeNull();
      expect(auditViolations((await auditLedger(world.logA, (await world.witness.peekHead()))))).toEqual([]);
      evidence.revoked_takeover = { denied: 2, mutations_while_denied: 0, final: result.status };
    });

    it("token revoked mid-takeover, before the lease is replaced: ABORT is sealed once and a valid token finishes", async () => {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
      let polls = 0;
      world.vercel.onPoll = () => {
        polls += 1;
        if (polls === 1) world.vercel.revokeToken(TOKENS.takeover, 403);
      };
      await expect(takeover(world)).rejects.toBeInstanceOf(RevokedTokenError);
      world.vercel.onPoll = null;

      // The ABORT was sealed (restricting direction only); the lease still names the settled PROMOTE.
      expect((await readDecisions(world.logA)).get(OP)!.record.decision).toBe("ABORT");
      expect((await readLease(world))).toMatchObject({ lease_generation: 1, holder_id: "publisher-1" });
      expect((await readLease(world))!.intent.action).toBe("PROMOTE");
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      expect(await editionPlayable(world)).toBe(false);

      const result = await takeover(world, freshCredential(world));
      expect(result.status).toBe("rolled_back");
      const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
      expect(audit).toMatchObject({ aborts: 1, commits: 0, decisions: 1 });
      expect(auditViolations(audit)).toEqual([]);
      expect((await readLease(world))).toBeNull();
    });

    // D2-F1c: the takeover token is revoked after the lease was replaced with the ROLLBACK intent
    // but before POST /rollback is accepted. The rejected dispatch is not persisted, so a later
    // takeover with a fresh credential (section 2.2) waits for a job that was never created.
    async function revokedAfterLeaseReplaced(): Promise<ChaosWorld> {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
      let polls = 0;
      world.vercel.onPoll = () => {
        polls += 1;
        if (polls === 2) world.vercel.revokeToken(TOKENS.takeover, 403);
      };
      await expect(takeover(world)).rejects.toBeInstanceOf(RevokedTokenError);
      world.vercel.onPoll = null;
      expect((await readLease(world))!.intent.action).toBe("ROLLBACK");
      expect(world.vercel.mutationCalls().filter((c) => c.method === "rollback" && c.result === "201")).toEqual([]);
      return world;
    }

    unresolved({
      guarantee:
        "a dispatch the provider rejected is persisted, so a takeover with a freshly minted credential completes the rollback",
      today: "a fresh-credential takeover freezes waiting for the rejected, never-created rollback job",
      holds: async () => {
        const world = await revokedAfterLeaseReplaced();
        await takeover(world, freshCredential(world));
        expect(world.vercel.productionDeploymentId).toBe("dpl-A");
        expect(await readLease(world)).toBeNull();
      },
      observed: async () => {
        const world = await revokedAfterLeaseReplaced();
        const retry = await settle(takeover(world, freshCredential(world)));
        expectFrozen(retry);
        expect(world.vercel.productionDeploymentId).toBe("dpl-B");
        expect((await readLease(world))!.intent.action).toBe("ROLLBACK");
      },
    });
  });

  // ---------------------------------------------------------------------------------------------
  // Systematic sweeps
  // ---------------------------------------------------------------------------------------------

  interface SweepCase {
    k: number;
    when: "before" | "after";
    crashed: boolean;
    publication: string;
    decision: string;
    statuses: string[];
    wedge: string | null;
    staleReconcileLock: boolean;
    /** Automated recovery stopped and an operator had to clear the dead reconcile lock. */
    manualRepair: boolean;
  }

  /** Shared end-state invariants. Returns the terminal decision for the op ("none" if never started). */
  async function assertEndState(world: ChaosWorld, label: string): Promise<string> {
    const audit = (await auditLedger(world.logA, (await world.witness.peekHead())));
    expect(auditViolations(audit), `${label}: audit`).toEqual([]);
    const sequenced = (await readLog(world.logA)).filter((e) => (e.kind === "COMMIT" || e.kind === "ABORT") && e.op_id === OP);
    const decision = (await readDecisions(world.logA)).get(OP)?.record.decision ?? "none";
    expect(sequenced.map((e) => e.kind), `${label}: one terminal sequenced decision`).toEqual(
      decision === "none" ? [] : [decision],
    );
    await expectDecisionHash(world, label);
    const active = await assertActiveOnlyIfWitnessedCommit(world, label);
    if (decision !== "COMMIT") expect(active, `${label}: no COMMIT, never active`).toBe(false);
    return decision;
  }

  async function forwardSweepCase(k: number, when: "before" | "after"): Promise<SweepCase> {
    const label = `forward k=${k} ${when}`;
    const world = newWorld();
    const death = armProcessDeath(world, k, when);
    const pub = await settle(publish(world, makeApproval()));
    const crashed = death.fired();
    death.disarm();
    expect(pub.ok, `${label}: publication succeeds only without a crash`).toBe(!crashed);
    if (!pub.ok) expect(pub.error, label).toBeInstanceOf(SimulatedCrash);

    // Immediately after the crash, before any recovery, access is never expanded early.
    await assertActiveOnlyIfWitnessedCommit(world, `${label} post-crash`);
    await assertShellAndLeaseInvariant(world, `${label} post-crash`);
    const promoteSent = world.vercel.mutationCalls().some((c) => c.method === "promote");

    const recovery = await recoverUntilResolved(world, label);
    expect(recovery.blockedUnwitnessed, `${label}: forward recovery witnesses every COMMIT`).toBe(false);
    let wedge: string | null = null;
    if (recovery.wedged) {
      // Known wedge (D2-F1a): the lease records a PROMOTE that was never sent.
      expect(recovery.wedged.ok ? null : recovery.wedged.error, label).toBeInstanceOf(SettlementFreezeError);
      expect(promoteSent, `${label}: only an unsent provider intent may wedge`).toBe(false);
      wedge = "unsent_promote_intent";
    } else {
      expect((await readLease(world)), `${label}: lease released`).toBeNull();
    }
    await world.newLedger().reconcilePendingDecisions(1);
    const decision = await assertEndState(world, label);
    if (wedge === null && (recovery.statuses.includes("rolled_back") || !promoteSent)) {
      expect(world.vercel.productionDeploymentId, `${label}: shell`).toBe("dpl-A");
    }
    return {
      k,
      when,
      crashed,
      publication: pub.ok ? pub.value.status : errorName(pub),
      decision,
      statuses: recovery.statuses,
      wedge,
      staleReconcileLock: (await world.logA.peek(RECONCILE_LOCK_KEY)) !== null,
      manualRepair: false,
    };
  }

  async function forwardSweep(): Promise<SweepCase[]> {
    const cases: SweepCase[] = [];
    // The fault-free publication performs 6 store writes; k=6 is the no-crash control.
    for (let k = 0; k <= 6; k++) {
      for (const when of ["before", "after"] as const) {
        cases[cases.length] = await forwardSweepCase(k, when);
      }
    }
    return cases;
  }

  type CrashBase = "pre_propose" | "orphaned_commit" | "post_witness";

  async function recoverySweepCase(base: CrashBase, k: number, when: "before" | "after"): Promise<SweepCase> {
    const label = `recovery ${base} k=${k} ${when}`;
    const world = newWorld();
    if (base === "pre_propose") world.logA.inject({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
    else if (base === "orphaned_commit") world.logA.inject({ op: "putIfAbsent", keyPrefix: "decisions/", when: "after" });
    else world.primary.crashNextActivations = 1;
    await expect(publish(world, makeApproval()), label).rejects.toBeInstanceOf(SimulatedCrash);
    if (base === "post_witness") await driveActivation(world);

    // First takeover process dies on its k-th store write.
    const death = armProcessDeath(world, k, when);
    const first = await settle(takeover(world));
    const crashed = death.fired();
    death.disarm();
    if (crashed) expect(first.ok ? null : first.error, label).toBeInstanceOf(SimulatedCrash);
    await assertActiveOnlyIfWitnessedCommit(world, `${label} post-crash`);
    await assertShellAndLeaseInvariant(world, `${label} post-crash`);
    if (first.ok && first.value.status === "blocked_pending_primary_activation" && (await witnessedCommit(world)).ok) {
      await driveActivation(world);
      await assertShellAndLeaseInvariant(world, `${label} first activation`);
    }

    const staleReconcileLock = (await world.logA.peek(RECONCILE_LOCK_KEY)) !== null;
    let recovery = await recoverUntilResolved(world, label);
    const manualRepair = recovery.blockedUnwitnessed;
    if (manualRepair) {
      // D2-F2: a dead reconciler's lock is never reclaimed. Automated recovery has stopped with the
      // lease held (asserted above). Only now does the operator clear the lock.
      expect(staleReconcileLock, `${label}: only the dead lock may block witnessing`).toBe(true);
      expect(await readLease(world), label).not.toBeNull();
      await world.logA.destroy(RECONCILE_LOCK_KEY);
      recovery = await recoverUntilResolved(world, `${label} after manual repair`);
      expect(recovery.blockedUnwitnessed, label).toBe(false);
    }

    let wedge: string | null = null;
    if (recovery.wedged) {
      // Known wedge (D2-F1b): the dead takeover left a ROLLBACK intent that was never sent.
      expect(recovery.wedged.ok ? null : recovery.wedged.error, label).toBeInstanceOf(SettlementFreezeError);
      expect((await readLease(world))?.intent.action, `${label}: only an unsent ROLLBACK intent may wedge`).toBe("ROLLBACK");
      expect(
        world.vercel.mutationCalls().some((c) => c.method === "rollback"),
        `${label}: rollback was never sent`,
      ).toBe(false);
      wedge = "unsent_rollback_intent";
    } else {
      expect(await readLease(world), `${label}: lease released`).toBeNull();
      expect(world.vercel.productionDeploymentId, `${label}: shell`).toBe("dpl-A");
    }

    await world.newLedger().reconcilePendingDecisions(1);
    if (staleReconcileLock && !manualRepair) {
      // The dead lock is harmless to this op but still blocks every later reconcile (D2-F2). Clear
      // it (operator action) to check that nothing else is broken, then reconcile again.
      expect(await world.logA.peek(RECONCILE_LOCK_KEY), label).not.toBeNull();
      await world.logA.destroy(RECONCILE_LOCK_KEY);
      await world.newLedger().reconcilePendingDecisions(1);
    }
    const decision = await assertEndState(world, label);
    expect(decision, `${label}: terminal decision`).toBe(base === "pre_propose" ? "ABORT" : "COMMIT");
    return {
      k,
      when,
      crashed,
      publication: `crashed:${base}`,
      decision,
      statuses: recovery.statuses,
      wedge,
      staleReconcileLock,
      manualRepair,
    };
  }

  async function recoverySweep(): Promise<SweepCase[]> {
    const cases: SweepCase[] = [];
    for (const base of ["pre_propose", "orphaned_commit", "post_witness"] as const) {
      for (let k = 0; k <= 8; k++) {
        for (const when of ["before", "after"] as const) {
          cases[cases.length] = await recoverySweepCase(base, k, when);
        }
      }
    }
    return cases;
  }

  const WEDGED_TAKEOVERS = [
    "crashed:pre_propose k=4 after",
    "crashed:pre_propose k=5 before",
    "crashed:pre_propose k=5 after",
    "crashed:post_witness k=2 after",
    "crashed:post_witness k=3 before",
    "crashed:post_witness k=3 after",
  ].map((c) => `${c}: unsent_rollback_intent`);

  describe("Drill 2: systematic crash sweeps (process death on the k-th store write)", () => {
    it("forward publication: for every k, before and after, safety holds and recovery reaches one terminal decision", async () => {
      const cases = await forwardSweep();
      const summary = cases.map((c) => `${c.k}${c.when[0]}:${c.decision}:${c.wedge ?? c.statuses.join(">")}`);

      // Writes: 0 lease, 1 payload blob, 2 PROPOSE, 3 decision mutex, 4 COMMIT, 5 lease release.
      const decisionOf = (k: number, when: string) => cases.find((c) => c.k === k && c.when === when)!.decision;
      expect(decisionOf(0, "before")).toBe("none");
      for (const [k, when] of [[1, "before"], [1, "after"], [2, "before"], [2, "after"], [3, "before"]] as const) {
        expect(decisionOf(k, when), `k=${k} ${when}`).toBe("ABORT");
      }
      for (const [k, when] of [[3, "after"], [4, "before"], [4, "after"], [5, "before"], [5, "after"], [6, "before"]] as const) {
        expect(decisionOf(k, when), `k=${k} ${when}`).toBe("COMMIT");
      }
      // The no-crash control really is the 7th write index, and it goes LIVE.
      expect(cases.filter((c) => c.k === 6).map((c) => [c.crashed, c.publication])).toEqual([
        [false, "LIVE_VERIFIED"],
        [false, "LIVE_VERIFIED"],
      ]);
      expect(cases.filter((c) => c.k < 6).every((c) => c.crashed)).toBe(true);
      // Every crash at or after the promote request is resolved by takeovers alone.
      expect(cases.filter((c) => c.wedge !== null).map((c) => `${c.k}${c.when[0]}`)).toEqual(["0a"]);
      expect(cases.some((c) => c.staleReconcileLock)).toBe(false);
      evidence.forward_sweep = { cases: cases.length, wedged: cases.filter((c) => c.wedge).length, summary };
    });

    it("takeover crash sweep: a second takeover process keeps every safety invariant for every k", async () => {
      const cases = await recoverySweep();
      const crashedCases = cases.filter((c) => c.crashed);
      expect(crashedCases.length).toBeGreaterThan(20);
      // Every unresolved case is explained by a documented finding; nothing else may wedge.
      for (const c of cases) {
        if (c.wedge !== null) expect(c.wedge).toBe("unsent_rollback_intent");
      }
      expect(cases.some((c) => c.wedge === null && c.crashed)).toBe(true);
      // Manual repair is its own outcome, never counted as automated recovery.
      const manual = cases.filter((c) => c.manualRepair).map((c) => `${c.publication} k=${c.k} ${c.when}`);
      expect(manual).toEqual(["crashed:orphaned_commit k=0 after", "crashed:orphaned_commit k=1 before", "crashed:orphaned_commit k=1 after"]);
      evidence.recovery_sweep = {
        cases: cases.length,
        crashed: crashedCases.length,
        wedged_unsent_rollback_intent: cases.filter((c) => c.wedge).length,
        stale_reconcile_lock: cases.filter((c) => c.staleReconcileLock).length,
        manual_repair_required: manual,
      };
    });

    // Ambiguity must freeze (section 2.1). This holds today and any fix for D2-F1 must keep it.
    it("an ambiguous intent (promote timed out, outcome unknown) freezes: lease retained, no rollback", async () => {
      const world = newWorld();
      world.vercel.timeoutNext("promote", 1, false);
      await expect(publish(world, makeApproval())).rejects.toBeInstanceOf(InjectedFault);
      expectFrozen(await settle(takeover(world)));
      expect((await readLease(world))!.intent.action).toBe("PROMOTE");
      expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
    });

    const describeWedges = (cases: SweepCase[]) =>
      cases.filter((c) => c.wedge !== null).map((c) => `${c.publication} k=${c.k} ${c.when}: ${c.wedge}`);

    // D2-F1a: the publisher dies after acquiring the lease, before POST /promote. No phase is
    // recorded, so a takeover cannot tell "never sent" from "in flight" and freezes forever.
    unresolved({
      guarantee:
        "a PROMOTE durably proven never dispatched is resolved by a takeover; an ambiguous one stays frozen until durable proof or manual verification",
      today: "a publisher that died before POST /promote leaves a lease every takeover freezes on",
      holds: async () => {
        expect(describeWedges(await forwardSweep())).toEqual([]);
      },
      observed: async () => {
        expect(describeWedges(await forwardSweep())).toEqual(["SimulatedCrash k=0 after: unsent_promote_intent"]);
      },
    });

    // D2-F1b: the same gap on the takeover side. The ROLLBACK intent is written into the lease before
    // the EPOCH_INCREMENT and before POST /rollback.
    unresolved({
      guarantee:
        "a ROLLBACK durably proven never dispatched is resolved by a second takeover; an ambiguous one stays frozen until durable proof or manual verification",
      today: "a takeover that died between taking the lease and POST /rollback leaves an unresolvable lease",
      holds: async () => {
        expect(describeWedges(await recoverySweep())).toEqual([]);
      },
      observed: async () => {
        expect(describeWedges(await recoverySweep())).toEqual(WEDGED_TAKEOVERS);
      },
    });

    // D2-F1d: no crash needed. One Witness B blip during the takeover's EPOCH_INCREMENT.
    async function epochWitnessBlip(): Promise<ChaosWorld> {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
      world.logA.inject({
        op: "putIfAbsent",
        keyPrefix: "log/seq-",
        times: Infinity,
        match: (key, body) => {
          if (isKind("RESTRICT")(key, body)) world.witness.failNextCommits(1);
          return false;
        },
      });
      const first = await settle(takeover(world));
      expect(first.ok).toBe(false);
      expect((first as { error: Error }).error).toBeInstanceOf(SettlementFreezeError);
      expect((first as { error: Error }).error.message).toContain("EPOCH_INCREMENT to 2 was NOT confirmed by Witness B");
      world.logA.clearFaults();
      return world;
    }

    it("no rollback is sent while the takeover's EPOCH_INCREMENT is unwitnessed", async () => {
      const world = await epochWitnessBlip();
      expect((await readLease(world))!.intent.action).toBe("ROLLBACK");
      expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    });

    unresolved({
      guarantee:
        "the takeover records a durable pre-dispatch phase, so a retry confirms the epoch and then sends the rollback",
      today: "a retry after an unwitnessed EPOCH_INCREMENT freezes on the never-sent rollback",
      holds: async () => {
        const world = await epochWitnessBlip();
        await takeover(world);
        expect(world.vercel.productionDeploymentId).toBe("dpl-A");
        expect(await readLease(world)).toBeNull();
      },
      observed: async () => {
        const world = await epochWitnessBlip();
        expectFrozen(await settle(takeover(world)));
        expect(world.vercel.productionDeploymentId).toBe("dpl-B");
        expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
      },
    });
  });

  describe("Drill 2: findings on the reconcile path", () => {
    // D2-F2: locks/wal-reconcile.json has no owner, TTL or fencing. A reconciler that dies holding it
    // (here on the Log A append that would sequence the orphaned COMMIT) leaves it forever, and every
    // later reconcile returns empty lists as if there were nothing to do.
    async function deadReconciler(): Promise<ChaosWorld> {
      const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "decisions/", when: "after" });
      // Writes of the first takeover: 0 reconcile lock, 1 COMMIT append (dies here, before it lands).
      const death = armProcessDeath(world, 1, "before");
      await expect(takeover(world)).rejects.toBeInstanceOf(SimulatedCrash);
      death.disarm();
      expect(await world.logA.peek(RECONCILE_LOCK_KEY)).not.toBeNull();
      expect((await auditLedger(world.logA, await world.witness.peekHead())).orphanedDecisions).toEqual([OP]);
      world.clock.advance(10 * 60 * 1000);
      return world;
    }

    unresolved({
      guarantee: "a dead reconciler's lock is reclaimed by fenced expiry, and a busy lock is reported explicitly",
      today: "the dead lock never expires and later reconciles silently do nothing",
      holds: async () => {
        const world = await deadReconciler();
        await world.newLedger().reconcilePendingDecisions(1);
        const audit = await auditLedger(world.logA, await world.witness.peekHead());
        expect(audit.orphanedDecisions).toEqual([]);
        expect(audit.commits).toBe(1);
      },
      observed: async () => {
        const world = await deadReconciler();
        expect(await world.newLedger().reconcilePendingDecisions(1)).toEqual({ drivenCommits: [], drivenAborts: [] });
        expect((await auditLedger(world.logA, await world.witness.peekHead())).orphanedDecisions).toEqual([OP]);
        expect(await world.logA.peek(RECONCILE_LOCK_KEY)).not.toBeNull();
      },
    });

    // D2-F3: the reconcile lock excludes other reconcilers only, not a slow committer. A reconciler
    // that runs between the decision mutex and the COMMIT append sequences the COMMIT first.
    async function slowCommitterRacesReconciler(): Promise<ChaosWorld> {
      const world = newWorld();
      const hooked = new HookedStore(world.logA);
      const slowPublisher = new TwoPhaseLedger(hooked, world.witness, { now: world.clock.now, cipher: world.cipher });
      const prop = await slowPublisher.proposeGrant({
        epoch: 1,
        op_id: OP,
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(EDITION),
      });
      let reconcilerDrove: string[] = [];
      hooked.afterPut = async (key) => {
        if (key !== decisionKey(OP)) return;
        hooked.afterPut = null;
        reconcilerDrove = (await world.newLedger().reconcilePendingDecisions(1)).drivenCommits;
      };
      await settle(slowPublisher.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));
      expect(reconcilerDrove).toEqual([OP]);
      return world;
    }

    unresolved({
      guarantee: "decision sequencing is idempotent across writers: one sequenced COMMIT per op",
      today: "a delayed committer appends a second COMMIT and the ledger can no longer be reconstructed",
      holds: async () => {
        const world = await slowCommitterRacesReconciler();
        const audit = await auditLedger(world.logA, await world.witness.peekHead());
        expect(audit.duplicateCommits).toEqual([]);
        expect(audit.commits).toBe(1);
        const state = await world.newLedger().reconstruct();
        expect(state.editions.has(EDITION)).toBe(true);
      },
      observed: async () => {
        const world = await slowCommitterRacesReconciler();
        const audit = await auditLedger(world.logA, await world.witness.peekHead());
        expect(audit.duplicateCommits).toEqual([OP]);
        expect(audit.commits).toBe(2);
        await expect(world.newLedger().reconstruct()).rejects.toThrow("Duplicate sequenced decision for op_id op-pub-1");
      },
    });

    // D2-F5: a delayed PROPOSE lands between the pre-PROPOSE ABORT mutex and its sequenced ABORT.
    // Replay failing closed on that chain is correct; the gap is that nothing stops it being written.
    async function proposeInsideAbortWindow(): Promise<ChaosWorld> {
      const world = newWorld();
      const hooked = new HookedStore(world.logA);
      const takeoverLedger = new TwoPhaseLedger(hooked, world.witness, { now: world.clock.now, cipher: world.cipher });
      let fired = false;
      hooked.afterPut = async (key) => {
        if (key !== decisionKey(OP)) return;
        hooked.afterPut = null;
        fired = true;
        // A fenced implementation may reject this late proposal.
        await settle(
          world.newLedger().proposeGrant({
            epoch: 1,
            op_id: OP,
            op_type: "EDITION_POINTER_SET",
            payload: pointerPayload(EDITION),
          }),
        );
      };
      await takeoverLedger.abortGrant({ epoch: 1, op_id: OP, ref_intent_id: INTENT });
      expect(fired).toBe(true);
      return world;
    }

    unresolved({
      guarantee: "proposal and abort creation are fenced, so the ledger never holds a malformed PROPOSE/ABORT chain",
      today: "the delayed PROPOSE is sequenced before the intent-referenced ABORT and replay fails closed",
      holds: async () => {
        const world = await proposeInsideAbortWindow();
        const state = await world.newLedger().reconstruct();
        expect(state.editions.has(EDITION)).toBe(false);
      },
      observed: async () => {
        const world = await proposeInsideAbortWindow();
        expect((await readLog(world.logA)).map((e) => e.kind)).toEqual(["PROPOSE", "ABORT"]);
        const state = await settle(world.newLedger().reconstruct());
        expect(state.ok).toBe(false);
        const error = (state as { error: Error }).error;
        expect(error).toBeInstanceOf(RecoveryFailClosedError);
        expect(error.message).toContain("ABORT op-pub-1 ref_seq mismatch");
      },
    });
  });
}
