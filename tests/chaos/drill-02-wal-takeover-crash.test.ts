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
 * Tests declared with `finding(...)` document genuine gaps in src. They keep the correct
 * assertion and are registered as `it.fails`. Run with CHAOS_SHOW_FINDINGS=1 to see them fail
 * with their real assertion messages.
 */
import { afterAll, describe, expect, it } from "vitest";
import { ApprovalEnvelope, ExternalShellLeaseSchema } from "../../src/contract/jan-v1-contract.js";
import {
  RevokedTokenError,
  SHELL_LEASE_KEY,
  SerializedShellCoordinator,
  SettlementFreezeError,
} from "../../src/coordinator/vercel.js";
import {
  ConditionalObjectStore,
  PreconditionFailedError,
  RecoveryFailClosedError,
  StoredObject,
  TwoPhaseLedger,
  decisionKey,
} from "../../src/ledger/wal.js";
import {
  ChaosWorld,
  FaultHandle,
  InjectedFault,
  PROJECT_ID,
  SimulatedCrash,
  StoreOp,
  TOKENS,
  auditLedger,
  auditViolations,
  makeApproval,
  makeWorld,
  pointerPayload,
  readDecisions,
  readLog,
  recordEvidence,
  resolvePlay,
  seededRandom,
  stateDigest,
} from "./support/index.js";

const finding = process.env.CHAOS_SHOW_FINDINGS ? it : it.fails;

const EDITION = "edition-fixture-1";
const OP = "op-pub-1";
const INTENT = "intent-pub-1";
const RECONCILE_LOCK_KEY = "locks/wal-reconcile.json";
const WRITE_OPS: StoreOp[] = ["putIfAbsent", "putIfMatch", "deleteIfMatch"];
const ALL_OPS: StoreOp[] = ["get", "list", ...WRITE_OPS];

const evidence: Record<string, unknown> = {};

afterAll(() => {
  recordEvidence("drill-02-wal-takeover-crash", evidence);
});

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

function readLease(world: ChaosWorld) {
  const raw = world.logA.peek(SHELL_LEASE_KEY);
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

/** Models the primary activation worker driving an irrevocable COMMIT into the primary DB. */
async function driveActivation(world: ChaosWorld, opId = OP): Promise<void> {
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

/** Grant-safety invariant: the edition is only ever in the active set with a WITNESSED COMMIT. */
async function assertActiveOnlyIfWitnessedCommit(world: ChaosWorld, label: string, opId = OP): Promise<boolean> {
  const state = await world.newLedger().reconstruct();
  const active = state.editions.has(EDITION);
  if (active) {
    const decision = readDecisions(world.logA).get(opId);
    expect(decision?.record.decision, `${label}: active edition needs a COMMIT mutex`).toBe("COMMIT");
    const commit = readLog(world.logA).find((e) => e.kind === "COMMIT" && e.op_id === opId);
    expect(commit, `${label}: active edition needs a sequenced COMMIT`).toBeDefined();
    expect(commit!.seq, `${label}: COMMIT must be witnessed`).toBeLessThanOrEqual(world.witness.peekHead()?.seq ?? 0);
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

/** Run takeovers (driving primary activation when blocked) until the lease is released. */
async function recoverUntilResolved(
  world: ChaosWorld,
  opId = OP,
): Promise<{ statuses: string[]; wedged: Settled<unknown> | null }> {
  const statuses: string[] = [];
  for (let attempt = 0; attempt < 6 && world.logA.peek(SHELL_LEASE_KEY); attempt++) {
    const r = await settle(takeover(world));
    if (!r.ok) return { statuses, wedged: r };
    statuses[statuses.length] = r.value.status;
    if (r.value.status === "blocked_pending_primary_activation") {
      await assertActiveOnlyIfWitnessedCommit(world, "while blocked", opId);
      await driveActivation(world, opId);
    }
  }
  return { statuses, wedged: null };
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
  const world = makeWorld();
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
    expect(readLease(world)).toMatchObject({ lease_generation: 1, holder_id: "publisher-1" });
    expect(readLease(world)!.intent).toMatchObject({ op_id: OP, intent_id: INTENT, action: "PROMOTE" });
    expect(world.logA.keys("log/")).toEqual([]);
    expect(world.logA.keys("decisions/")).toEqual([]);

    const result = await takeover(world);
    expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });

    const decision = readDecisions(world.logA).get(OP)!.record;
    expect(decision.decision).toBe("ABORT");
    expect(decision.ref_intent_id).toBe(INTENT);
    expect(decision.ref_seq).toBeUndefined();

    const log = readLog(world.logA);
    expect(log.map((e) => e.kind)).toEqual(["ABORT", "RESTRICT"]);
    expect(log[0]).toMatchObject({ op_id: OP, ref_intent_id: INTENT });
    expect(log[0]!.ref_seq).toBeUndefined();
    expect(log[1]).toMatchObject({ op_type: "EPOCH_INCREMENT", epoch: 2 });
    expect(world.witness.peekHead()?.seq).toBe(2);

    expect(readLease(world)).toBeNull();
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(world.primary.revertCalls).toEqual([2]);
    expect(world.vercel.mutationCalls().map((c) => `${c.method}:${c.tokenLabel}:${c.result}`)).toEqual([
      "promote:release:202",
      "rollback:takeover:201",
    ]);
    expect(auditViolations(auditLedger(world.logA, world.witness.peekHead()))).toEqual([]);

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
    expect(readLog(world.logA).filter((e) => e.kind === "PROPOSE" || e.kind === "COMMIT")).toEqual([]);
    evidence.pre_propose_abort = { decision: decision.decision, ref: "ref_intent_id", takeover: result.status };
  });

  it("a delayed PROPOSE that does land after a sealed pre-PROPOSE ABORT can never be committed", async () => {
    const world = makeWorld();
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
    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(auditViolations(audit)).toEqual([]);
    expect(audit).toMatchObject({ proposals: 1, commits: 0, aborts: 1, decisions: 1 });
  });

  it("crash after the payload blob upload but before the PROPOSE entry: still a pre-PROPOSE ABORT", async () => {
    const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "after" });
    expect(world.logA.keys("payloads/")).toHaveLength(1);
    expect(world.logA.keys("log/")).toEqual([]);

    const result = await takeover(world);
    expect(result.status).toBe("rolled_back");
    const decision = readDecisions(world.logA).get(OP)!.record;
    expect(decision).toMatchObject({ decision: "ABORT", ref_intent_id: INTENT });
    expect(decision.ref_seq).toBeUndefined();

    // The orphan blob is inert: no PROPOSE references it, and reconstruct never activates it.
    expect(world.logA.keys("payloads/")).toHaveLength(1);
    expect(await editionPlayable(world)).toBe(false);
    expect(readLease(world)).toBeNull();
    expect(auditViolations(auditLedger(world.logA, world.witness.peekHead()))).toEqual([]);
  });
});

