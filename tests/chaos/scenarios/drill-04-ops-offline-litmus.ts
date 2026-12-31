/**
 * Chaos Drill 4 (Target Architecture v2.7 §6): the ops-offline litmus test.
 *
 *   Power off the Mac Studio and disable ALL of Plane A; run the standalone emergency rollback
 *   (including refusal of an incompatible pre-min_shell_version shell); then scan active,
 *   personalized, legacy and withdrawn cards.
 *
 * Model at this layer: a fleet of editions is published, a release is in flight, and then the
 * release host disappears. "Plane A off" means the recovery is built ONLY from Plane C pieces:
 * a fresh coordinator and a fresh ledger handle over Log A / Witness B, the takeover token, no
 * ops-side primary hook and no Studio. The release token is revoked at power-off, so any call
 * that still tried to use ops credentials would be denied by the provider fake.
 */
import { StorageUnavailableError } from "../../../src/ledger/errors.js";
import { describe, expect, it } from "vitest";
import { ExternalShellLease, ExternalShellLeaseSchema, LogAEntry } from "../../../src/contract/jan-v1-contract.js";
import {
  IncompatibleShellError,
  PrimaryPublicationAdapter,
  SHELL_LEASE_KEY,
  SerializedShellCoordinator,
  SettlementFreezeError,
  VERCEL_STALE_JOB_MS,
  compareSemver,
} from "../../../src/coordinator/vercel.js";
import {
  PreconditionFailedError,
  ReconstructedLedgerState,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  sha256Hex,
} from "../../../src/ledger/wal.js";
import {
  ChaosWorld,
  LedgerAudit,
  PROJECT_ID,
  PlayReason,
  SimulatedCrash,
  TOKENS,
  VercelCall,
  auditLedger,
  auditViolations,
  grant,
  makeApproval,
  makeWorld,
  pointerPayload,
  readLog,
  StoreFactory,
  drillEvidence,
  unresolved,
  resolvePlay,
  stateDigest,
} from "../support/index.js";
import { peekHeldLease } from "../support/stores.js";

// ---------------------------------------------------------------------------------------------
// Fleet fixture (local to this drill)
// ---------------------------------------------------------------------------------------------

/** Shell version shipped by each synthetic deployment. */
const SHELL_VERSIONS: Record<string, string> = {
  "dpl-0": "0.9.0",
  "dpl-A": "1.1.0",
  "dpl-B-rc": "1.2.0-rc.3",
  "dpl-B": "1.2.0",
  "dpl-C": "1.3.0",
};

const EDITION = {
  generic: "edition-generic-active",
  personalized: "edition-personalized",
  legacy: "edition-legacy",
  withdrawn: "edition-withdrawn",
  inflight: "edition-inflight",
} as const;

const COPY = { personal: "copy-personal-1", withdrawn: "copy-withdrawn-1" } as const;
const CREDENTIAL = {
  personal: sha256Hex("credential-fixture-personal"),
  withdrawn: sha256Hex("credential-fixture-withdrawn"),
} as const;

const INFLIGHT_OP = "op-inflight";
const STANDALONE_HOLDER = "holder-plane-c-standalone";

/**
 * Publish the fleet at epoch 1. Production ends on dpl-B (shell 1.2.0):
 *   - a legacy edition published back when the shell was 0.9.0,
 *   - a personalized edition with a minted batch and two credential-mapped copies,
 *   - a withdrawn edition and one withdrawn copy,
 *   - the active generic edition, published through the coordinator (promote dpl-A -> dpl-B).
 */
async function buildFleet(stores: StoreFactory): Promise<ChaosWorld> {
  const world = makeWorld({ stores });
  const { ledger } = world;

  await grant(ledger, "op-legacy", "EDITION_POINTER_SET", pointerPayload(EDITION.legacy, { min_shell_version: "0.9.0" }));
  await grant(
    ledger,
    "op-personalized",
    "EDITION_POINTER_SET",
    pointerPayload(EDITION.personalized, { min_shell_version: "1.1.0" }),
  );
  await grant(ledger, "op-batch", "BATCH_MINTED", {
    batch_id: "batch-fixture-1",
    edition_id: EDITION.personalized,
    copies: 2,
  });
  await grant(ledger, "op-credential-personal", "CREDENTIAL_MAPPED", {
    credential_hash: CREDENTIAL.personal,
    copy_id: COPY.personal,
    edition_id: EDITION.personalized,
    batch_id: "batch-fixture-1",
  });
  await grant(ledger, "op-credential-withdrawn", "CREDENTIAL_MAPPED", {
    credential_hash: CREDENTIAL.withdrawn,
    copy_id: COPY.withdrawn,
    edition_id: EDITION.personalized,
    batch_id: "batch-fixture-1",
  });
  await grant(ledger, "op-to-withdraw", "EDITION_POINTER_SET", pointerPayload(EDITION.withdrawn, { min_shell_version: "1.0.0" }));
  const wdEdition = await ledger.recordRestriction({
    epoch: 1,
    op_id: "op-withdraw-edition",
    op_type: "WITHDRAW_EDITION",
    payload: { edition_id: EDITION.withdrawn },
  });
  const wdCopy = await ledger.recordRestriction({
    epoch: 1,
    op_id: "op-withdraw-copy",
    op_type: "WITHDRAW_COPY",
    payload: { copy_id: COPY.withdrawn },
  });
  expect(wdEdition.witnessed && wdCopy.witnessed).toBe(true);

  const live = await world.coordinator.executeForwardPublication({
    holderId: "holder-release",
    tokenId: "token-id-release",
    token: TOKENS.release,
    opId: "op-generic",
    intentId: "intent-generic",
    approval: makeApproval({ edition_id: EDITION.generic, deployment_id: "dpl-B" }),
    minShellVersion: "1.2.0",
    publicationRev: 1,
    primary: world.primary,
    pollIntervalMs: 0,
    retryBackoffMs: 0,
  });
  expect(live.status).toBe("LIVE_VERIFIED");
  expect(world.vercel.productionDeploymentId).toBe("dpl-B");
  expect(await peekHeldLease(world.logA)).toBeNull();
  return world;
}

type Strand =
  | "none-completed"
  | "shell-settled-pre-propose"
  | "committed-not-activated"
  | "committed-activated-lease-held"
  | "commit-unwitnessed"
  | "decision-orphaned";

/**
 * Start the next release (promote dpl-B -> dpl-C for the in-flight edition) and kill the release
 * host at a chosen point. Every strand except "none-completed" leaves the lease behind.
 */
