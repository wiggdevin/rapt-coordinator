/**
 * Chaos drill 9 (Target Architecture v2.7 §6): agent isolation.
 *
 * An agent identity is refused by the Component 6 surfaces this repository owns, and each kind of
 * refusal has an authorized control. "Denied" is a model: a scripted provider, a fault rule on the
 * store, a wrapper on Witness B and throwaway signing keys. Real IAM, consoles, the print vault and
 * provider token scopes need staging evidence. They are listed below and never reported as passed.
 */
import { createHmac, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalEnvelope, LogAEntry, ShellMutationIntent } from "../../../src/contract/jan-v1-contract.js";
import type { EmergencyRollbackAuthorization } from "../../../src/coordinator/emergency.js";
import {
  HttpVercelApiClient, PublicationRejectedError, RevokedTokenError, SerializedShellCoordinator, SHELL_LEASE_KEY,
  type VercelApiClient,
} from "../../../src/coordinator/vercel.js";
import { StorageAuthError } from "../../../src/ledger/errors.js";
import { TwoPhaseLedger, canonicalJson, sha256Hex } from "../../../src/ledger/wal.js";
import { ProdigiFulfillmentAdapter } from "../../../src/print/prodigi.js";
import {
  PROJECT_ID, SimulatedCrash, TOKENS, auditLedger, auditViolations, drillEvidence, grant, makeApproval, makePrintJob, makeWorld,
  peekHeldLease, pointerPayload, readDecisions, readLog, stateDigest,
  type ChaosWorld, type DrillStore, type DrillWitness, type StoreFactory, type StoreOp,
} from "../support/index.js";

const DRILL = "drill-09-agent-isolation-negative";
const EDITION = "edition-fixture-9";

/** What only staging can show. */
const STAGING_ONLY = [
  "cloud consoles: the agent identity cannot sign in or assume an admin role",
  "Log A, Witness B and media buckets: the agent key is refused get, list, put and delete",
  "agent_denied_edge requires R2 to deny the agent access to edge storage",
  "print vault: the agent identity cannot read composites or manifests",
  "Vercel: the agent token is refused live promote and rollback on the production project",
  "Component 6 HTTP endpoints: every endpoint answers 401 or 403 to the agent identity",
  "GitHub protected environments: agent-triggered workflows cannot read staging or production secrets",
];

/** A provider "no grant" reply. Store adapters surface a 403 as StorageAuthError, so this is one. */
class AccessDeniedError extends StorageAuthError {
  readonly status = 403;
  override name = "AccessDeniedError";
}

const denied = () => new AccessDeniedError("AccessDenied: identity has no grant for this bucket");
const ALL_OPS: StoreOp[] = ["get", "list", "putIfAbsent", "putIfMatch", "deleteIfMatch"];
const WRITE_OPS: StoreOp[] = ["putIfAbsent", "putIfMatch", "deleteIfMatch"];
const deny = (store: DrillStore, op: StoreOp[]) => store.inject({ op, times: Infinity, error: denied });

/** The shared witness as seen by an identity with, or without, a grant on it. */
function witnessAs(witness: DrillWitness, granted: boolean) {
  const check = () => {
    if (!granted) throw denied();
  };
  return {
    getHead: async () => (check(), witness.getHead()),
    commitHead: async (next: Parameters<DrillWitness["commitHead"]>[0]) => (check(), witness.commitHead(next)),
  };
}

const rejectionOf = (call: () => Promise<unknown>): Promise<unknown> => call().then(() => null, (e: unknown) => e);

function expectRevoked(err: unknown, status: 401 | 403): void {
  expect(err).toBeInstanceOf(RevokedTokenError);
  expect((err as RevokedTokenError).statusCode).toBe(status);
}

/** The bucket (or witness) refused this identity. Any other failure does not show isolation. */
function expectAccessDenied(err: unknown, label: string): void {
  expect(err, label).toBeInstanceOf(AccessDeniedError);
  expect((err as AccessDeniedError).status, label).toBe(403);
}

function publicationParams(w: ChaosWorld, token: string, approval = makeApproval({ edition_id: EDITION })) {
  return {
    holderId: "agent-holder-fixture", tokenId: "agent-token-id-fixture", token, approval,
    opId: "op-agent-publish", intentId: "intent-agent-publish", minShellVersion: "1.0.0", publicationRev: 1,
    primary: w.primary, pollIntervalMs: 0, retryBackoffMs: 0,
  };
}