describe("Drill 2: crash between PROPOSE and the decision", () => {
  it("PROPOSE witnessed, crash before decisions/<op_id>.json: takeover seals ABORT with ref_seq", async () => {
    const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "decisions/", when: "before" });
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE"]);
    expect(world.witness.peekHead()?.seq).toBe(1);
    expect(await editionPlayable(world)).toBe(false);

    const result = await takeover(world);
    expect(result.status).toBe("rolled_back");
    const decision = readDecisions(world.logA).get(OP)!.record;
    expect(decision).toMatchObject({ decision: "ABORT", ref_seq: 1 });
    expect(decision.ref_intent_id).toBeUndefined();
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE", "ABORT", "RESTRICT"]);

    // The delayed COMMIT from the dead publisher is rejected by the mutex.
    await expect(world.newLedger().commitGrant({ epoch: 2, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );
    expect(await editionPlayable(world)).toBe(false);
    expect(auditViolations(auditLedger(world.logA, world.witness.peekHead()))).toEqual([]);
  });

  it("PROPOSE in Log A but never witnessed: takeover still aborts it and the witness catches up", async () => {
    const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "log/seq-", match: isKind("PROPOSE"), when: "after" });
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE"]);
    expect(world.witness.peekHead()).toBeNull();

    const result = await takeover(world);
    expect(result.status).toBe("rolled_back");
    expect(readDecisions(world.logA).get(OP)!.record).toMatchObject({ decision: "ABORT", ref_seq: 1 });
    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(auditViolations(audit)).toEqual([]);
    expect(audit.unwitnessedDecisions).toEqual([]);
    expect(world.witness.peekHead()?.seq).toBe(audit.entries);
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
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE"]);

    // The decision is irrevocable: an ABORT is rejected with 412 before and after reconcile.
    await expect(world.newLedger().abortGrant({ epoch: 1, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );

    const first = await takeover(world);
    expect(first).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [OP] });
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE", "COMMIT"]);
    expect(readLog(world.logA)[1]).toMatchObject({ op_id: OP, ref_seq: 1 });
    expect(world.witness.peekHead()?.seq).toBe(2);
    expect(await assertActiveOnlyIfWitnessedCommit(world, "after reconcile")).toBe(true);
    expect(world.primary.pointers.has(EDITION)).toBe(false);

    // Reconciling again (another takeover, or a bare reconcile) appends nothing.
    const again = await takeover(world);
    expect(again).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [] });
    expect(await world.newLedger().reconcilePendingDecisions(1)).toEqual({ drivenCommits: [], drivenAborts: [] });
    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(audit).toMatchObject({ commits: 1, aborts: 0, decisions: 1, orphanedDecisions: [], duplicateCommits: [] });
    expect(auditViolations(audit)).toEqual([]);
    await expect(world.newLedger().abortGrant({ epoch: 1, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );
    expect(readLease(world)).toMatchObject({ lease_generation: 3, holder_id: "takeover-1", token_id: "takeover" });
    evidence.orphaned_decision = { driven: first.status, commits: audit.commits, aborts: audit.aborts };
  });

  it.each([1, 2, 3, 4, 5])("concurrent reconcilers, seed %i: one drives, no duplicate COMMIT", async (seed) => {
    const world = makeWorld({ store: { interleave: { random: seededRandom(seed) } } });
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
    expect(auditLedger(world.logA, world.witness.peekHead()).orphanedDecisions.sort()).toEqual(ops);

    const results = await Promise.all(
      [0, 1, 2, 3].map(() => world.newLedger().reconcilePendingDecisions(1)),
    );
    const driven = results.flatMap((r) => r.drivenCommits).sort();
    expect(driven).toEqual(ops);
    expect(results.flatMap((r) => r.drivenAborts)).toEqual([]);

    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(auditViolations(audit)).toEqual([]);
    expect(audit).toMatchObject({ commits: 3, aborts: 0, unwitnessedDecisions: [] });
    expect(world.logA.peek(RECONCILE_LOCK_KEY)).toBeNull();
    const state = await world.newLedger().reconstruct();
    expect([...state.editions.keys()].sort()).toEqual(["edition-orphan-0", "edition-orphan-1", "edition-orphan-2"]);
    expect(state.pendingLogACommits.size).toBe(0);
  });
});