async function startInflightRelease(world: ChaosWorld, strand: Strand, minShellVersion = "1.3.0"): Promise<void> {
  const run = () =>
    world.coordinator.executeForwardPublication({
      holderId: "holder-release",
      tokenId: "token-id-release",
      token: TOKENS.release,
      opId: INFLIGHT_OP,
      intentId: "intent-inflight",
      approval: makeApproval({ edition_id: EDITION.inflight, deployment_id: "dpl-C" }),
      minShellVersion,
      publicationRev: 2,
      primary: world.primary,
      pollIntervalMs: 0,
      retryBackoffMs: 0,
    });

  let validations = 0;
  if (strand === "none-completed") {
    await expect(run()).resolves.toMatchObject({ status: "LIVE_VERIFIED" });
    expect(await peekHeldLease(world.logA)).toBeNull();
  } else if (strand === "shell-settled-pre-propose") {
    world.primary.onValidate = () => {
      validations += 1;
      if (validations === 2) throw new SimulatedCrash("power off after shell settle");
      return undefined;
    };
    await expect(run()).rejects.toBeInstanceOf(SimulatedCrash);
  } else if (strand === "committed-not-activated") {
    world.primary.crashNextActivations = 1;
    await expect(run()).rejects.toBeInstanceOf(SimulatedCrash);
  } else if (strand === "committed-activated-lease-held") {
    world.logA.inject({
      op: "putIfMatch",
      keyPrefix: SHELL_LEASE_KEY,
      match: (_key, body) => Boolean(body?.includes('"released"')),
      when: "before",
    });
    await expect(run()).rejects.toBeInstanceOf(SimulatedCrash);
  } else if (strand === "commit-unwitnessed") {
    world.primary.onValidate = () => {
      validations += 1;
      if (validations === 3) world.witness.failNextCommits(1); // PROPOSE is witnessed, COMMIT is not
      return undefined;
    };
    await expect(run()).rejects.toBeInstanceOf(SettlementFreezeError);
  } else {
    world.logA.inject({
      op: "putIfAbsent",
      keyPrefix: "log/seq-",
      match: (_key, body) => body?.includes('"kind":"COMMIT"') ?? false,
      when: "before",
    });
    await expect(run()).rejects.toBeInstanceOf(SimulatedCrash);
  }
  world.primary.onValidate = null;
  world.logA.clearFaults();
  expect(world.vercel.productionDeploymentId).toBe("dpl-C");
}

interface PlaneC {
  ledger: TwoPhaseLedger;
  coordinator: SerializedShellCoordinator;
  /** Index into vercel.calls at power-off: everything after it was made by the standalone. */
  callsAtPowerOff: number;
}

/**
 * Mac Studio off, Plane A disabled. Returns the standalone recovery kit: a fresh ledger handle
 * with NO primary hook and a fresh coordinator. Ops credentials stop working.
 */
function powerOffPlaneA(world: ChaosWorld, options: { primaryDown: boolean }): PlaneC {
  world.primary.onValidate = null;
  world.vercel.revokeToken(TOKENS.release, 401);
  if (options.primaryDown) world.primary.destroy();
  const ledger = new TwoPhaseLedger(world.logA, world.witness, { now: world.clock.now, cipher: world.cipher });
  const coordinator = new SerializedShellCoordinator(PROJECT_ID, world.vercel, world.logA, ledger, world.clock.now);
  return { ledger, coordinator, callsAtPowerOff: world.vercel.calls.length };
}

function activeMinShellVersions(state: ReconstructedLedgerState): string[] {
  return [...state.editions.values()]
    .filter((e) => !state.withdrawnEditions.has(e.edition_id))
    .map((e) => e.min_shell_version)
    .sort(compareSemver);
}

/** Observations captured at the instant the pointers are reverted, to prove the ordering. */
interface RevertObservation {
  epoch: number;
  rollbackPostsSoFar: number;
  productionAtRevert: string | null;
  epochIncrementWitnessed: boolean;
}

/** Plane C's own primary adapter (not an ops hook). Records what was true when revert ran. */
function planeCPrimaryAdapter(world: ChaosWorld, observed: RevertObservation[]): PrimaryPublicationAdapter {
  return {
    validatePreconditions: (approval) => world.primary.validatePreconditions(approval),
    activatePointerAndConsumeApproval: (p) => world.primary.activatePointerAndConsumeApproval(p),
    isPointerActivatedAndApprovalConsumed: (id) => world.primary.isPointerActivatedAndApprovalConsumed(id),
    revertEditionPointersBeforeShellRollback: async (epoch) => {
      const inc = (await epochIncrements(world)).find((e) => e.payload?.new_epoch === epoch);
      observed[observed.length] = {
        epoch,
        rollbackPostsSoFar: world.vercel.calls.filter((c) => c.method === "rollback").length,
        productionAtRevert: world.vercel.productionDeploymentId,
        epochIncrementWitnessed: inc !== undefined && inc.seq <= ((await world.witness.peekHead())?.seq ?? 0),
      };
      return world.primary.revertEditionPointersBeforeShellRollback(epoch);
    },
  };
}

async function standaloneRollback(
  world: ChaosWorld,
  planeC: PlaneC,
  options: {
    target: string;
    primaryUp: boolean;
    primary?: PrimaryPublicationAdapter;
    /** An adapter that is still wired although its database is down. */
    unavailablePrimary?: PrimaryPublicationAdapter;
    holderId?: string;
    token?: string;
  },
) {
  const state = await planeC.ledger.reconstruct();
  return planeC.coordinator.recoverOrEmergencyRollback({
    newHolderId: options.holderId ?? STANDALONE_HOLDER,
    newTokenId: "token-id-takeover",
    newToken: options.token ?? TOKENS.takeover,
    rollbackTargetDeploymentId: options.target,
    rollbackTargetShellVersion: SHELL_VERSIONS[options.target] ?? "0.0.0",
    primaryDbRecovered: options.primaryUp,
    primary: options.primaryUp ? (options.primary ?? planeCPrimaryAdapter(world, [])) : options.unavailablePrimary,
    activeEditionMinShellVersions: activeMinShellVersions(state),
    pollIntervalMs: 0,
    retryBackoffMs: 0,
  });
}

async function leaseOf(world: ChaosWorld): Promise<ExternalShellLease | null> {
  const raw = await peekHeldLease(world.logA);
  return raw ? ExternalShellLeaseSchema.parse(JSON.parse(raw.body)) : null;
}

async function epochIncrements(world: ChaosWorld): Promise<LogAEntry[]> {
  return (await readLog(world.logA)).filter((e) => e.kind === "RESTRICT" && e.op_type === "EPOCH_INCREMENT");
}