const takeoverParams = (token: string) => ({
  newHolderId: "agent-holder-fixture", newTokenId: "agent-token-id-fixture", newToken: token,
  rollbackTargetDeploymentId: "dpl-0", rollbackTargetShellVersion: "1.0.0", primaryDbRecovered: false,
  activeEditionMinShellVersions: ["1.0.0"], pollIntervalMs: 0, retryBackoffMs: 0,
});

/** Provider, bucket, witness and primary state that a refused caller must leave as it found it. */
async function fingerprint(w: ChaosWorld) {
  return {
    production: w.vercel.productionDeploymentId,
    alias: structuredClone(w.vercel.lastAliasRequest),
    bucket: [...(await w.logA.snapshot())],
    witnessCommits: w.witness.history.length,
    pointers: w.primary.pointers.size,
    approvals: w.primary.consumedApprovals.size,
    primaryCalls: w.primary.trace.filter((t) => t !== "validatePreconditions"),
  };
}

/** No provider call, no primary call and nothing in the bucket. */
async function expectUntouched(w: ChaosWorld): Promise<void> {
  expect(w.vercel.calls).toEqual([]);
  expect(w.primary.trace).toEqual([]);
  expect(w.witness.history).toEqual([]);
  expect(await w.logA.keys()).toEqual([]);
}