describe("Drill 2: crash after Log-A COMMIT before Witness B", () => {
  it("Log-A-only COMMIT is forward-witnessed by the takeover, never aborted, inactive until witnessed", async () => {
    const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "log/seq-", match: isKind("COMMIT"), when: "after" });
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE", "COMMIT"]);
    expect(world.witness.peekHead()?.seq).toBe(1);

    const pending = await world.newLedger().reconstruct();
    expect(pending.pendingLogACommits.has(OP)).toBe(true);
    expect(pending.editions.has(EDITION)).toBe(false);
    expect(resolvePlay(pending, { editionId: EDITION }).allowed).toBe(false);
    await expect(world.newLedger().abortGrant({ epoch: 1, op_id: OP, ref_seq: 1 })).rejects.toBeInstanceOf(
      PreconditionFailedError,
    );

    const result = await takeover(world);
    expect(result).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [OP] });
    expect(world.witness.peekHead()?.seq).toBe(2);
    expect(await assertActiveOnlyIfWitnessedCommit(world, "after forward witness")).toBe(true);
    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(audit).toMatchObject({ commits: 1, aborts: 0, unwitnessedDecisions: [] });
    expect(auditViolations(audit)).toEqual([]);
  });

  it("Witness B outage at COMMIT: coordinator freezes with the lease; takeover fails closed until B returns", async () => {
    const world = makeWorld();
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
    expect(readLease(world)).toMatchObject({ lease_generation: 1, holder_id: "publisher-1" });
    expect(world.primary.pointers.has(EDITION)).toBe(false);

    // While B is down nothing can be reconstructed (fail closed) and the takeover cannot proceed.
    await expect(world.newLedger().reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    const snapshot = [...world.logA.snapshot()];
    await expect(takeover(world)).rejects.toBeInstanceOf(InjectedFault);
    expect([...world.logA.snapshot()]).toEqual(snapshot);
    expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
    expect(world.logA.peek(RECONCILE_LOCK_KEY)).toBeNull();

    world.witness.unavailable = false;
    expect((await world.newLedger().reconstruct()).editions.has(EDITION)).toBe(false);
    const result = await takeover(world);
    expect(result).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [OP] });
    expect(await assertActiveOnlyIfWitnessedCommit(world, "after B returned")).toBe(true);
    expect(auditLedger(world.logA, world.witness.peekHead()).commits).toBe(1);
  });

  it("witness applied but ack lost: the COMMIT is already dual-durable and nothing is re-driven", async () => {
    const world = makeWorld();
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
    expect(world.witness.peekHead()?.seq).toBe(2);
    expect(world.witness.history.map((h) => h.seq)).toEqual([1, 2]);
    expect(readLease(world)).not.toBeNull();
    expect(await assertActiveOnlyIfWitnessedCommit(world, "ack lost")).toBe(true);
    expect(world.primary.pointers.has(EDITION)).toBe(false);

    const result = await takeover(world);
    expect(result).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [] });
    expect(world.witness.history.map((h) => h.seq)).toEqual([1, 2]);
    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(audit).toMatchObject({ commits: 1, aborts: 0, entries: 2 });
    expect(auditViolations(audit)).toEqual([]);
  });
});