function standaloneCalls(world: ChaosWorld, planeC: PlaneC): VercelCall[] {
  return world.vercel.calls.slice(planeC.callsAtPowerOff);
}

function standaloneMutations(world: ChaosWorld, planeC: PlaneC): VercelCall[] {
  return standaloneCalls(world, planeC).filter((c) => c.method !== "getSettlementInfo");
}

async function expectCleanLedger(world: ChaosWorld): Promise<LedgerAudit> {
  const a = (await auditLedger(world.logA, await world.witness.peekHead()));
  expect(auditViolations(a)).toEqual([]);
  expect(a.unwitnessedDecisions).toEqual([]);
  return a;
}

type ScanMatrix = Record<
  "activeGeneric" | "personalized" | "legacy" | "withdrawnEdition" | "withdrawnCopy" | "inflight" | "unknown",
  PlayReason
>;

/** Scan every class of card against a FRESH reconstruction (a cold Plane C host). */
async function scanMatrix(world: ChaosWorld): Promise<{ matrix: ScanMatrix; state: ReconstructedLedgerState }> {
  const state = await new TwoPhaseLedger(world.logA, world.witness, { now: world.clock.now, cipher: world.cipher }).reconstruct();
  const personalCopy = state.credentialMappings.get(CREDENTIAL.personal)?.copy_id;
  const withdrawnCopy = state.credentialMappings.get(CREDENTIAL.withdrawn)?.copy_id;
  const matrix: ScanMatrix = {
    activeGeneric: resolvePlay(state, { editionId: EDITION.generic }).reason,
    personalized: resolvePlay(state, { editionId: EDITION.personalized, copyId: String(personalCopy) }).reason,
    legacy: resolvePlay(state, { editionId: EDITION.legacy }).reason,
    withdrawnEdition: resolvePlay(state, { editionId: EDITION.withdrawn }).reason,
    withdrawnCopy: resolvePlay(state, { editionId: EDITION.personalized, copyId: String(withdrawnCopy) }).reason,
    inflight: resolvePlay(state, { editionId: EDITION.inflight }).reason,
    unknown: resolvePlay(state, { editionId: "edition-never-published" }).reason,
  };
  return { matrix, state };
}

const MATRIX_INFLIGHT_NEVER_GRANTED: ScanMatrix = {
  activeGeneric: "active",
  personalized: "active",
  legacy: "active",
  withdrawnEdition: "withdrawn_edition",
  withdrawnCopy: "withdrawn_copy",
  inflight: "unavailable",
  unknown: "unavailable",
};