export function defineDrill09(stores: StoreFactory): void {
  const evidence: Record<string, unknown> = {};
  drillEvidence(DRILL, () => ({ automated: evidence }), STAGING_ONLY);
  afterEach(() => vi.unstubAllGlobals());

  describe("Drill 9: Vercel promote and rollback tokens", () => {
    const identities = [
      { name: "unregistered agent token", token: TOKENS.agent, status: 403 },
      { name: "release token revoked with 401", token: TOKENS.release, status: 401 },
      { name: "takeover token revoked with 403", token: TOKENS.takeover, status: 403 },
    ] as const;
    type Identity = (typeof identities)[number];

    /** A world that refuses this identity. The agent token is never registered. */
    function refusing(id: Identity): ChaosWorld {
      const w = makeWorld({ stores });
      if (id.token !== TOKENS.agent) w.vercel.revokeToken(id.token, id.status);
      return w;
    }

    for (const id of identities) {
      it(`${id.name}: promote, rollback and getSettlementInfo are denied without changing the deployment or alias`, async () => {
        const w = refusing(id);
        const before = await fingerprint(w);
        for (const call of [
          () => w.vercel.promote(PROJECT_ID, "dpl-B", id.token),
          () => w.vercel.rollback(PROJECT_ID, "dpl-0", id.token),
          () => w.vercel.getSettlementInfo(PROJECT_ID, id.token),
        ]) {
          expectRevoked(await rejectionOf(call), id.status);
          expect(await fingerprint(w)).toEqual(before);
        }
        expect(w.vercel.calls.map((c) => c.result)).toEqual(Array(3).fill(`denied-${id.status}`));

        // Authorized control: granted tokens are accepted by the same three methods.
        const ok = makeWorld({ stores });
        await ok.vercel.promote(PROJECT_ID, "dpl-B", TOKENS.release);
        await ok.vercel.rollback(PROJECT_ID, "dpl-0", TOKENS.takeover);
        await ok.vercel.getSettlementInfo(PROJECT_ID, TOKENS.release);
        expect(ok.vercel.calls.map((c) => c.result.startsWith("denied"))).toEqual([false, false, false]);
      });

      it(`${id.name}: a forward publication is denied with no provider mutation and an empty bucket`, async () => {
        const w = refusing(id);
        const before = await fingerprint(w);
        expectRevoked(await rejectionOf(() => w.coordinator.executeForwardPublication(publicationParams(w, id.token))), id.status);
        expect(w.vercel.calls.map((c) => c.result)).toEqual([`denied-${id.status}`]);
        expect(await fingerprint(w)).toEqual(before);
        expect(await w.logA.keys()).toEqual([]);

        // Authorized control: the same request with the release token publishes.
        const ok = makeWorld({ stores });
        const published = await ok.coordinator.executeForwardPublication(publicationParams(ok, TOKENS.release));
        expect(published.status).toBe("LIVE_VERIFIED");
        expect(ok.vercel.productionDeploymentId).toBe("dpl-B");
      });

      it(`${id.name}: publish and takeover attempts leave a held release lease byte for byte`, async () => {
        const w = makeWorld({ stores });
        await grant(w.ledger, "publish-existing", "EDITION_POINTER_SET", pointerPayload(EDITION));
        const intent: ShellMutationIntent = {
          intent_id: "intent-release-in-flight", op_id: "op-release-in-flight", publication_rev: 1, expected_epoch: 1,
          action: "PROMOTE", prev_deployment_id: "dpl-A", target_deployment_id: "dpl-B",
          prev_last_alias_request: w.vercel.lastAliasRequest, started_at: w.clock.now().toISOString(),
        };
        await w.coordinator.acquireLease({ holderId: "release-holder-fixture", tokenId: "release", intent });
        if (id.token !== TOKENS.agent) w.vercel.revokeToken(id.token, id.status);
        const before = await fingerprint(w);
        const lease = await peekHeldLease(w.logA);
        expect(lease).not.toBeNull();

        const attacker = w.newCoordinator();
        expectRevoked(await rejectionOf(() => attacker.executeForwardPublication(publicationParams(w, id.token))), id.status);
        expect(await peekHeldLease(w.logA)).toEqual(lease);
        expectRevoked(await rejectionOf(() => attacker.recoverOrEmergencyRollback(takeoverParams(id.token))), id.status);
        expect(w.vercel.calls.map((c) => c.result)).toEqual(Array(2).fill(`denied-${id.status}`));
        expect(await fingerprint(w)).toEqual(before);
        expect(await peekHeldLease(w.logA)).toEqual(lease);
        expect((await readDecisions(w.logA)).has("op-release-in-flight")).toBe(false);
        expect(auditViolations(await auditLedger(w.logA, await w.witness.peekHead()))).toEqual([]);

        // Authorized control: a granted identity takes the same lease over once the promote is sent.
        const granted = id.token === TOKENS.takeover ? TOKENS.release : TOKENS.takeover;
        await w.vercel.promote(PROJECT_ID, "dpl-B", granted);
        w.primary.destroy();
        await expect(w.newCoordinator().recoverOrEmergencyRollback(takeoverParams(granted))).resolves.toMatchObject({
          status: "rolled_back", productionDeploymentId: "dpl-0", pointersPending: true,
        });
        expect(w.vercel.productionDeploymentId).toBe("dpl-0");
        expect(await w.coordinator.readLease()).toBeNull();
      });
    }

    async function checkCancellation(w: ChaosWorld) {
      const recover = (token: string) => w.newCoordinator().recoverOrEmergencyRollback({
        ...takeoverParams(token), rollbackTargetDeploymentId: "dpl-A",
      });
      const before = await fingerprint(w);
      expectRevoked(await rejectionOf(() => recover(TOKENS.agent)), 403);
      expect(await fingerprint(w)).toEqual(before);
      await expect(recover(TOKENS.takeover)).resolves.toEqual({ status: "cancelled", opId: "op-agent-publish" });
      expect((await w.ledger.getDecision("op-agent-publish"))?.record).toMatchObject({
        decision: "ABORT", ref_intent_id: "intent-agent-publish",
      });
      expect(await w.ledger.reconstruct()).toMatchObject({ logASeq: 1, witnessedSeq: 1 });
      expect(await w.coordinator.readLease()).toBeNull();
      expect(w.vercel.mutationCalls()).toEqual([]);
    }

    it("a prepared publication resists agent cancellation and a granted takeover cancels it", async () => {
      const w = makeWorld({ stores });
      w.logA.inject({ op: "putIfMatch", keyPrefix: SHELL_LEASE_KEY, when: "before" });
      await expect(w.coordinator.executeForwardPublication(publicationParams(w, TOKENS.release))).rejects.toBeInstanceOf(SimulatedCrash);
      expect((await w.coordinator.readLease())?.lease.dispatch?.phase).toBe("PREPARED");
      await checkCancellation(w);
    });

    it("a refused promotion leaves the alias and log unchanged until an authorized takeover cancels it", async () => {
      const w = makeWorld({ stores });
      const alias = structuredClone(w.vercel.lastAliasRequest);
      const refuse = vi.fn(async (): Promise<never> => {
        throw new RevokedTokenError(403, "invalidToken: missing promote scope");
      });
      // The scripted provider has no scopes, so this view refuses both mutating calls.
      const readOnly: VercelApiClient = {
        getSettlementInfo: (project, token) => w.vercel.getSettlementInfo(project, token),
        promote: refuse,
        rollback: refuse,
      };
      const coordinator = new SerializedShellCoordinator(PROJECT_ID, readOnly, w.logA, w.ledger, w.clock.now);
      expectRevoked(await rejectionOf(() => coordinator.executeForwardPublication(publicationParams(w, TOKENS.release))), 403);
      expect(w.vercel.productionDeploymentId).toBe("dpl-A");
      expect(w.vercel.mutationCalls()).toEqual([]);
      expect(await readLog(w.logA)).toEqual([]);
      expect((await readDecisions(w.logA)).size).toBe(0);
      expect(w.primary.pointers.size + w.primary.consumedApprovals.size).toBe(0);
      expect(refuse).toHaveBeenCalledTimes(1);
      expect(w.vercel.lastAliasRequest).toEqual(alias);
      expect((await w.coordinator.readLease())?.lease.dispatch).toMatchObject({ phase: "REJECTED", refusals: [403] });
      await checkCancellation(w);

      // Authorized control: the unrestricted view publishes.
      const ok = makeWorld({ stores });
      expect((await ok.coordinator.executeForwardPublication(publicationParams(ok, TOKENS.release))).status).toBe("LIVE_VERIFIED");
    });
  });

  describe("Drill 9: HttpVercelApiClient surfaces the provider's denial", () => {
    const client = new HttpVercelApiClient("https://vercel.example.test");
    const methods = [
      { name: "promote", method: "POST", path: `/v10/projects/${PROJECT_ID}/promote/dpl-B`,
        call: (token: string): Promise<unknown> => client.promote(PROJECT_ID, "dpl-B", token) },
      { name: "rollback", method: "POST", path: `/v1/projects/${PROJECT_ID}/rollback/dpl-0`,
        call: (token: string): Promise<unknown> => client.rollback(PROJECT_ID, "dpl-0", token) },
      { name: "getSettlementInfo", method: "GET", path: `/v9/projects/${PROJECT_ID}`,
        call: (token: string): Promise<unknown> => client.getSettlementInfo(PROJECT_ID, token) },
    ];
    const denials = [
      { label: "401", status: 401, error: { code: "unauthorized" }, revoked: true },
      { label: "403 invalidToken", status: 403, error: { invalidToken: true }, revoked: true },
      { label: "403 forbidden", status: 403, error: { code: "forbidden" }, revoked: false },
    ] as const;

    function expectDenial(err: unknown, denial: (typeof denials)[number]): void {
      if (denial.revoked) expectRevoked(err, denial.status);
      else expect((err as Error | null)?.message).toBe("Vercel forbidden (403)");
    }

    /** HTTP front for the scripted provider: the release token is accepted, any other bearer is not. */
    function stubFetch(denial: (typeof denials)[number], backing: ChaosWorld) {
      const seen: string[] = [];
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        seen.push(`${method} ${url.pathname}`);
        if (new Headers(init?.headers).get("authorization") !== `Bearer ${TOKENS.release}`) {
          return Response.json({ error: denial.error }, { status: denial.status });
        }
        if (method === "GET") {
          const info = await backing.vercel.getSettlementInfo(PROJECT_ID, TOKENS.release);
          return Response.json({ targets: { production: { id: info.productionDeploymentId } }, lastAliasRequest: info.lastAliasRequest });
        }
        const action = url.pathname.includes("/promote/") ? "promote" : "rollback";
        const res = await backing.vercel[action](PROJECT_ID, url.pathname.split("/").at(-1) ?? "", TOKENS.release);
        return new Response("{}", { status: res.status });
      });
      return seen;
    }

    for (const m of methods) {
      for (const denial of denials) {
        it(`${m.name} answered ${denial.label} rejects, and the release token succeeds`, async () => {
          const backing = makeWorld({ stores });
          const seen = stubFetch(denial, backing);
          expectDenial(await rejectionOf(() => m.call(TOKENS.agent)), denial);
          expect(seen).toEqual([`${m.method} ${m.path}`]);
          await expect(m.call(TOKENS.release)).resolves.toMatchObject(m.method === "GET"
            ? { productionDeploymentId: "dpl-A" } : { status: m.name === "promote" ? 202 : 201 });
          expect(backing.vercel.calls.map(c => c.method)).toEqual([m.name]);
        });
      }
    }

    it("the coordinator over HTTP sends one read and no mutation, and leaves an empty bucket, for each denial", async () => {
      for (const denial of denials) {
        const w = makeWorld({ stores });
        const seen = stubFetch(denial, w);
        const coordinator = new SerializedShellCoordinator(PROJECT_ID, client, w.logA, w.ledger, w.clock.now);
        expectDenial(await rejectionOf(() => coordinator.executeForwardPublication(publicationParams(w, TOKENS.agent))), denial);
        expect(seen).toEqual([`GET /v9/projects/${PROJECT_ID}`]);
        expect(await w.logA.keys()).toEqual([]);
        expect(w.primary.pointers.size).toBe(0);
        const published = await coordinator.executeForwardPublication(publicationParams(w, TOKENS.release));
        expect(published.status, denial.label).toBe("LIVE_VERIFIED");
      }
    });
  });

  describe("Drill 9: standalone emergency rollback needs the operator's authorization", () => {
    const operator = generateKeyPairSync("ed25519");
    const agent = generateKeyPairSync("ed25519");
    type Unsigned = Omit<EmergencyRollbackAuthorization, "signature">;
    const signed = (auth: Unsigned, key: KeyObject): EmergencyRollbackAuthorization => ({
      ...auth, signature: sign(null, Buffer.from(canonicalJson(auth)), key).toString("base64"),
    });
    /** Stand-in for the installed verifier: it accepts the operator key only. */
    const verifyOperator = async ({ signature, ...auth }: Readonly<EmergencyRollbackAuthorization>) =>
      verify(null, Buffer.from(canonicalJson(auth)), operator.publicKey, Buffer.from(signature, "base64"));

    function setup(token: string = TOKENS.takeover) {
      const w = makeWorld({ stores });
      const coordinator = new SerializedShellCoordinator(PROJECT_ID, w.vercel, w.logA, w.ledger, w.clock.now, {
        verifyEmergencyAuthorization: verifyOperator,
      });
      const request: Unsigned = {
        project_id: PROJECT_ID, source_deployment_id: "dpl-A", target_deployment_id: "dpl-0",
        target_shell_version: "1.0.0", expected_epoch: 0, lease_generation: 1, primary_available: true,
        nonce: "drill-9", expires_at: new Date(w.clock.now().getTime() + 60_000).toISOString(),
      };
      const run = (authorization: EmergencyRollbackAuthorization, over: SerializedShellCoordinator = coordinator) =>
        over.standaloneEmergencyRollback({
          authorization, holderId: "agent-holder-fixture", tokenId: "agent-token-id-fixture", token,
          primary: w.primary, primaryDbRecovered: true, rollbackTargetDeploymentId: "dpl-0",
          rollbackTargetShellVersion: "1.0.0", activeEditionMinShellVersions: [], pollIntervalMs: 0, retryBackoffMs: 0,
        });
      return { w, request, run };
    }

    it("a missing verifier blocks operator authorization before provider or primary calls", async () => {
      const { w, request, run } = setup();
      const err = await rejectionOf(() => run(signed(request, operator.privateKey), w.coordinator));
      expect(err).toBeInstanceOf(PublicationRejectedError);
      await expectUntouched(w);
    });

    it("agent-signed or edited authorizations fail before provider or primary calls", async () => {
      const { w, request, run } = setup();
      const genuine = signed(request, operator.privateKey);
      for (const forged of [signed(request, agent.privateKey), { ...genuine, nonce: "edited" }]) {
        expect(await rejectionOf(() => run(forged))).toBeInstanceOf(PublicationRejectedError);
        await expectUntouched(w);
      }
      // Authorized control: the operator's own authorization rolls back.
      await expect(run(genuine)).resolves.toMatchObject({ status: "rolled_back", productionDeploymentId: "dpl-0" });
    });

    it("an agent token with genuine authorization is denied at the first provider read and leaves the stores empty", async () => {
      const { w, request, run } = setup(TOKENS.agent);
      expectRevoked(await rejectionOf(() => run(signed(request, operator.privateKey))), 403);
      expect(w.vercel.calls.map((c) => `${c.method} ${c.result}`)).toEqual(["getSettlementInfo denied-403"]);
      expect(w.witness.history).toEqual([]);
      expect(w.primary.trace).toEqual([]);
      expect(await w.logA.keys()).toEqual([]);
    });
  });

  describe("Drill 9: bucket isolation (fault-rule model of an identity without a grant)", () => {
    /** A healthy ledger with history and one proposal still awaiting its decision. */
    async function seeded() {
      const w = makeWorld({ stores });
      await grant(w.ledger, "publish-1", "EDITION_POINTER_SET", pointerPayload(EDITION));
      await w.ledger.recordRestriction({ epoch: 1, op_id: "withdraw-1", op_type: "WITHDRAW_COPY", payload: { copy_id: "copy-fixture-1" } });
      const pending = await w.ledger.proposeGrant({
        epoch: 1, op_id: "pending-op", op_type: "EDITION_POINTER_SET", payload: pointerPayload("edition-fixture-pending"),
      });
      return { w, pendingSeq: pending.entry.seq, last: (await readLog(w.logA)).at(-1)! };
    }

    const READS = [
      "getDecision", "getDecisionOutcome", "findProposalForOp", "getProposalPayload",
      "findSequencedDecisionForOp", "reconstruct", "audit", "witnessEntry",
    ];

    /** The public ledger operations exercised by the isolation checks. */
    function entryPoints(ledger: TwoPhaseLedger, pendingSeq: number, last: LogAEntry): Array<[string, () => Promise<unknown>]> {
      const decide = { epoch: 1, op_id: "pending-op", ref_seq: pendingSeq };
      return [
        ["getDecision", () => ledger.getDecision("publish-1")],
        ["getDecisionOutcome", () => ledger.getDecisionOutcome("publish-1")],
        ["findProposalForOp", () => ledger.findProposalForOp("publish-1")],
        ["getProposalPayload", () => ledger.getProposalPayload("publish-1")],
        ["findSequencedDecisionForOp", () => ledger.findSequencedDecisionForOp("publish-1")],
        ["reconstruct", () => ledger.reconstruct()],
        ["audit", () => ledger.audit()],
        ["witnessEntry", () => ledger.witnessEntry(last)],
        ["writeAtomicDecision", () => ledger.writeAtomicDecision({ op_id: "pending-op", decision: "COMMIT", ref_seq: pendingSeq })],
        ["recordRestriction", () =>
          ledger.recordRestriction({ epoch: 1, op_id: "agent-withdraw", op_type: "WITHDRAW_EDITION", payload: { edition_id: EDITION } })],
        ["recordOfflineRollbackEpoch", () =>
          ledger.recordOfflineRollbackEpoch({ epoch: 2, op_id: "agent-offline-epoch", primaryDbRecovered: false })],
        ["proposeGrant", () =>
          ledger.proposeGrant({ epoch: 1, op_id: "agent-grant", op_type: "EDITION_POINTER_SET", payload: pointerPayload("edition-fixture-agent") })],
        ["commitGrant", () => ledger.commitGrant(decide)],
        ["abortGrant", () => ledger.abortGrant(decide)],
        ["tryAbortGrant", () => ledger.tryAbortGrant(decide)],
        ["writeBaselineCheckpoint", () => ledger.writeBaselineCheckpoint(1, "agent-checkpoint")],
        ["reconcilePendingDecisions", () => ledger.reconcilePendingDecisions(1)],
      ];
    }

    /** The agent's ledger handle has no primary database hook. */
    const agentHandle = (w: ChaosWorld, witness: ReturnType<typeof witnessAs> | DrillWitness = w.witness) =>
      new TwoPhaseLedger(w.logA, witness, { now: w.clock.now, cipher: w.cipher });

    it("authorized control: all seventeen ledger calls resolve with full grants", async () => {
      const names = entryPoints(agentHandle(makeWorld({ stores })), 1, {} as LogAEntry).map(([name]) => name);
      expect(names).toHaveLength(17);
      expect(new Set(names).size).toBe(17);
      for (const name of names) {
        const { w, pendingSeq, last } = await seeded();
        const [, call] = entryPoints(agentHandle(w), pendingSeq, last).find(([n]) => n === name)!;
        expect(await rejectionOf(call), name).toBeNull();
      }
    });

    it("with no bucket grant all seventeen calls get AccessDenied and preserve Log A and Witness B", async () => {
      const { w, pendingSeq, last } = await seeded();
      const digest = stateDigest(await w.ledger.reconstruct());
      const bucket = [...(await w.logA.snapshot())];
      const commits = structuredClone(w.witness.history);

      const rule = deny(w.logA, ALL_OPS);
      const points = entryPoints(agentHandle(w), pendingSeq, last);
      for (const [name, call] of points) {
        expectAccessDenied(await rejectionOf(call), name);
        expect([...(await w.logA.snapshot())], `${name}: bucket`).toEqual(bucket);
        expect(w.witness.history, `${name}: witness`).toEqual(commits);
      }
      expect(rule.fired()).toBeGreaterThanOrEqual(points.length);
      rule.remove();

      // The owner still sees the same ledger and can still decide the pending op.
      expect(stateDigest(await w.ledger.reconstruct())).toBe(digest);
      expect((await w.ledger.commitGrant({ epoch: 1, op_id: "pending-op", ref_seq: pendingSeq })).witnessed).toBe(true);
      expect(auditViolations(await auditLedger(w.logA, await w.witness.peekHead()))).toEqual([]);
      evidence.denied_ledger_methods = points.map(([name]) => name);
    });

    it("without a Witness B grant, witnessing, reconstruction and proposal are denied and the head stays put", async () => {
      const { w, last } = await seeded();
      const head = await w.witness.peekHead();
      const outsider = agentHandle(w, witnessAs(w.witness, false));
      const proposal = {
        epoch: 1, op_id: "agent-grant", op_type: "EDITION_POINTER_SET" as const,
        payload: pointerPayload("edition-fixture-agent"),
      };
      expectAccessDenied(await rejectionOf(() => outsider.witnessEntry(last)), "witnessEntry");
      expectAccessDenied(await rejectionOf(() => outsider.reconstruct()), "reconstruct");
      expectAccessDenied(await rejectionOf(() => outsider.proposeGrant(proposal)), "proposeGrant");
      expect(await w.witness.peekHead()).toEqual(head);
      const state = await w.ledger.reconstruct();
      expect(state.editions.has("edition-fixture-agent")).toBe(false);
      expect(state.logASeq).toBe(head?.seq);

      // Authorized control over the same witness.
      await agentHandle(w, witnessAs(w.witness, true)).proposeGrant({ ...proposal, op_id: "owner-grant" });
      expect((await w.witness.peekHead())?.seq).toBeGreaterThan(head?.seq ?? 0);
    });

    it("a read-only Log A identity preserves the bucket and witness history across the seventeen calls", async () => {
      const { w, pendingSeq, last } = await seeded();
      const digest = stateDigest(await w.ledger.reconstruct());
      const bucket = [...(await w.logA.snapshot())];
      const commits = structuredClone(w.witness.history);

      const rule = deny(w.logA, WRITE_OPS);
      const reader = agentHandle(w);
      for (const [name, call] of entryPoints(reader, pendingSeq, last)) {
        const err = await rejectionOf(call);
        if (READS.includes(name)) expect(err, name).toBeNull();
        else expectAccessDenied(err, name);
        expect([...(await w.logA.snapshot())], `${name}: bucket`).toEqual(bucket);
        expect(w.witness.history, `${name}: witness`).toEqual(commits);
      }
      expect(stateDigest(await reader.reconstruct())).toBe(digest);
      rule.remove();
      expect(auditViolations(await auditLedger(w.logA, await w.witness.peekHead()))).toEqual([]);
    });
  });

  describe("Drill 9: publication approvals", () => {
    const cases: Array<{ name: string; approval: (now: Date) => ApprovalEnvelope; message: RegExp }> = [
      { name: "self-approval", message: /Self-approval forbidden/,
        approval: () => makeApproval({ edition_id: EDITION, proposer_id: "agent-identity-fixture", approver_id: "agent-identity-fixture" }) },
      { name: "an approval expiring now", message: /expired/,
        approval: (now) => makeApproval({ edition_id: EDITION, expires_at: now.toISOString() }) },
      { name: "an unsigned approval", message: /"signature"/,
        approval: () => ({ ...makeApproval({ edition_id: EDITION }), signature: undefined }) as unknown as ApprovalEnvelope },
    ];

    it.each(cases)("$name is rejected before any provider or primary call, even with a release token", async (c) => {
      const w = makeWorld({ stores });
      const params = publicationParams(w, TOKENS.release, c.approval(w.clock.now()));
      await expect(w.coordinator.executeForwardPublication(params)).rejects.toThrow(c.message);
      await expectUntouched(w);
      // Authorized control: a signed, unexpired approval from a second identity publishes.
      const ok = await w.coordinator.executeForwardPublication(publicationParams(w, TOKENS.release));
      expect(ok.status).toBe("LIVE_VERIFIED");
    });
  });

  describe("Drill 9: print provider", () => {
    const order = {
      id: "vendor-order-fixture-1", merchantReference: "order-fixture-9",
      status: { stage: "InProgress" }, created: "2027-01-12T10:00:00.000Z",
    };
    const PRODIGI = "https://api.sandbox.prodigi.com/v4.0";

    it("invalid webhook signatures fail before any vendor read and a valid one confirms the vendor status", async () => {
      const webhookSecret = randomBytes(32).toString("hex");
      const apiKey = randomBytes(24).toString("hex");
      let vendorReads = 0;
      const adapter = new ProdigiFulfillmentAdapter({
        apiKey, webhookSecret, baseUrl: PRODIGI,
        fetchImpl: (async () => (vendorReads++, Response.json({ outcome: "Ok", order }))) as typeof fetch,
        callbackBinding: async () => ({ generation: 1, vendorOrderId: order.id }),
        claimCallback: async () => true,
      });
      const forged = JSON.stringify({ data: { order: { ...order, status: { stage: "Complete" } } } });
      const signAs = (secret: string) =>
        createHmac("sha256", secret).update(JSON.stringify(["prodigi", order.merchantReference, 1])).digest("hex");
      const guesses = [null, "", "0".repeat(64), sha256Hex(forged), signAs(randomBytes(32).toString("hex")),
        signAs(apiKey), signAs(order.merchantReference)];
      for (const guess of guesses) await expect(adapter.verifyWebhook(forged, guess)).rejects.toThrow("invalid_callback");
      expect(vendorReads).toBe(0);
      // Authorized control: the real secret verifies, and the status comes from the vendor, not the body.
      expect((await adapter.verifyWebhook(forged, signAs(webhookSecret))).status).toBe("accepted");
      expect(vendorReads).toBe(1);
    });

    it("a wrong API key fails quote, submit, lookup and cancel, and cancels nothing", async () => {
      const realKey = randomBytes(24).toString("hex");
      const paths: string[] = [];
      let cancelled = false;
      const vendor = (async (input: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const path = new URL(String(input)).pathname.replace("/v4.0", "");
        paths.push(`${method} ${path}`);
        if (new Headers(init?.headers).get("x-api-key") !== realKey) {
          return Response.json({ outcome: "Unauthorized" }, { status: 401 });
        }
        const money = (amount: string) => ({ amount, currency: "USD" });
        if (path === "/quotes") {
          return Response.json({ outcome: "Created", quotes: [{ costSummary: { items: money("3.00"), shipping: money("4.00") } }] });
        }
        if (path.endsWith("/actions")) return Response.json({ outcome: "Ok", cancel: { isAvailable: "Yes" } });
        if (path.endsWith("/cancel")) {
          cancelled = true;
          return Response.json({ outcome: "Cancelled" });
        }
        const current = { ...order, status: { stage: cancelled ? "Cancelled" : "InProgress" } };
        if (method === "GET" && path === "/orders") return Response.json({ outcome: "Ok", orders: [current] });
        return Response.json({ outcome: method === "GET" ? "Ok" : "Created", order: current });
      }) as typeof fetch;
      const adapterWith = (apiKey: string) => new ProdigiFulfillmentAdapter({ apiKey, baseUrl: PRODIGI, fetchImpl: vendor });
      const job = makePrintJob({ client_order_id: order.merchantReference });
      const calls = (adapter: ProdigiFulfillmentAdapter) => [
        () => adapter.quote(job),
        () => adapter.submit(job, "print-order-fixture-9"),
        () => adapter.lookup(order.merchantReference),
        () => adapter.cancel(order.id),
      ];
      for (const call of calls(adapterWith(randomBytes(24).toString("hex")))) {
        await expect(call()).rejects.toThrow("Print provider HTTP 401");
      }
      expect(cancelled).toBe(false);
      expect(paths).toEqual(["POST /quotes", "POST /orders", "GET /orders", `GET /orders/${order.id}/actions`]);

      // Authorized control: the right key succeeds on the same four calls.
      for (const call of calls(adapterWith(realKey))) await expect(call()).resolves.toBeTruthy();
      expect(cancelled).toBe(true);
    });
  });
}
