import { generateKeyPairSync, sign, verify } from "node:crypto";
// A fresh coordinator over the same durable stores, with the release token revoked.
// All deployments, primary calls and card scans are simulated.
import type { EmergencyRollbackAuthorization } from "../../../src/coordinator/emergency.js";
import { StorageUnavailableError } from "../../../src/ledger/errors.js";
import { describe, expect, it } from "vitest";
import { ExternalShellLease, ExternalShellLeaseSchema, LogAEntry } from "../../../src/contract/jan-v1-contract.js";
import {
  IncompatibleShellError, PrimaryPublicationAdapter, PublicationRejectedError, RevokedTokenError,
  SHELL_LEASE_KEY, SerializedShellCoordinator, SettlementFreezeError, compareSemver,
} from "../../../src/coordinator/vercel.js";
import {
  ReconstructedLedgerState, RecoveryFailClosedError, TwoPhaseLedger, canonicalJson, sha256Hex,
} from "../../../src/ledger/wal.js";
import {
  ChaosWorld, LedgerAudit, PROJECT_ID, SimulatedCrash, TOKENS, VercelCall, auditLedger, auditViolations,
  grant, makeApproval, makeWorld, pointerPayload, readLog, StoreFactory, drillEvidence, resolvePlay, stateDigest,
  peekHeldLease,
} from "../support/index.js";