export function defineDrill04(stores: StoreFactory): void {
  const evidence = {
    scenarios: 0,
    standalone_rollbacks: 0,
    incompatible_shell_refusals: 0,
    blocked_pending_primary_activation: 0,
    freezes_with_lease_retained: 0,
    provider_mutations_during_refusals: 0,
    scan_matrices_verified: 0,
  };

  drillEvidence(
    "drill-04-ops-offline-litmus",
    () => ({ ...evidence }),
    [
      "Plane A physically powered off and disabled in isolated staging",
      "standalone rollback run against the real provider and real R2/B2",
      "physical scans of active, personalized, legacy and withdrawn cards",
    ],
  );

  // ---------------------------------------------------------------------------------------------
  // The drill
  // ---------------------------------------------------------------------------------------------

  describe("Drill 4: fleet baseline before the lights go out", () => {
    it("the fixture fleet scans as expected and the ledger is clean", async () => {
      const world = await buildFleet(stores);
      const { matrix, state } = await scanMatrix(world);

      expect(matrix).toEqual(MATRIX_INFLIGHT_NEVER_GRANTED);
      expect(state.epoch).toBe(1);
      expect(state.batches.get("batch-fixture-1")?.edition_id).toBe(EDITION.personalized);
      expect(state.credentialMappings.get(CREDENTIAL.personal)?.copy_id).toBe(COPY.personal);
      expect(activeMinShellVersions(state)).toEqual(["0.9.0", "1.1.0", "1.2.0"]);
      const a = await expectCleanLedger(world);
      expect(a).toMatchObject({ proposals: 7, commits: 7, aborts: 0, restrictions: 2 });
      evidence.scenarios += 1;
      evidence.scan_matrices_verified += 1;
    });
  });

  describe("Drill 4: standalone emergency rollback with Plane A off", () => {
    it.each([
      { primary: "down", primaryUp: false, wired: false },
      { primary: "down with its adapter still wired", primaryUp: false, wired: true },
      { primary: "up", primaryUp: true, wired: false },
    ])("primary DB $primary: rolls the shell back to a compatible target using only Plane C", async ({ primaryUp, wired }) => {
      const refused: string[] = [];
      const refuse = async (name: string): Promise<never> => {
        refused[refused.length] = name;
        throw new Error("primary database unavailable");
      };
      const unavailablePrimary: PrimaryPublicationAdapter = {
        validatePreconditions: () => refuse("validatePreconditions"),
        activatePointerAndConsumeApproval: () => refuse("activatePointerAndConsumeApproval"),
        isPointerActivatedAndApprovalConsumed: () => refuse("isPointerActivatedAndApprovalConsumed"),
        revertEditionPointersBeforeShellRollback: () => refuse("revertEditionPointersBeforeShellRollback"),
      };
      const world = await buildFleet(stores);
      const before = await scanMatrix(world);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const traceAtPowerOff = world.primary.trace.length;
      const planeC = powerOffPlaneA(world, { primaryDown: !primaryUp });
      const observed: RevertObservation[] = [];

      const res = await standaloneRollback(world, planeC, {
        target: "dpl-B",
        primaryUp,
        primary: planeCPrimaryAdapter(world, observed),
        unavailablePrimary: wired ? unavailablePrimary : undefined,
      });

      expect(refused, "a primary marked as not recovered is never called").toEqual([]);
      expect(res).toEqual({ status: "rolled_back", opId: INFLIGHT_OP, newEpoch: 2, productionDeploymentId: "dpl-B" });
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      expect(world.vercel.lastAliasRequest).toMatchObject({
        type: "rollback",
        fromDeploymentId: "dpl-C",
        toDeploymentId: "dpl-B",
        jobStatus: "succeeded",
      });
      expect((await leaseOf(world))).toBeNull();

      // Only the takeover credential touched the provider, and it sent exactly one rollback.
      expect(standaloneCalls(world, planeC).every((c) => c.tokenLabel === "takeover")).toBe(true);
      expect(standaloneMutations(world, planeC).map((c) => `${c.method}:${c.deploymentId}:${c.result}`)).toEqual([
        "rollback:dpl-B:201",
      ]);

      // EPOCH_INCREMENT is in Log A and dual-witnessed; the in-flight op is permanently aborted.
      const incs = (await epochIncrements(world));
      expect(incs).toHaveLength(1);
      expect(incs[0]?.payload).toMatchObject({ new_epoch: 2, reason: "emergency_rollback" });
      expect(incs[0]?.epoch).toBe(2);
      expect((await world.witness.peekHead())?.seq).toBeGreaterThanOrEqual(incs[0]?.seq ?? Infinity);
      expect((await world.witness.peekHead())?.epoch).toBe(2);
      const a = await expectCleanLedger(world);
      expect(a).toMatchObject({ commits: 7, aborts: 1, restrictions: 3 });
      expect((await planeC.ledger.getDecision(INFLIGHT_OP))?.record).toMatchObject({
        decision: "ABORT",
        ref_intent_id: "intent-inflight",
      });

      if (primaryUp) {
        // Rollback order with the primary up: pointers first (after the witnessed epoch), then shell.
        expect(observed).toEqual([
          { epoch: 2, rollbackPostsSoFar: 0, productionAtRevert: "dpl-C", epochIncrementWitnessed: true },
        ]);
        expect(world.primary.revertCalls).toEqual([2]);
      } else {
        // Primary down: the rollback never needed it, and never called it.
        expect(observed).toEqual([]);
        expect(world.primary.trace.slice(traceAtPowerOff)).toEqual(["destroy"]);
      }
      // No ops-side hook ran: the standalone ledger handle has none.
      expect(world.primary.trace.slice(traceAtPowerOff).some((t) => t.startsWith("markPendingDurable"))).toBe(false);

      // Scan matrix from a cold reconstruction: same answers as before the incident, new epoch.
      const after = await scanMatrix(world);
      expect(after.matrix).toEqual(MATRIX_INFLIGHT_NEVER_GRANTED);
      expect(after.matrix).toEqual(before.matrix);
      expect(after.state.epoch).toBe(2);
      expect(after.state.pendingLogACommits.size).toBe(0);
      expect(after.state.orphanedDecisions.size).toBe(0);
      expect(stateDigest({ ...after.state, epoch: before.state.epoch })).toBe(stateDigest(before.state));

      evidence.scenarios += 1;
      evidence.standalone_rollbacks += 1;
      evidence.scan_matrices_verified += 1;
    });

    it("after the rollback, the dead release host cannot resurrect its aborted publication", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      await standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false });
      const digest = stateDigest((await scanMatrix(world)).state);

      // The Mac Studio comes back and resumes where it died, at its old epoch.
      await expect(
        world.ledger.proposeGrant({
          epoch: 1,
          op_id: INFLIGHT_OP,
          op_type: "EDITION_POINTER_SET",
          payload: pointerPayload(EDITION.inflight, { min_shell_version: "1.3.0", publication_rev: 2 }),
        }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      // Even at the new epoch, the aborted operation cannot be proposed again.
      await expect(
        world.newLedger().proposeGrant({
          epoch: 2,
          op_id: INFLIGHT_OP,
          op_type: "EDITION_POINTER_SET",
          payload: pointerPayload(EDITION.inflight, { min_shell_version: "1.3.0", publication_rev: 3, release_epoch: 2 }),
        }),
      ).rejects.toThrow("Operation already aborted");

      const after = await scanMatrix(world);
      expect(after.matrix.inflight).toBe("unavailable");
      expect(stateDigest(after.state)).toBe(digest);
      expect((await auditLedger(world.logA, await world.witness.peekHead())).commits).toBe(7);
      evidence.scenarios += 1;
    });

    it("primary DB rebuilt later purely from the ledger matches the post-rollback scan matrix", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      await standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false });

      const { state } = await scanMatrix(world);
      world.primary.restoreFrom(state);

      expect(world.primary.epoch).toBe(2);
      expect([...world.primary.pointers.keys()].sort()).toEqual(
        [EDITION.generic, EDITION.legacy, EDITION.personalized, EDITION.withdrawn].sort(),
      );
      expect(world.primary.pointers.has(EDITION.inflight)).toBe(false);
      expect([...world.primary.withdrawnEditions]).toEqual([EDITION.withdrawn]);
      expect([...world.primary.withdrawnCopies]).toEqual([COPY.withdrawn]);
      await expectCleanLedger(world);
      evidence.scenarios += 1;
    });
  });

  describe("Drill 4: refusal of an incompatible pre-min_shell_version shell", () => {
    it.each([
      { target: "dpl-A", why: "older than the active generic edition's min_shell_version 1.2.0" },
      { target: "dpl-0", why: "the legacy 0.9.0 shell" },
      { target: "dpl-B-rc", why: "a 1.2.0 release candidate, which sorts before 1.2.0" },
    ])("refuses $target ($why) with zero provider mutations and nothing changed", async ({ target }) => {
      for (const primaryUp of [false, true]) {
        const world = await buildFleet(stores);
        await startInflightRelease(world, "shell-settled-pre-propose");
        const planeC = powerOffPlaneA(world, { primaryDown: !primaryUp });
        const leaseBefore = (await peekHeldLease(world.logA))?.body;
        const logBefore = (await world.logA.keys("log/seq-")).length;
        const decisionsBefore = (await world.logA.keys("decisions/")).length;
        const observed: RevertObservation[] = [];

        const err = await standaloneRollback(world, planeC, {
          target,
          primaryUp,
          primary: planeCPrimaryAdapter(world, observed),
        }).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(IncompatibleShellError);
        expect((err as Error).message).toContain(SHELL_VERSIONS[target]);
        expect(standaloneMutations(world, planeC)).toEqual([]);
        evidence.provider_mutations_during_refusals += standaloneMutations(world, planeC).length;
        expect(world.vercel.productionDeploymentId).toBe("dpl-C");
        // Refused before any state change: same lease bytes, no ABORT, no EPOCH_INCREMENT, no revert.
        expect((await peekHeldLease(world.logA))?.body).toBe(leaseBefore);
        expect((await world.logA.keys("log/seq-"))).toHaveLength(logBefore);
        expect((await world.logA.keys("decisions/"))).toHaveLength(decisionsBefore);
        expect((await epochIncrements(world))).toHaveLength(0);
        expect(observed).toEqual([]);
        await expectCleanLedger(world);
        expect((await scanMatrix(world)).matrix).toEqual(MATRIX_INFLIGHT_NEVER_GRANTED);

        // The refusal is not sticky: a compatible target still works afterwards.
        await expect(standaloneRollback(world, planeC, { target: "dpl-B", primaryUp })).resolves.toMatchObject({
          status: "rolled_back",
          productionDeploymentId: "dpl-B",
        });
        evidence.incompatible_shell_refusals += 1;
        evidence.standalone_rollbacks += 1;
      }
      evidence.scenarios += 1;
    });

    it("an edition that went fully live on the new shell makes the previous shell an incompatible target", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "committed-activated-lease-held", "1.3.0");
      const planeC = powerOffPlaneA(world, { primaryDown: false });
      const leaseBefore = (await peekHeldLease(world.logA))?.body;
      expect(activeMinShellVersions(await planeC.ledger.reconstruct())).toEqual(["0.9.0", "1.1.0", "1.2.0", "1.3.0"]);

      const err = await standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: true }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(IncompatibleShellError);
      expect((err as Error).message).toMatch(/1\.2\.0 is older than required min_shell_version 1\.3\.0/);
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect((await peekHeldLease(world.logA))?.body).toBe(leaseBefore);
      expect((await epochIncrements(world))).toHaveLength(0);
      // The live edition keeps playing on the shell it needs.
      const { matrix } = await scanMatrix(world);
      expect(matrix).toEqual({ ...MATRIX_INFLIGHT_NEVER_GRANTED, inflight: "active" });
      await expectCleanLedger(world);
      evidence.scenarios += 1;
      evidence.incompatible_shell_refusals += 1;
      evidence.scan_matrices_verified += 1;
    });

    it("the gate uses semver precedence on prereleases, not string order", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      const attempt = (shell: string, mins: string[]) =>
        planeC.coordinator.recoverOrEmergencyRollback({
          newHolderId: STANDALONE_HOLDER,
          newTokenId: "token-id-takeover",
          newToken: TOKENS.takeover,
          rollbackTargetDeploymentId: "dpl-B",
          rollbackTargetShellVersion: shell,
          primaryDbRecovered: false,
          activeEditionMinShellVersions: mins,
          pollIntervalMs: 0,
          retryBackoffMs: 0,
        });

      // rc.2 < rc.10 numerically (a string compare would say the opposite).
      await expect(attempt("1.2.0-rc.2", ["1.2.0-rc.10"])).rejects.toBeInstanceOf(IncompatibleShellError);
      // Any prerelease of X sorts before X.
      await expect(attempt("1.2.0-rc.10", ["0.9.0", "1.2.0"])).rejects.toBeInstanceOf(IncompatibleShellError);
      // One incompatible edition anywhere in the list is enough.
      await expect(attempt("1.2.0", ["1.2.0", "0.9.0", "1.2.1-alpha"])).rejects.toBeInstanceOf(IncompatibleShellError);
      // 1.10.0 is newer than 1.9.0.
      await expect(attempt("1.9.0", ["1.10.0"])).rejects.toBeInstanceOf(IncompatibleShellError);
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect((await leaseOf(world))?.lease_generation).toBe(2);

      // A release satisfies its own release candidates, and equality is compatible.
      await expect(attempt("1.2.0", ["1.2.0-rc.10", "1.2.0", "1.2.0-rc.2"])).resolves.toMatchObject({ status: "rolled_back" });
      evidence.scenarios += 1;
      evidence.incompatible_shell_refusals += 4;
      evidence.standalone_rollbacks += 1;
    });
  });

  describe("Drill 4: Witness B must confirm EPOCH_INCREMENT before the shell moves", () => {
    it("EPOCH_INCREMENT not witnessed: freeze, lease retained, no pointer revert, no shell rollback", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "committed-activated-lease-held", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: false });
      const observed: RevertObservation[] = [];
      const witnessedBefore = (await world.witness.peekHead())?.seq ?? 0;
      world.witness.failNextCommits(1);

      const err = await standaloneRollback(world, planeC, {
        target: "dpl-B",
        primaryUp: true,
        primary: planeCPrimaryAdapter(world, observed),
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SettlementFreezeError);
      expect((err as Error).message).toMatch(/EPOCH_INCREMENT to 2 was NOT confirmed by Witness B/);
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect(observed).toEqual([]);
      expect(world.primary.revertCalls).toEqual([]);
      const lease = (await leaseOf(world));
      expect(lease).toMatchObject({ lease_generation: 3, holder_id: STANDALONE_HOLDER });
      expect(lease?.intent).toMatchObject({ action: "ROLLBACK", target_deployment_id: "dpl-B", expected_epoch: 2 });

      // The restriction reached Log A only. It may restrict (epoch 2) but grants nothing.
      expect((await epochIncrements(world))).toHaveLength(1);
      expect((await world.witness.peekHead())?.seq).toBe(witnessedBefore);
      const { matrix, state } = await scanMatrix(world);
      expect(state.epoch).toBe(2);
      expect(state.logASeq).toBe(state.witnessedSeq + 1);
      expect(matrix).toEqual({ ...MATRIX_INFLIGHT_NEVER_GRANTED, inflight: "active" });
      expect(auditViolations((await auditLedger(world.logA, await world.witness.peekHead())))).toEqual([]);
      evidence.scenarios += 1;
      evidence.freezes_with_lease_retained += 1;
      evidence.scan_matrices_verified += 1;
    });

    // The freeze above happens before any rollback POST. A proven pre-dispatch phase must be
    // resumed once Witness B is back: confirm the epoch first, then dispatch.
    async function frozenBeforeDispatch() {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "committed-activated-lease-held", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: false });
      world.witness.failNextCommits(1);
      await expect(standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: true })).rejects.toThrow(
        /EPOCH_INCREMENT to 2 was NOT confirmed by Witness B/,
      );
      expect(standaloneMutations(world, planeC)).toEqual([]);
      const reverts: RevertObservation[] = [];
      // A second attempt by a fresh process with a freshly minted takeover credential.
      const retry = () => {
        world.vercel.addToken("fixture-takeover-token-retry", "takeover-retry");
        return standaloneRollback(world, planeC, {
          target: "dpl-B",
          primaryUp: true,
          primary: planeCPrimaryAdapter(world, reverts),
          token: "fixture-takeover-token-retry",
        });
      };
      return { world, planeC, reverts, retry };
    }

    unresolved({
      guarantee: "a standalone rollback frozen before dispatch resumes once Witness B recovers, epoch witnessed first",
      today: "re-running a standalone rollback that froze before dispatch freezes forever, even after the stale window",
      holds: async () => {
        const { world, reverts, retry } = await frozenBeforeDispatch();
        await expect(retry()).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-B" });
        expect(reverts.length).toBeGreaterThan(0);
        expect(reverts.every((r) => r.epochIncrementWitnessed && r.rollbackPostsSoFar === 0)).toBe(true);
        expect(world.vercel.productionDeploymentId).toBe("dpl-B");
        expect(await leaseOf(world)).toBeNull();
        await expectCleanLedger(world);
      },
      observed: async () => {
        const { world, planeC, reverts, retry } = await frozenBeforeDispatch();
        const leaseBefore = (await peekHeldLease(world.logA))?.body;
        world.clock.advance(VERCEL_STALE_JOB_MS * 2); // Witness B is healthy again, long after
        await expect(retry()).rejects.toThrow(/3-min stale threshold/);
        expect((await peekHeldLease(world.logA))?.body).toBe(leaseBefore);
        expect(standaloneMutations(world, planeC)).toEqual([]);
        expect(reverts).toEqual([]);
        expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      },
    });

    it("Witness B fully down: the standalone refuses to guess, mutates nothing and keeps the lease", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      const leaseBefore = (await peekHeldLease(world.logA))?.body;
      const logBefore = (await world.logA.keys("log/seq-")).length;
      world.witness.unavailable = true;

      // Reconstruction (needed to compute the compatibility envelope) fails closed.
      await expect(standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false })).rejects.toBeInstanceOf(
        RecoveryFailClosedError,
      );
      // Even with a pre-computed envelope, the coordinator itself stops at the witness.
      await expect(
        planeC.coordinator.recoverOrEmergencyRollback({
          newHolderId: STANDALONE_HOLDER,
          newTokenId: "token-id-takeover",
          newToken: TOKENS.takeover,
          rollbackTargetDeploymentId: "dpl-B",
          rollbackTargetShellVersion: "1.2.0",
          primaryDbRecovered: false,
          activeEditionMinShellVersions: ["0.9.0", "1.1.0", "1.2.0"],
          pollIntervalMs: 0,
          retryBackoffMs: 0,
        }),
      ).rejects.toBeInstanceOf(StorageUnavailableError);

      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect((await peekHeldLease(world.logA))?.body).toBe(leaseBefore);
      expect((await world.logA.keys("log/seq-"))).toHaveLength(logBefore);
      expect((await world.logA.keys("decisions/"))).toHaveLength(7);

      // Witness back: the same standalone completes.
      world.witness.unavailable = false;
      await expect(standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false })).resolves.toMatchObject({
        status: "rolled_back",
        newEpoch: 2,
      });
      await expectCleanLedger(world);
      expect((await scanMatrix(world)).matrix).toEqual(MATRIX_INFLIGHT_NEVER_GRANTED);
      evidence.scenarios += 1;
      evidence.freezes_with_lease_retained += 1;
      evidence.standalone_rollbacks += 1;
      evidence.scan_matrices_verified += 1;
    });

    it("witness blip while sealing the ABORT: the retry drives it forward and writes exactly one ABORT", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      world.witness.failNextCommits(1);

      await expect(standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false })).rejects.toBeInstanceOf(
        StorageUnavailableError,
      );
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect((await leaseOf(world))).toMatchObject({ lease_generation: 2, holder_id: "holder-release" });
      const mid = (await auditLedger(world.logA, await world.witness.peekHead()));
      expect(auditViolations(mid)).toEqual([]);
      expect(mid.unwitnessedDecisions).toEqual([INFLIGHT_OP]);
      expect((await epochIncrements(world))).toHaveLength(0);

      const res = await standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false });

      expect(res).toMatchObject({ status: "rolled_back", newEpoch: 2, productionDeploymentId: "dpl-B" });
      const a = await expectCleanLedger(world);
      expect(a).toMatchObject({ aborts: 1, commits: 7, restrictions: 3 });
      expect((await leaseOf(world))).toBeNull();
      expect((await scanMatrix(world)).matrix).toEqual(MATRIX_INFLIGHT_NEVER_GRANTED);
      evidence.scenarios += 1;
      evidence.standalone_rollbacks += 1;
      evidence.scan_matrices_verified += 1;
    });
  });

  describe("Drill 4: committed but not activated blocks the rollback (roll forward, never back)", () => {
    it.each([
      { strand: "committed-not-activated" as const, driven: [] as string[] },
      { strand: "commit-unwitnessed" as const, driven: [INFLIGHT_OP] },
      { strand: "decision-orphaned" as const, driven: [INFLIGHT_OP] },
    ])("$strand, primary DB down: blocked_pending_primary_activation with zero provider mutations", async ({ strand, driven }) => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, strand, "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: true });

      const res = await standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false });

      expect(res).toEqual({ status: "blocked_pending_primary_activation", opId: INFLIGHT_OP, drivenCommits: driven });
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect((await epochIncrements(world))).toHaveLength(0);
      // The lease moves to the standalone holder but keeps the original PROMOTE intent.
      const lease = (await leaseOf(world));
      expect(lease).toMatchObject({ lease_generation: 3, holder_id: STANDALONE_HOLDER });
      expect(lease?.intent).toMatchObject({ action: "PROMOTE", op_id: INFLIGHT_OP, target_deployment_id: "dpl-C" });

      // The COMMIT is now sequenced exactly once and dual-witnessed, whatever state the crash left.
      const a = await expectCleanLedger(world);
      expect(a).toMatchObject({ commits: 8, aborts: 0, restrictions: 2 });
      expect(a.duplicateCommits).toEqual([]);
      expect(a.orphanedDecisions).toEqual([]);
      const { matrix, state } = await scanMatrix(world);
      expect(state.pendingLogACommits.size).toBe(0);
      expect(state.epoch).toBe(1);
      // A committed grant is never rolled back: the edition is live in the ledger on the new shell.
      expect(matrix).toEqual({ ...MATRIX_INFLIGHT_NEVER_GRANTED, inflight: "active" });
      evidence.scenarios += 1;
      evidence.blocked_pending_primary_activation += 1;
      evidence.scan_matrices_verified += 1;
    });

    it("primary DB up but pointer not activated: still blocked; after activation the rollback proceeds", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "committed-not-activated", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: false });
      const observed: RevertObservation[] = [];
      const primary = planeCPrimaryAdapter(world, observed);

      const first = await standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: true, primary });
      expect(first.status).toBe("blocked_pending_primary_activation");
      // Asking again does not wear the gate down.
      const second = await standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: true, primary });
      expect(second.status).toBe("blocked_pending_primary_activation");
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect((await epochIncrements(world))).toHaveLength(0);
      expect((await leaseOf(world))?.lease_generation).toBe(4);
      evidence.blocked_pending_primary_activation += 2;

      // Roll forward: activate the committed pointer in the primary from the ledger's own record.
      const committed = (await planeC.ledger.reconstruct()).editions.get(EDITION.inflight);
      expect(committed?.approval_id).toBeDefined();
      await world.primary.activatePointerAndConsumeApproval({
        editionId: EDITION.inflight,
        bundleSha256: committed?.bundle_sha256 ?? "",
        minShellVersion: committed?.min_shell_version ?? "",
        publicationRev: committed?.publication_rev ?? 0,
        releaseEpoch: committed?.release_epoch ?? 0,
        approvalId: committed?.approval_id ?? "",
      });

      const third = await standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: true, primary });

      expect(third).toEqual({ status: "rolled_back", opId: INFLIGHT_OP, newEpoch: 2, productionDeploymentId: "dpl-B" });
      expect(observed).toEqual([
        { epoch: 2, rollbackPostsSoFar: 0, productionAtRevert: "dpl-C", epochIncrementWitnessed: true },
      ]);
      expect((await leaseOf(world))).toBeNull();
      const a = await expectCleanLedger(world);
      // The COMMIT stands (no ABORT was written over it); only the epoch and the shell moved.
      expect(a).toMatchObject({ commits: 8, aborts: 0, restrictions: 3 });
      expect((await scanMatrix(world)).matrix).toEqual({ ...MATRIX_INFLIGHT_NEVER_GRANTED, inflight: "active" });
      evidence.scenarios += 1;
      evidence.standalone_rollbacks += 1;
      evidence.scan_matrices_verified += 1;
    });

    it("an operator's bare claim of activation is not enough when the primary DB is down", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "committed-not-activated", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: true });

      const res = await planeC.coordinator.recoverOrEmergencyRollback({
        newHolderId: STANDALONE_HOLDER,
        newTokenId: "token-id-takeover",
        newToken: TOKENS.takeover,
        rollbackTargetDeploymentId: "dpl-B",
        rollbackTargetShellVersion: "1.2.0",
        primaryDbRecovered: false,
        primaryPointerActivatedAndApprovalConsumed: true,
        activeEditionMinShellVersions: ["1.2.0"],
        pollIntervalMs: 0,
        retryBackoffMs: 0,
      });

      expect(res.status).toBe("blocked_pending_primary_activation");
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect((await epochIncrements(world))).toHaveLength(0);
      evidence.scenarios += 1;
      evidence.blocked_pending_primary_activation += 1;
    });
  });

  describe("Drill 4: ops offline with nothing in flight", () => {
    it("with no lease the takeover API refuses and touches nothing", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "none-completed", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      const digest = stateDigest((await scanMatrix(world)).state);

      await expect(standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false })).rejects.toThrow(
        /No active external shell lease found to recover/,
      );

      expect(standaloneCalls(world, planeC)).toEqual([]);
      expect((await leaseOf(world))).toBeNull();
      expect(stateDigest((await scanMatrix(world)).state)).toBe(digest);
      await expectCleanLedger(world);
      evidence.scenarios += 1;
    });

    // The litmus case: ops go offline at rest (no publication in flight, no lease) and a bad
    // shell is fully live. The takeover API is right to refuse an absent lease; what is missing is
    // a separately authorized fresh rollback entry point. `standaloneEmergencyRollback` is this
    // harness's proposed name for it: a source fix adopts it or updates this adapter.
    // The authorization for a rollback with no lease, separate from the Vercel token. The shape is
    // the harness's proposal: who asks, who approves (never the same), for which target, until when.
    interface RollbackAuthorization {
      authorization_id: string;
      requester_id: string;
      approver_id: string;
      target_deployment_id: string;
      issued_at: string;
      expires_at: string;
      signature: string;
    }

    function authorization(world: ChaosWorld, overrides: Partial<RollbackAuthorization> = {}): RollbackAuthorization {
      const now = world.clock.now().getTime();
      return {
        authorization_id: "rollback-auth-fixture",
        requester_id: STANDALONE_HOLDER,
        approver_id: "approver-fixture",
        target_deployment_id: "dpl-B",
        issued_at: new Date(now - 60_000).toISOString(),
        expires_at: new Date(now + 60 * 60_000).toISOString(),
        signature: "fixture-signature",
        ...overrides,
      };
    }

    type FreshRollback = (params: {
      authorization?: RollbackAuthorization;
      holderId: string;
      tokenId: string;
      token: string;
      rollbackTargetDeploymentId: string;
      rollbackTargetShellVersion: string;
      activeEditionMinShellVersions: string[];
    }) => Promise<{ status: string }>;

    async function atRest() {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "none-completed", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      expect(await leaseOf(world)).toBeNull();
      const entry = (planeC.coordinator as unknown as { standaloneEmergencyRollback?: FreshRollback })
        .standaloneEmergencyRollback;
      return { world, planeC, entry };
    }

    unresolved({
      guarantee: "a separately authorized fresh rollback path rolls back a live shell when no lease is held",
      today: "the coordinator has no rollback entry point besides takeover, which needs an existing lease",
      holds: async () => {
        const { world, planeC, entry } = await atRest();
        expect(entry, "no standalone rollback entry point").toBeTypeOf("function");
        const request = {
          holderId: STANDALONE_HOLDER,
          tokenId: "token-id-takeover",
          token: TOKENS.takeover,
          rollbackTargetDeploymentId: "dpl-B",
          rollbackTargetShellVersion: "1.2.0",
          activeEditionMinShellVersions: ["0.9.0", "1.1.0", "1.2.0"],
        };
        const past = new Date(world.clock.now().getTime() - 1000).toISOString();
        const denied = [
          request,
          { ...request, authorization: authorization(world, { expires_at: past }) },
          { ...request, authorization: authorization(world, { approver_id: STANDALONE_HOLDER }) },
          { ...request, authorization: authorization(world, { target_deployment_id: "dpl-A" }) },
          { ...request, authorization: authorization(world), token: TOKENS.agent, tokenId: "agent" },
        ];
        for (const attempt of denied) {
          await expect(entry!.call(planeC.coordinator, attempt)).rejects.toThrow();
        }
        expect(standaloneMutations(world, planeC)).toEqual([]);
        expect(world.vercel.productionDeploymentId).toBe("dpl-C");
        expect(await leaseOf(world)).toBeNull();

        const res = await entry!.call(planeC.coordinator, { ...request, authorization: authorization(world) });
        expect(res.status).toBe("rolled_back");
        const increment = (await readLog(world.logA)).find((e) => e.op_type === "EPOCH_INCREMENT");
        expect(increment, "the rollback advances the epoch").toBeDefined();
        expect(increment!.seq).toBeLessThanOrEqual((await world.witness.peekHead())!.seq);
        expect(world.vercel.productionDeploymentId).toBe("dpl-B");
        expect(await leaseOf(world)).toBeNull();
        await expectCleanLedger(world);
      },
      observed: async () => {
        const { world, planeC, entry } = await atRest();
        expect(entry).toBeUndefined();
        // The whole method surface: any new entry point, whatever its name, fails this.
        expect(Object.getOwnPropertyNames(Object.getPrototypeOf(planeC.coordinator)).sort()).toEqual([
          "acquireLease",
          "constructor",
          "executeForwardPublication",
          "executeProviderMutationWith409Backoff",
          "readLease",
          "recoverOrEmergencyRollback",
          "waitForPositiveSettlement",
        ]);
        await expect(standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false })).rejects.toThrow(
          /No active external shell lease found to recover/,
        );
        expect(standaloneCalls(world, planeC)).toEqual([]);
        expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      },
    });

    it("self-acquiring a ROLLBACK lease first does not open a path either (freeze, zero mutations)", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "none-completed", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      await planeC.coordinator.acquireLease({
        holderId: STANDALONE_HOLDER,
        tokenId: "token-id-takeover",
        intent: {
          intent_id: "intent-standalone-rollback",
          op_id: "op-standalone-rollback",
          publication_rev: 3,
          expected_epoch: 1,
          action: "ROLLBACK",
          prev_deployment_id: "dpl-C",
          target_deployment_id: "dpl-B",
          prev_last_alias_request: world.vercel.lastAliasRequest,
          started_at: world.clock.now().toISOString(),
        },
      });

      await expect(standaloneRollback(world, planeC, { target: "dpl-B", primaryUp: false })).rejects.toBeInstanceOf(
        SettlementFreezeError,
      );
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect((await leaseOf(world))).toMatchObject({ lease_generation: 3, holder_id: STANDALONE_HOLDER });
      await expectCleanLedger(world);
      evidence.scenarios += 1;
      evidence.freezes_with_lease_retained += 1;
    });
  });

  // ---------------------------------------------------------------------------------------------
  // compareSemver: the comparator behind the compatibility gate
  // ---------------------------------------------------------------------------------------------

  describe("Drill 4: compareSemver edge cases behind the compatibility gate", () => {
    const sign = (a: string, b: string) => Math.sign(compareSemver(a, b));

    it("orders the semver.org precedence chain, in both directions", () => {
      const chain = [
        "0.9.0",
        "1.0.0-alpha",
        "1.0.0-alpha.1",
        "1.0.0-alpha.beta",
        "1.0.0-beta",
        "1.0.0-beta.2",
        "1.0.0-beta.11",
        "1.0.0-rc.1",
        "1.0.0-rc.2",
        "1.0.0-rc.10",
        "1.0.0",
        "1.0.1-rc.1",
        "1.0.1",
        "1.2.0",
        "1.10.0",
        "2.0.0-rc.1",
        "2.0.0",
      ];
      for (let i = 0; i < chain.length; i++) {
        for (let j = 0; j < chain.length; j++) {
          const a = chain[i] ?? "";
          const b = chain[j] ?? "";
          expect(`${a} vs ${b}: ${sign(a, b)}`).toBe(`${a} vs ${b}: ${Math.sign(i - j)}`);
        }
      }
      // Sorting with it is stable against the chain (transitivity over the whole set).
      expect([...chain].reverse().sort(compareSemver)).toEqual(chain);
    });

    it("treats numeric identifiers numerically and ranks them below alphanumeric ones", () => {
      expect(sign("1.0.0-rc.2", "1.0.0-rc.10")).toBe(-1);
      expect(sign("1.0.0-2", "1.0.0-10")).toBe(-1);
      expect(sign("1.0.0-99", "1.0.0-alpha")).toBe(-1);
      expect(sign("1.0.0-rc.1", "1.0.0-rc.1.0")).toBe(-1);
      expect(sign("1.0.0-rc.1", "1.0.0-rc.1")).toBe(0);
    });

    it("treats missing core components as zero", () => {
      expect(sign("1.2", "1.2.0")).toBe(0);
      expect(sign("1", "1.0.0")).toBe(0);
      expect(sign("1.2", "1.2.1")).toBe(-1);
      expect(sign("1.2-rc.1", "1.2.0")).toBe(-1);
    });

    // Hyphens are legal inside prerelease identifiers, but compareSemver splits with
    // `a.split("-", 2)`, which drops everything after the second hyphen. The gate therefore
    // accepts a 1.3.0-rc-1 target for an edition that requires 1.3.0-rc-2 (fails open).
    unresolved({
      guarantee: "prerelease identifiers containing hyphens are compared in full",
      today: "compareSemver calls 1.3.0-rc-1 and 1.3.0-rc-2 equal",
      holds: () => {
        expect(sign("1.3.0-rc-1", "1.3.0-rc-2")).toBe(-1);
        expect(sign("1.3.0-beta-2.5", "1.3.0-beta-2.7")).toBe(-1);
      },
      observed: () => {
        expect(sign("1.3.0-rc-1", "1.3.0-rc-2")).toBe(0);
        expect(sign("1.3.0-beta-2.5", "1.3.0-beta-2.7")).toBe(0);
      },
    });

    // Build metadata must be ignored for precedence. Here "+..." leaks into the last identifier
    // (or core component): 1.2.0-rc.1+build.7 passes the gate for an edition needing 1.2.0-rc.2.
    unresolved({
      guarantee: "build metadata is ignored for precedence",
      today: "compareSemver ranks 1.2.0-rc.1+build.7 above 1.2.0-rc.2 and 1.2.0+build.5 above 1.2.0",
      holds: () => {
        expect(sign("1.2.0-rc.1+build.7", "1.2.0-rc.2")).toBe(-1);
        expect(sign("1.2.0+build.5", "1.2.0")).toBe(0);
        expect(sign("1.2.0-rc.1+build.7", "1.2.0-rc.1")).toBe(0);
      },
      observed: () => {
        expect(sign("1.2.0-rc.1+build.7", "1.2.0-rc.2")).toBe(1);
        expect(sign("1.2.0+build.5", "1.2.0")).toBe(1);
        expect(sign("1.2.0-rc.1+build.7", "1.2.0-rc.1")).toBe(1);
      },
    });
  });
}