describe("Drill 2: crash after Witness B before primary DB activation", () => {
  it("takeover is blocked until the primary shows the activation, then proceeds", async () => {
    const world = makeWorld();
    const approval = makeApproval();
    world.primary.crashNextActivations = 1;
    await expect(publish(world, approval)).rejects.toBeInstanceOf(SimulatedCrash);

    expect(world.witness.peekHead()?.seq).toBe(2);
    expect(await assertActiveOnlyIfWitnessedCommit(world, "post-crash")).toBe(true);
    expect(world.primary.pointers.has(EDITION)).toBe(false);
    expect(world.primary.consumedApprovals.has(approval.approval_id)).toBe(false);

    for (const generation of [2, 3]) {
      const blocked = await takeover(world);
      expect(blocked).toEqual({ status: "blocked_pending_primary_activation", opId: OP, drivenCommits: [] });
      expect(readLease(world)).toMatchObject({ lease_generation: generation, holder_id: "takeover-1" });
      expect(readLease(world)!.intent).toMatchObject({ op_id: OP, action: "PROMOTE" });
    }
    // Blocked takeovers never touch the shell, the epoch, or the primary pointers.
    expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(world.primary.revertCalls).toEqual([]);
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE", "COMMIT"]);

    // A caller-supplied "it is activated" flag is ignored when a primary adapter is present.
    const lied = await takeover(world, { primaryPointerActivatedAndApprovalConsumed: true });
    expect(lied.status).toBe("blocked_pending_primary_activation");

    await driveActivation(world);
    expect(await world.primary.isPointerActivatedAndApprovalConsumed(approval.approval_id)).toBe(true);
    const result = await takeover(world);
    expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });
    expect(world.primary.revertCalls).toEqual([2]);
    expect(world.primary.trace.indexOf("activate")).toBeLessThan(world.primary.trace.indexOf("revertPointers:2"));
    expect(readLease(world)).toBeNull();

    // The COMMIT stays the one terminal decision: the takeover never sealed an ABORT over it.
    const audit = auditLedger(world.logA, world.witness.peekHead());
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
    const world = makeWorld();
    const prop = await world.ledger.proposeGrant({
      epoch: 1,
      op_id: OP,
      op_type: "EDITION_POINTER_SET",
      payload: pointerPayload(EDITION),
    });
    await world.ledger.abortGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq });
    const digest = stateDigest(await world.ledger.reconstruct());
    const bucket = [...world.logA.snapshot()];
    const failuresBefore = world.logA.preconditionFailures;

    const late = world.newLedger();
    await expect412(late.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));
    await expect412(late.commitGrant({ epoch: 9, op_id: OP, ref_seq: prop.entry.seq }));
    await expect412(late.writeAtomicDecision({ op_id: OP, decision: "COMMIT", ref_seq: prop.entry.seq }));
    await expect412(late.abortGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));

    expect(world.logA.preconditionFailures).toBe(failuresBefore + 4);
    expect([...world.logA.snapshot()]).toEqual(bucket);
    const state = await late.reconstruct();
    expect(stateDigest(state)).toBe(digest);
    expect(state.editions.has(EDITION)).toBe(false);
    expect(await late.reconcilePendingDecisions(1)).toEqual({ drivenCommits: [], drivenAborts: [] });
    expect(auditViolations(auditLedger(world.logA, world.witness.peekHead()))).toEqual([]);
  });

  it("ABORT after COMMIT: rejected, the grant stays committed", async () => {
    const world = makeWorld();
    const prop = await world.ledger.proposeGrant({
      epoch: 1,
      op_id: OP,
      op_type: "EDITION_POINTER_SET",
      payload: pointerPayload(EDITION),
    });
    const commit = await world.ledger.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq });
    expect(commit.witnessed).toBe(true);
    const digest = stateDigest(await world.ledger.reconstruct());
    const bucket = [...world.logA.snapshot()];

    const late = world.newLedger();
    await expect412(late.abortGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));
    // An ABORT that names the wrong reference is rejected before it even reaches the mutex.
    await expect412(late.abortGrant({ epoch: 1, op_id: OP, ref_intent_id: INTENT }));
    await expect412(late.abortGrant({ epoch: 1, op_id: OP, ref_seq: 99 }));
    await expect412(late.writeAtomicDecision({ op_id: OP, decision: "ABORT", ref_seq: prop.entry.seq }));
    await expect412(late.commitGrant({ epoch: 1, op_id: OP, ref_seq: prop.entry.seq }));

    expect([...world.logA.snapshot()]).toEqual(bucket);
    const state = await late.reconstruct();
    expect(stateDigest(state)).toBe(digest);
    expect(state.editions.has(EDITION)).toBe(true);
    expect(readDecisions(world.logA).get(OP)!.record.decision).toBe("COMMIT");
    expect(auditViolations(auditLedger(world.logA, world.witness.peekHead()))).toEqual([]);
  });

  it("racing COMMIT and ABORT for one op across seeds: exactly one wins, the loser gets 412", async () => {
    const outcomes: Record<string, number> = { COMMIT: 0, ABORT: 0 };
    for (let seed = 1; seed <= 12; seed++) {
      const world = makeWorld({ store: { interleave: { random: seededRandom(seed) } } });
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
      const winner = readDecisions(world.logA).get(OP)!.record.decision;
      outcomes[winner] = (outcomes[winner] ?? 0) + 1;
      const audit = auditLedger(world.logA, world.witness.peekHead());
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
    const world = makeWorld();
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
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE", "COMMIT"]);

    // Primary is rebuilt purely from Log A + Witness B; the committed pointer comes back with it.
    world.primary.restoreFrom(await world.newLedger().reconstruct());
    expect(world.primary.pointers.get(EDITION)?.approvalId).toBe(approval.approval_id);
    const result = await takeover(world);
    expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });
    expect(world.primary.revertCalls).toEqual([2]);
    expect(readLease(world)).toBeNull();
    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(audit).toMatchObject({ commits: 1, aborts: 0 });
    expect(auditViolations(audit)).toEqual([]);
  });

  it("destroyed before PROPOSE, ledger not hooked to the primary: emergency rollback skips the pointer revert", async () => {
    const world = makeWorld({ withPrimaryHook: false });
    world.logA.inject({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
    await expect(publish(world, makeApproval())).rejects.toBeInstanceOf(SimulatedCrash);
    world.primary.destroy();
    const traceLength = world.primary.trace.length;

    const result = await takeover(world, { primaryDbRecovered: false });
    expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });
    expect(world.primary.trace.length).toBe(traceLength);
    expect(world.primary.revertCalls).toEqual([]);
    expect(readDecisions(world.logA).get(OP)!.record).toMatchObject({ decision: "ABORT", ref_intent_id: INTENT });
    expect(readLease(world)).toBeNull();

    // The restored primary learns the new epoch and no edition from the ledger alone.
    const state = await world.newLedger().reconstruct();
    world.primary.restoreFrom(state);
    expect(world.primary.epoch).toBe(2);
    expect(world.primary.pointers.size).toBe(0);
    expect(auditViolations(auditLedger(world.logA, world.witness.peekHead()))).toEqual([]);
  });

  // FINDING: (D2-F4) With the ledger wired to a PrimaryDurableHook (the documented wiring:
  // PENDING_DURABLE is marked BEFORE Log A), the §2.4 primary-DB-down emergency rollback cannot
  // complete. recoverOrEmergencyRollback first replaces the lease with the ROLLBACK intent, then
  // calls recordRestriction(EPOCH_INCREMENT), whose markPendingDurable hook throws because the
  // primary is down. The rollback is never sent, the shell stays on the new deployment, and the
  // lease now holds an unsent ROLLBACK intent (see D2-F1), so it stays wedged even after the
  // primary is restored.
  finding("FINDING D2-F4: primary destroyed, hooked ledger: emergency rollback with primaryDbRecovered=false completes", async () => {
    const world = makeWorld();
    world.logA.inject({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
    await expect(publish(world, makeApproval())).rejects.toBeInstanceOf(SimulatedCrash);
    world.primary.destroy();

    const result = await settle(takeover(world, { primaryDbRecovered: false }));
    expect(errorName(result)).toBe("none");
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(readLease(world)).toBeNull();
  });
});