/** Shell version shipped by each synthetic deployment. */
const SHELL_VERSIONS: Record<string, string> = {
  "dpl-0": "0.9.0",
  "dpl-A": "1.1.0",
  "dpl-B-rc": "1.2.0-rc.3",
  "dpl-B": "1.2.0",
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

async function buildFleet(stores: StoreFactory): Promise<ChaosWorld> {
  const world = makeWorld({ stores });
  const { ledger } = world;

  await grant(ledger, "op-legacy", "EDITION_POINTER_SET", pointerPayload(EDITION.legacy, { min_shell_version: "0.9.0" }));
  await grant(ledger, "op-personalized", "EDITION_POINTER_SET", pointerPayload(EDITION.personalized, { min_shell_version: "1.1.0" }));
  await grant(ledger, "op-batch", "BATCH_MINTED", { batch_id: "batch-fixture-1", edition_id: EDITION.personalized, copies: 2 });
  for (const copy of ["personal", "withdrawn"] as const) {
    await grant(ledger, "op-credential-" + copy, "CREDENTIAL_MAPPED", {
      credential_hash: CREDENTIAL[copy], copy_id: COPY[copy], edition_id: EDITION.personalized, batch_id: "batch-fixture-1",
    });
  }
  await grant(ledger, "op-to-withdraw", "EDITION_POINTER_SET", pointerPayload(EDITION.withdrawn, { min_shell_version: "1.0.0" }));
  const wdEdition = await ledger.recordRestriction({
    epoch: 1, op_id: "op-withdraw-edition", op_type: "WITHDRAW_EDITION",
    payload: { edition_id: EDITION.withdrawn },
  });
  const wdCopy = await ledger.recordRestriction({
    epoch: 1, op_id: "op-withdraw-copy", op_type: "WITHDRAW_COPY",
    payload: { copy_id: COPY.withdrawn },
  });
  expect(wdEdition.witnessed && wdCopy.witnessed).toBe(true);

  const live = await world.coordinator.executeForwardPublication({
    holderId: "holder-release", tokenId: "token-id-release", token: TOKENS.release,
    opId: "op-generic",
    intentId: "intent-generic",
    approval: makeApproval({ edition_id: EDITION.generic, deployment_id: "dpl-B" }),
    minShellVersion: "1.2.0",
    publicationRev: 1,
    primary: world.primary,
    pollIntervalMs: 0, retryBackoffMs: 0,
  });
  expect(live.status).toBe("LIVE_VERIFIED");
  expect(world.vercel.productionDeploymentId).toBe("dpl-B");
  expect(await peekHeldLease(world.logA)).toBeNull();
  return world;
}

type Strand =
  | "completed"
  | "shell-settled-pre-propose"
  | "committed-not-activated"
  | "committed-activated-lease-held";

async function startInflightRelease(world: ChaosWorld, strand: Strand, minShellVersion = "1.3.0"): Promise<void> {
  const run = () =>
    world.coordinator.executeForwardPublication({
      holderId: "holder-release", tokenId: "token-id-release", token: TOKENS.release,
      opId: INFLIGHT_OP,
      intentId: "intent-inflight",
      approval: makeApproval({ edition_id: EDITION.inflight, deployment_id: "dpl-C" }),
      minShellVersion,
      publicationRev: 2,
      primary: world.primary,
      pollIntervalMs: 0, retryBackoffMs: 0,
    });

  let validations = 0;
  if (strand === "completed") {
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

// Record witness identity at dispatch, so a later catch-up cannot pass the ordering check.
function observeRollback(world: ChaosWorld) {
  const calls: boolean[] = [];
  const rollback = world.vercel.rollback.bind(world.vercel);
  world.vercel.rollback = async (...args) => {
    const entry = (await epochIncrements(world)).at(-1);
    const witness = await world.witness.peekHead();
    calls.push((!world.primary.alive || world.primary.revertCalls.at(-1) === 2) &&
      !!entry && entry.epoch === 2 && entry.payload?.new_epoch === 2 &&
      witness?.epoch === 2 && witness.seq === entry.seq && witness.head_hash === entry.entry_hash);
    return rollback(...args);
  };
  return calls;
}

async function takeOver(
  world: ChaosWorld,
  planeC: PlaneC,
  options: {
    target: string;
    primaryUp: boolean;
    /** An adapter that is still wired although its database is down. */
    unavailablePrimary?: PrimaryPublicationAdapter;
  },
) {
  const state = await planeC.ledger.reconstruct();
  return planeC.coordinator.recoverOrEmergencyRollback({
    newHolderId: STANDALONE_HOLDER,
    newTokenId: "token-id-takeover",
    newToken: TOKENS.takeover,
    rollbackTargetDeploymentId: options.target,
    rollbackTargetShellVersion: SHELL_VERSIONS[options.target] ?? "0.0.0",
    primaryDbRecovered: options.primaryUp,
    primary: options.primaryUp ? world.primary : options.unavailablePrimary,
    activeEditionMinShellVersions: activeMinShellVersions(state),
    pollIntervalMs: 0, retryBackoffMs: 0,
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
  const a = await auditLedger(world.logA, await world.witness.peekHead());
  expect(auditViolations(a)).toEqual([]);
  expect(a.unwitnessedDecisions).toEqual([]);
  return a;
}

async function scanMatrix(world: ChaosWorld) {
  const state = await new TwoPhaseLedger(world.logA, world.witness, { now: world.clock.now, cipher: world.cipher }).reconstruct();
  const personalCopy = state.credentialMappings.get(CREDENTIAL.personal)?.copy_id;
  const withdrawnCopy = state.credentialMappings.get(CREDENTIAL.withdrawn)?.copy_id;
  expect([personalCopy, withdrawnCopy]).toEqual([COPY.personal, COPY.withdrawn]);
  const matrix = {
    activeGeneric: resolvePlay(state, { editionId: EDITION.generic }).reason,
    personalized: resolvePlay(state, { editionId: EDITION.personalized, copyId: COPY.personal }).reason,
    legacy: resolvePlay(state, { editionId: EDITION.legacy }).reason,
    withdrawnEdition: resolvePlay(state, { editionId: EDITION.withdrawn }).reason,
    withdrawnCopy: resolvePlay(state, { editionId: EDITION.personalized, copyId: COPY.withdrawn }).reason,
    inflight: resolvePlay(state, { editionId: EDITION.inflight }).reason,
    unknown: resolvePlay(state, { editionId: "edition-never-published" }).reason,
  };
  return { matrix, state };
}

const MATRIX_INFLIGHT_NEVER_GRANTED = {
  activeGeneric: "active",
  personalized: "active",
  legacy: "active",
  withdrawnEdition: "withdrawn_edition",
  withdrawnCopy: "withdrawn_copy",
  inflight: "unavailable",
  unknown: "unavailable",
};

export function defineDrill04(stores: StoreFactory): void {
  drillEvidence("drill-04-ops-offline-litmus", () => ({}), [
    "Physical shutdown of the release host, live provider rollback and real device scans",
  ]);

  describe("Signed standalone rollback after a completed release", () => {
    async function atRest(minimum = "1.2.0") {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "completed", minimum);
      const plane = powerOffPlaneA(world, { primaryDown: true });
      const witnessed = observeRollback(world);
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const coordinator = new SerializedShellCoordinator(PROJECT_ID, world.vercel, world.logA, plane.ledger, world.clock.now, {
        verifyEmergencyAuthorization: async ({ signature, ...fields }) =>
          verify(null, Buffer.from(canonicalJson(fields)), publicKey, Buffer.from(signature, "base64")),
      });
      const authorize = (overrides: Partial<Omit<EmergencyRollbackAuthorization, "signature">> = {}) => {
        const fields = {
          project_id: PROJECT_ID, source_deployment_id: "dpl-C", target_deployment_id: "dpl-B",
          target_shell_version: "1.2.0", expected_epoch: 1, lease_generation: 3, primary_available: false,
          expires_at: new Date(world.clock.now().getTime() + 60_000).toISOString(), nonce: "fixture",
          ...overrides,
        };
        return { ...fields, signature: sign(null, Buffer.from(canonicalJson(fields)), privateKey).toString("base64") };
      };
      const run = (authorization: EmergencyRollbackAuthorization, token: string = TOKENS.takeover) =>
        coordinator.standaloneEmergencyRollback({
          authorization, holderId: STANDALONE_HOLDER, tokenId: "token-id-takeover", token,
          rollbackTargetDeploymentId: "dpl-B", rollbackTargetShellVersion: "1.2.0",
          primaryDbRecovered: false, activeEditionMinShellVersions: [], pollIntervalMs: 0, retryBackoffMs: 0,
        });
      expect(await leaseOf(world)).toBeNull();
      expect(world.primary.alive).toBe(false);
      expect((await plane.ledger.reconstruct()).editions.get(EDITION.inflight)?.min_shell_version).toBe(minimum);
      return { world, plane, witnessed, authorize, run };
    }

    it("requires a valid authorization and provider token before rolling back once without the primary", async () => {
      const { world, plane, witnessed, authorize, run } = await atRest();
      const before = await world.logA.snapshot();
      const history = [...world.witness.history];
      const valid = authorize();
      expect(await scanMatrix(world)).toMatchObject({ matrix: { ...MATRIX_INFLIGHT_NEVER_GRANTED, inflight: "active" } });
      for (const denied of [
        undefined, authorize({ expires_at: world.clock.now().toISOString() }),
        authorize({ target_deployment_id: "dpl-A" }), authorize({ project_id: "other" }),
        authorize({ lease_generation: 2 }), { ...valid, nonce: "modified" }, { ...valid, signature: "forged" },
      ]) {
        await expect(run(denied!)).rejects.toBeInstanceOf(PublicationRejectedError);
      }
      await expect(run(valid, TOKENS.agent)).rejects.toBeInstanceOf(RevokedTokenError);
      expect(standaloneMutations(world, plane)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect(await world.logA.snapshot()).toEqual(before);
      expect(world.witness.history).toEqual(history);

      await expect(run(valid)).resolves.toMatchObject({
        status: "rolled_back", newEpoch: 2, productionDeploymentId: "dpl-B", pointersPending: true,
      });
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      expect(world.vercel.lastAliasRequest).toMatchObject({
        type: "rollback", fromDeploymentId: "dpl-C", toDeploymentId: "dpl-B", jobStatus: "succeeded",
      });
      expect(await leaseOf(world)).toBeNull();
      expect(JSON.parse((await world.logA.peek(SHELL_LEASE_KEY))!.body)).toMatchObject({
        state: "released", generation: 3, pointers_pending_epoch: 2,
      });
      await expect(run(valid)).rejects.toThrow("Primary pointer reconciliation required");
      world.primary.restoreFrom(await plane.ledger.reconstruct());
      await expect(takeOver(world, plane, { target: "dpl-B", primaryUp: true }))
        .rejects.toThrow(/No active external shell lease found to recover/);
      expect(world.primary.revertCalls).toEqual([2]);
      await expect(run(valid)).rejects.toThrow(/mismatched lease generation/);
      expect(witnessed).toEqual([true]);
      expect(standaloneMutations(world, plane)).toEqual([
        { method: "rollback", deploymentId: "dpl-B", result: "201", tokenLabel: "takeover" },
      ]);
      expect(await epochIncrements(world)).toHaveLength(1);
      expect((await scanMatrix(world)).matrix).toEqual({ ...MATRIX_INFLIGHT_NEVER_GRANTED, inflight: "active" });
      await expectCleanLedger(world);
    });

    it("refuses a signed target below the ledger minimum even with an empty caller list", async () => {
      const { world, plane, witnessed, authorize, run } = await atRest("1.3.0");
      const snapshot = await world.logA.snapshot();
      const history = [...world.witness.history];
      await expect(run(authorize())).rejects.toBeInstanceOf(IncompatibleShellError);
      expect(witnessed).toEqual([]);
      expect(standaloneMutations(world, plane)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect(await world.logA.snapshot()).toEqual(snapshot);
      expect(world.witness.history).toEqual(history);
    });

    it("takeover without a lease refuses before calling the provider", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "completed", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      const digest = stateDigest((await scanMatrix(world)).state);

      await expect(takeOver(world, planeC, { target: "dpl-B", primaryUp: false })).rejects.toThrow(
        /No active external shell lease found to recover/,
      );

      expect(standaloneCalls(world, planeC)).toEqual([]);
      expect(await leaseOf(world)).toBeNull();
      expect(stateDigest((await scanMatrix(world)).state)).toBe(digest);
      await expectCleanLedger(world);
    });
  });

  describe("Takeover with the release host offline", () => {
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
      expect(activeMinShellVersions(before.state)).toEqual(["0.9.0", "1.1.0", "1.2.0"]);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const traceAtPowerOff = world.primary.trace.length;
      const planeC = powerOffPlaneA(world, { primaryDown: !primaryUp });
      const witnessed = observeRollback(world);
      const res = await takeOver(world, planeC, { target: "dpl-B", primaryUp, unavailablePrimary: wired ? unavailablePrimary : undefined });

      expect(refused, "a primary marked as not recovered is never called").toEqual([]);
      expect(witnessed).toEqual([true]);
      expect(res).toEqual({
        status: "rolled_back", opId: INFLIGHT_OP, newEpoch: 2, productionDeploymentId: "dpl-B",
        ...(!primaryUp && { pointersPending: true }),
      });
      expect(world.vercel.productionDeploymentId).toBe("dpl-B");
      expect(world.vercel.lastAliasRequest).toMatchObject({
        type: "rollback", fromDeploymentId: "dpl-C", toDeploymentId: "dpl-B", jobStatus: "succeeded",
      });
      expect(await leaseOf(world)).toBeNull();

      // Only the takeover credential touched the provider, and it sent exactly one rollback.
      expect(standaloneCalls(world, planeC).every((c) => c.tokenLabel === "takeover")).toBe(true);
      expect(standaloneMutations(world, planeC).map((c) => `${c.method}:${c.deploymentId}:${c.result}`)).toEqual([
        "rollback:dpl-B:201",
      ]);

      // EPOCH_INCREMENT is in Log A and dual-witnessed; the in-flight op is permanently aborted.
      const incs = await epochIncrements(world);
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
        expect(world.primary.revertCalls).toEqual([2]);
      } else {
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
    });

    it.each([
      { target: "dpl-A", why: "older than the active generic edition's min_shell_version 1.2.0" },
      { target: "dpl-0", why: "the legacy 0.9.0 shell" },
      { target: "dpl-B-rc", why: "a 1.2.0 release candidate, which sorts before 1.2.0" },
    ])("refuses $target ($why) without provider mutations or lease changes", async ({ target }) => {
      for (const primaryUp of [false, true]) {
        const world = await buildFleet(stores);
        await startInflightRelease(world, "shell-settled-pre-propose");
        const planeC = powerOffPlaneA(world, { primaryDown: !primaryUp });
        const leaseBefore = (await peekHeldLease(world.logA))?.body;
        expect(leaseBefore).toBeDefined();
        const logBefore = (await world.logA.keys("log/seq-")).length;
        const decisionsBefore = (await world.logA.keys("decisions/")).length;
        const history = [...world.witness.history];
        const err = await takeOver(world, planeC, { target, primaryUp }).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(IncompatibleShellError);
        expect((err as Error).message).toContain(SHELL_VERSIONS[target]);
        expect(standaloneMutations(world, planeC)).toEqual([]);
        expect(world.vercel.productionDeploymentId).toBe("dpl-C");
        // No lease replacement, new decision, epoch advance or pointer revert.
        expect((await peekHeldLease(world.logA))?.body).toBe(leaseBefore);
        expect((await world.logA.keys("log/seq-"))).toHaveLength(logBefore);
        expect((await world.logA.keys("decisions/"))).toHaveLength(decisionsBefore);
        expect(await epochIncrements(world)).toHaveLength(0);
        expect(world.primary.revertCalls).toEqual([]);
        expect(world.witness.history).toEqual(history);
        await expectCleanLedger(world);
        expect((await scanMatrix(world)).matrix).toEqual(MATRIX_INFLIGHT_NEVER_GRANTED);

        // The refusal is not sticky: a compatible target still works afterwards.
        await expect(takeOver(world, planeC, { target: "dpl-B", primaryUp })).resolves.toMatchObject({
          status: "rolled_back",
          productionDeploymentId: "dpl-B",
        });
      }
    });

    it("retains the original intent on witness failure and dispatches once with a witnessed epoch on retry", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "committed-activated-lease-held", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: false });
      const witnessed = observeRollback(world);
      const history = [...world.witness.history];
      world.witness.failNextCommits(1);

      const err = await takeOver(world, planeC, { target: "dpl-B", primaryUp: true }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SettlementFreezeError);
      expect((err as Error).message).toMatch(/EPOCH_INCREMENT to 2 was NOT confirmed by Witness B/);
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect(world.primary.revertCalls).toEqual([]);
      const lease = await leaseOf(world);
      expect(lease).toMatchObject({ lease_generation: 3, holder_id: STANDALONE_HOLDER });
      // Check the original intent while the epoch is unwitnessed.
      expect(lease?.intent).toMatchObject({ action: "PROMOTE", intent_id: "intent-inflight" });

      // Epoch 2 is visible from Log A despite witness lag.
      expect(await epochIncrements(world)).toHaveLength(1);
      expect(world.witness.history).toEqual(history);
      const { matrix, state } = await scanMatrix(world);
      expect(state.epoch).toBe(2);
      expect(state.logASeq).toBe(state.witnessedSeq + 1);
      expect(matrix).toEqual({ ...MATRIX_INFLIGHT_NEVER_GRANTED, inflight: "active" });
      expect(auditViolations(await auditLedger(world.logA, await world.witness.peekHead()))).toEqual([]);

      await expect(takeOver(world, planeC, { target: "dpl-B", primaryUp: true }))
        .resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-B" });
      expect(witnessed).toEqual([true]);
      expect(world.primary.revertCalls).toEqual([2]);
      expect(await leaseOf(world)).toBeNull();
      await expectCleanLedger(world);
    });

    it("a witness outage blocks takeover and retains the lease until retry", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      const leaseBefore = (await peekHeldLease(world.logA))?.body;
      expect(leaseBefore).toBeDefined();
      const logBefore = (await world.logA.keys("log/seq-")).length;
      world.witness.unavailable = true;

      // Reconstruction (needed to compute the compatibility envelope) fails closed.
      await expect(takeOver(world, planeC, { target: "dpl-B", primaryUp: false })).rejects.toBeInstanceOf(
        RecoveryFailClosedError,
      );
      // Even a caller with a pre-computed envelope cannot bypass the outage.
      await expect(
        planeC.coordinator.recoverOrEmergencyRollback({
          newHolderId: STANDALONE_HOLDER,
          newTokenId: "token-id-takeover",
          newToken: TOKENS.takeover,
          rollbackTargetDeploymentId: "dpl-B",
          rollbackTargetShellVersion: "1.2.0",
          primaryDbRecovered: false,
          activeEditionMinShellVersions: ["0.9.0", "1.1.0", "1.2.0"],
          pollIntervalMs: 0, retryBackoffMs: 0,
        }),
      ).rejects.toBeInstanceOf(StorageUnavailableError);

      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect((await peekHeldLease(world.logA))?.body).toBe(leaseBefore);
      expect((await world.logA.keys("log/seq-"))).toHaveLength(logBefore);
      expect((await world.logA.keys("decisions/"))).toHaveLength(7);

      // Witness back: the same standalone completes.
      world.witness.unavailable = false;
      await expect(takeOver(world, planeC, { target: "dpl-B", primaryUp: false })).resolves.toMatchObject({
        status: "rolled_back",
        newEpoch: 2,
      });
      await expectCleanLedger(world);
      expect((await scanMatrix(world)).matrix).toEqual(MATRIX_INFLIGHT_NEVER_GRANTED);
    });

    it("retries an unwitnessed ABORT and finishes with one witnessed ABORT", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "shell-settled-pre-propose");
      const planeC = powerOffPlaneA(world, { primaryDown: true });
      world.witness.failNextCommits(1);

      await expect(takeOver(world, planeC, { target: "dpl-B", primaryUp: false })).rejects.toBeInstanceOf(
        StorageUnavailableError,
      );
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect(await leaseOf(world)).toMatchObject({ lease_generation: 2, holder_id: "holder-release" });
      const mid = await auditLedger(world.logA, await world.witness.peekHead());
      expect(auditViolations(mid)).toEqual([]);
      expect(mid.unwitnessedDecisions).toEqual([INFLIGHT_OP]);
      expect(await epochIncrements(world)).toHaveLength(0);

      const res = await takeOver(world, planeC, { target: "dpl-B", primaryUp: false });

      expect(res).toMatchObject({ status: "rolled_back", newEpoch: 2, productionDeploymentId: "dpl-B" });
      const a = await expectCleanLedger(world);
      expect(a).toMatchObject({ aborts: 1, commits: 7, restrictions: 3 });
      expect(await leaseOf(world)).toBeNull();
      expect((await scanMatrix(world)).matrix).toEqual(MATRIX_INFLIGHT_NEVER_GRANTED);
    });

    it("blocks rollback of a committed pointer awaiting primary activation", async () => {
      const world = await buildFleet(stores);
      await startInflightRelease(world, "committed-not-activated", "1.2.0");
      const planeC = powerOffPlaneA(world, { primaryDown: true });

      const res = await takeOver(world, planeC, { target: "dpl-B", primaryUp: false });

      expect(world.primary.trace).toContain("activate:crash");
      expect(res).toEqual({ status: "blocked_pending_primary_activation", opId: INFLIGHT_OP, drivenCommits: [] });
      expect(standaloneMutations(world, planeC)).toEqual([]);
      expect(world.vercel.productionDeploymentId).toBe("dpl-C");
      expect(await epochIncrements(world)).toHaveLength(0);
      // The lease moves to the standalone holder but keeps the original PROMOTE intent.
      const lease = await leaseOf(world);
      expect(lease).toMatchObject({ lease_generation: 3, holder_id: STANDALONE_HOLDER });
      expect(lease?.intent).toMatchObject({ action: "PROMOTE", op_id: INFLIGHT_OP, target_deployment_id: "dpl-C" });

      // Recovery retains the witnessed COMMIT.
      const a = await expectCleanLedger(world);
      expect(a).toMatchObject({ commits: 8, aborts: 0, restrictions: 2 });
      expect(a.duplicateCommits).toEqual([]);
      expect(a.orphanedDecisions).toEqual([]);
      const { matrix, state } = await scanMatrix(world);
      expect(state.pendingLogACommits.size).toBe(0);
      expect(state.epoch).toBe(1);
      // The cold ledger still grants the committed edition.
      expect(matrix).toEqual({ ...MATRIX_INFLIGHT_NEVER_GRANTED, inflight: "active" });
    });
  });
}