describe("Drill 2: token-revoked takeover", () => {
  it("revoked or unregistered token: RevokedTokenError, zero mutations, lease retained, nothing sealed", async () => {
    const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
    world.vercel.revokeToken(TOKENS.release, 401);
    const bucket = [...world.logA.snapshot()];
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

    expect([...world.logA.snapshot()]).toEqual(bucket);
    expect(world.logA.opCounts.putIfAbsent).toBe(writes.putIfAbsent);
    expect(world.logA.opCounts.putIfMatch).toBe(writes.putIfMatch);
    expect(world.logA.opCounts.deleteIfMatch).toBe(writes.deleteIfMatch);
    expect(world.witness.history.length).toBe(witnessCommits);
    expect(world.primary.trace.length).toBe(primaryTrace);
    expect(world.logA.keys("decisions/")).toEqual([]);
    expect(readLease(world)).toMatchObject({ lease_generation: 1, holder_id: "publisher-1", token_id: "release" });
    expect(world.vercel.mutationCalls().map((c) => c.method)).toEqual(["promote"]);
    expect(world.vercel.calls.slice(-2).map((c) => c.result)).toEqual(["denied-401", "denied-403"]);
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");

    const result = await takeover(world);
    expect(result).toEqual({ status: "rolled_back", opId: OP, newEpoch: 2, productionDeploymentId: "dpl-A" });
    expect(readDecisions(world.logA).get(OP)!.record).toMatchObject({ decision: "ABORT", ref_intent_id: INTENT });
    expect(readLease(world)).toBeNull();
    expect(auditViolations(auditLedger(world.logA, world.witness.peekHead()))).toEqual([]);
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
    expect(readDecisions(world.logA).get(OP)!.record.decision).toBe("ABORT");
    expect(readLease(world)).toMatchObject({ lease_generation: 1, holder_id: "publisher-1" });
    expect(readLease(world)!.intent.action).toBe("PROMOTE");
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");
    expect(await editionPlayable(world)).toBe(false);

    const result = await takeover(world, { newToken: TOKENS.release, newTokenId: "release" });
    expect(result.status).toBe("rolled_back");
    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(audit).toMatchObject({ aborts: 1, commits: 0, decisions: 1 });
    expect(auditViolations(audit)).toEqual([]);
    expect(readLease(world)).toBeNull();
  });

  // FINDING: (D2-F1, repro c) If the takeover token is revoked after the takeover has replaced the
  // lease with its ROLLBACK intent but before POST /rollback is accepted, the lease names a
  // provider mutation that was never sent. Every later takeover, even with a valid token, waits
  // for positive settlement of that never-sent job and throws SettlementFreezeError forever.
  finding("FINDING D2-F1c: token revoked after the lease was replaced: a later valid-token takeover completes", async () => {
    const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "payloads/", when: "before" });
    let polls = 0;
    world.vercel.onPoll = () => {
      polls += 1;
      if (polls === 2) world.vercel.revokeToken(TOKENS.takeover, 403);
    };
    await expect(takeover(world)).rejects.toBeInstanceOf(RevokedTokenError);
    world.vercel.onPoll = null;
    expect(readLease(world)!.intent.action).toBe("ROLLBACK");
    expect(world.vercel.mutationCalls().filter((c) => c.method === "rollback" && c.result === "201")).toEqual([]);

    const retry = await settle(takeover(world, { newToken: TOKENS.release, newTokenId: "release" }));
    expect(errorName(retry)).toBe("none");
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(readLease(world)).toBeNull();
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
}

/** Shared end-state invariants. Returns the terminal decision for the op ("none" if never started). */
async function assertEndState(world: ChaosWorld, label: string): Promise<string> {
  const audit = auditLedger(world.logA, world.witness.peekHead());
  expect(auditViolations(audit), `${label}: audit`).toEqual([]);
  const sequenced = readLog(world.logA).filter((e) => (e.kind === "COMMIT" || e.kind === "ABORT") && e.op_id === OP);
  const decision = readDecisions(world.logA).get(OP)?.record.decision ?? "none";
  expect(sequenced.map((e) => e.kind), `${label}: one terminal sequenced decision`).toEqual(
    decision === "none" ? [] : [decision],
  );
  const active = await assertActiveOnlyIfWitnessedCommit(world, label);
  if (decision !== "COMMIT") expect(active, `${label}: no COMMIT, never active`).toBe(false);
  return decision;
}

async function forwardSweepCase(k: number, when: "before" | "after"): Promise<SweepCase> {
  const label = `forward k=${k} ${when}`;
  const world = makeWorld();
  const death = armProcessDeath(world, k, when);
  const pub = await settle(publish(world, makeApproval()));
  const crashed = death.fired();
  death.disarm();
  expect(pub.ok, `${label}: publication succeeds only without a crash`).toBe(!crashed);
  if (!pub.ok) expect(pub.error, label).toBeInstanceOf(SimulatedCrash);

  // Immediately after the crash, before any recovery, access is never expanded early.
  await assertActiveOnlyIfWitnessedCommit(world, `${label} post-crash`);
  const promoteSent = world.vercel.mutationCalls().some((c) => c.method === "promote");

  const recovery = await recoverUntilResolved(world);
  let wedge: string | null = null;
  if (recovery.wedged) {
    // Known wedge (FINDING D2-F1a): the lease records a PROMOTE that was never sent.
    expect(recovery.wedged.ok ? null : recovery.wedged.error, label).toBeInstanceOf(SettlementFreezeError);
    expect(promoteSent, `${label}: only an unsent provider intent may wedge`).toBe(false);
    wedge = "unsent_promote_intent";
  } else {
    expect(readLease(world), `${label}: lease released`).toBeNull();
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
    staleReconcileLock: world.logA.peek(RECONCILE_LOCK_KEY) !== null,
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
  const world = makeWorld();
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
  if (first.ok && first.value.status === "blocked_pending_primary_activation") await driveActivation(world);

  const staleReconcileLock = world.logA.peek(RECONCILE_LOCK_KEY) !== null;
  const recovery = await recoverUntilResolved(world);
  let wedge: string | null = null;
  if (recovery.wedged) {
    // Known wedge (FINDING D2-F1b): the dead takeover left a ROLLBACK intent that was never sent.
    expect(recovery.wedged.ok ? null : recovery.wedged.error, label).toBeInstanceOf(SettlementFreezeError);
    expect(readLease(world)?.intent.action, `${label}: only an unsent ROLLBACK intent may wedge`).toBe("ROLLBACK");
    expect(
      world.vercel.mutationCalls().some((c) => c.method === "rollback"),
      `${label}: rollback was never sent`,
    ).toBe(false);
    wedge = "unsent_rollback_intent";
  } else {
    expect(readLease(world), `${label}: lease released`).toBeNull();
    expect(world.vercel.productionDeploymentId, `${label}: shell`).toBe("dpl-A");
  }

  await world.newLedger().reconcilePendingDecisions(1);
  if (staleReconcileLock) {
    // Known gap (FINDING D2-F2): a dead reconciler's lock is never reclaimed, so reconcile is a
    // silent no-op from here on. Clear it out of band (operator action) to check that nothing
    // else is broken, then reconcile again.
    expect(world.logA.peek(RECONCILE_LOCK_KEY), label).not.toBeNull();
    world.logA.destroy(RECONCILE_LOCK_KEY);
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
    evidence.recovery_sweep = {
      cases: cases.length,
      crashed: crashedCases.length,
      wedged_unsent_rollback_intent: cases.filter((c) => c.wedge).length,
      stale_reconcile_lock: cases.filter((c) => c.staleReconcileLock).length,
    };
  });

  // FINDING: (D2-F1, repro a) A publisher that dies after acquiring the lease but before
  // POST /promote is accepted leaves a lease whose PROMOTE intent was never sent. Vercel's
  // lastAliasRequest never changes, so recoverOrEmergencyRollback can never "positively settle"
  // it: every takeover throws SettlementFreezeError (10 polls, or the 3-minute stale gate) and
  // the lease blocks all future publications. There is no path that distinguishes "never sent"
  // from "in flight", and no expiry on the lease (expires_at is written but never read).
  finding("FINDING D2-F1a: forward sweep leaves no state a takeover cannot resolve", async () => {
    const cases = await forwardSweep();
    expect(cases.filter((c) => c.wedge !== null).map((c) => `k=${c.k} ${c.when}: ${c.wedge}`)).toEqual([]);
  });

  // FINDING: (D2-F1, repro b) Same root cause on the takeover side. recoverOrEmergencyRollback
  // persists the ROLLBACK intent into the lease (step 6) before the EPOCH_INCREMENT and before
  // POST /rollback (step 8). A takeover that dies anywhere in between leaves a never-sent
  // ROLLBACK intent that no later takeover can settle.
  finding("FINDING D2-F1b: takeover crash sweep leaves no state a second takeover cannot resolve", async () => {
    const cases = await recoverySweep();
    expect(
      cases.filter((c) => c.wedge !== null).map((c) => `${c.publication} k=${c.k} ${c.when}: ${c.wedge}`),
    ).toEqual([]);
  });

  // FINDING: (D2-F1, repro d) No crash needed: a single Witness B blip during the takeover's
  // EPOCH_INCREMENT makes the coordinator throw "aborting rollback and retaining lease" AFTER it
  // already replaced the lease with the ROLLBACK intent. Once Witness B is back, a retry cannot
  // settle the never-sent rollback and freezes forever.
  finding("FINDING D2-F1d: a Witness B blip during the takeover's EPOCH_INCREMENT is retryable", async () => {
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
    await expect(takeover(world)).rejects.toBeInstanceOf(SettlementFreezeError);
    world.logA.clearFaults();
    expect(readLease(world)!.intent.action).toBe("ROLLBACK");
    expect(world.vercel.productionDeploymentId).toBe("dpl-B");

    const retry = await settle(takeover(world));
    expect(errorName(retry)).toBe("none");
    expect(world.vercel.productionDeploymentId).toBe("dpl-A");
    expect(readLease(world)).toBeNull();
  });
});

describe("Drill 2: findings on the reconcile path", () => {
  // FINDING: (D2-F2) locks/wal-reconcile.json has no owner, TTL or fencing. A reconciler that dies
  // while holding it (here: on the Log A append that would have sequenced the orphaned COMMIT)
  // leaves the lock forever. Every later reconcilePendingDecisions() sees 412 on the lock and
  // returns { drivenCommits: [], drivenAborts: [] } as if there were nothing to do. The orphaned
  // COMMIT decision is then never sequenced: takeovers report blocked_pending_primary_activation
  // for an op that is not in Log A, and the "orphaned decision is driven forward" guarantee is
  // silently lost.
  finding("FINDING D2-F2: a reconciler that died holding the reconcile lock does not block later reconcilers", async () => {
    const world = await crashedWorld({ op: "putIfAbsent", keyPrefix: "decisions/", when: "after" });

    // Writes of the first takeover: 0 reconcile lock, 1 COMMIT append (dies here, before it lands).
    const death = armProcessDeath(world, 1, "before");
    await expect(takeover(world)).rejects.toBeInstanceOf(SimulatedCrash);
    death.disarm();
    expect(world.logA.peek(RECONCILE_LOCK_KEY)).not.toBeNull();
    expect(auditLedger(world.logA, world.witness.peekHead()).orphanedDecisions).toEqual([OP]);

    const second = await takeover(world);
    expect(second.status).toBe("blocked_pending_primary_activation");
    await world.newLedger().reconcilePendingDecisions(1);
    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(audit.orphanedDecisions).toEqual([]);
    expect(audit.commits).toBe(1);
  });

  // FINDING: (D2-F3) The reconcile lock only excludes other reconcilers, not a committer that is
  // merely slow. commitGrant writes decisions/<op_id>.json and then appends the sequenced COMMIT
  // without re-checking Log A. If a reconciler (e.g. a takeover that presumed the publisher dead)
  // runs in that window it sequences the COMMIT; the delayed committer then appends a SECOND
  // COMMIT for the same op_id. The delayed append is not rejected with 412, and reconstruct()
  // fails closed forever with "Duplicate sequenced decision", taking the whole ledger down.
  finding("FINDING D2-F3: a delayed COMMIT append racing a reconciler does not duplicate the sequenced COMMIT", async () => {
    const world = makeWorld();
    const hooked = new HookedStore(world.logA);
    const slowPublisher = new TwoPhaseLedger(hooked, world.witness, { now: world.clock.now });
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

    const audit = auditLedger(world.logA, world.witness.peekHead());
    expect(audit.duplicateCommits).toEqual([]);
    expect(audit.commits).toBe(1);
    const state = await world.newLedger().reconstruct();
    expect(state.editions.has(EDITION)).toBe(true);
  });

  // FINDING: (D2-F5) A delayed PROPOSE that lands between the takeover's pre-PROPOSE ABORT mutex
  // write and its sequenced ABORT append bricks the ledger. abortGrant (and reconcile, for an
  // orphaned pre-PROPOSE ABORT) appends ABORT(op_id, ref_intent_id) with no ref_seq; reconstruct()
  // then finds a PROPOSE sequenced before that ABORT and throws "ABORT ... ref_seq mismatch" on
  // every call. Nothing fences the slow publisher's PROPOSE at that point: the takeover only
  // raises the epoch after the ABORT.
  finding("FINDING D2-F5: a delayed PROPOSE landing inside the pre-PROPOSE ABORT window leaves the ledger readable", async () => {
    const world = makeWorld();
    const hooked = new HookedStore(world.logA);
    const takeoverLedger = new TwoPhaseLedger(hooked, world.witness, { now: world.clock.now });
    hooked.afterPut = async (key) => {
      if (key !== decisionKey(OP)) return;
      hooked.afterPut = null;
      await world.newLedger().proposeGrant({
        epoch: 1,
        op_id: OP,
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload(EDITION),
      });
    };
    await takeoverLedger.abortGrant({ epoch: 1, op_id: OP, ref_intent_id: INTENT });
    expect(readLog(world.logA).map((e) => e.kind)).toEqual(["PROPOSE", "ABORT"]);

    const state = await settle(world.newLedger().reconstruct());
    expect(errorName(state)).toBe("none");
    expect(state.ok && state.value.editions.has(EDITION)).toBe(false);
  });
});
