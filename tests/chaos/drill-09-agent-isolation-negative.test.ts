/**
 * Chaos Drill 9 (Target Architecture v2.7 §6):
 *   "Agent-isolation negative test proving dedicated non-admin agent identities are denied
 *    across every Component 6 endpoint, console, bucket, print vault, and Vercel live
 *    promote/rollback token."
 *
 * What is proven here, against the REAL code in this repository:
 *   - An unregistered agent token and a revoked token are denied on every VercelApiClient
 *     method, both through the scripted provider and through HttpVercelApiClient (401, 403).
 *   - SerializedShellCoordinator driven with such a token makes zero provider mutations, writes
 *     nothing to the ledger, and never touches or releases a lease held by someone else.
 *   - TwoPhaseLedger on a bucket the identity has no grant for fails at every entry point and
 *     leaves no partial state; a read-only identity cannot grant.
 *   - Self-approval and expired approvals are rejected before any provider call.
 *   - A party without the Prodigi webhook secret cannot forge an event; a wrong API key is an
 *     error, never a fabricated success.
 *   - Static hygiene for a public repository: no credential-shaped strings, no .env files.
 *
 * What is NOT proven here. "Denied bucket" and "denied token" are models: a fault rule and a
 * scripted provider stand in for IAM. Whether the real agent identities are actually denied on
 * the cloud consoles, the real buckets, the print vault and the real Vercel token scopes can
 * only be shown on staging. Those surfaces are listed in STAGING_ONLY_SURFACES and emitted as
 * "requires_staging_evidence"; nothing in this file claims they passed.
 */
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellMutationIntent } from "../../src/contract/jan-v1-contract.js";
import {
  HttpVercelApiClient,
  PublicationRejectedError,
  RevokedTokenError,
  SHELL_LEASE_KEY,
  SerializedShellCoordinator,
  VercelApiClient,
  VercelProjectSettlementInfo,
} from "../../src/coordinator/vercel.js";
import { TwoPhaseLedger, sha256Hex } from "../../src/ledger/wal.js";
import { ProdigiFulfillmentAdapter } from "../../src/print/prodigi.js";
import {
  ChaosObjectStore,
  ChaosWitnessStore,
  ChaosWorld,
  PROJECT_ID,
  StoreOp,
  TOKENS,
  auditLedger,
  auditViolations,
  grant,
  makeApproval,
  makePrintJob,
  makeWorld,
  pointerPayload,
  readDecisions,
  readLog,
  recordEvidence,
  stateDigest,
} from "./support/index.js";

const DRILL = "drill-09-agent-isolation-negative";
const EDITION = "edition-fixture-9";
const PRODIGI_BASE = "https://prodigi.example.test/v4.0";
const VERCEL_BASE = "https://vercel.example.test";

let savedProdigiBaseUrl: string | undefined;
beforeEach(() => {
  savedProdigiBaseUrl = process.env.PRODIGI_BASE_URL;
  delete process.env.PRODIGI_BASE_URL;
});
afterEach(() => {
  if (savedProdigiBaseUrl === undefined) delete process.env.PRODIGI_BASE_URL;
  else process.env.PRODIGI_BASE_URL = savedProdigiBaseUrl;
  vi.unstubAllGlobals();
});

/** Surfaces that only staging can prove. Data, not a result. */
const STAGING_ONLY_SURFACES = [
  { surface: "cloud consoles (Cloudflare, Backblaze, Vercel, Stripe, Prodigi)", check: "agent identity cannot sign in or assume an admin role" },
  { surface: "Log A bucket IAM (R2)", check: "agent key gets AccessDenied on get, list, put and delete" },
  { surface: "Witness B bucket IAM (B2)", check: "agent key gets AccessDenied on read and write of the head" },
  { surface: "customer media staging bucket", check: "agent key cannot list or read staging/<order>/ prefixes" },
  { surface: "print vault", check: "agent identity cannot read print composites or manifests" },
  { surface: "Vercel token scopes", check: "agent token is rejected by live promote and rollback on the production project" },
  { surface: "Component 6 HTTP endpoints", check: "every endpoint returns 401/403 to the agent identity" },
  { surface: "GitHub Actions protected environments", check: "agent-triggered workflows cannot read staging or production secrets" },
] as const;

const evidence: Record<string, unknown> = {};
afterAll(() => {
  recordEvidence(DRILL, {
    status: "automated_layer_passed_requires_staging_evidence",
    automated: evidence,
    requires_staging_evidence: STAGING_ONLY_SURFACES,
  });
});

/** Stand-in for the provider's "no grant for this identity" response. */
class AccessDeniedError extends Error {
  readonly status = 403;
  constructor() {
    super("AccessDenied: identity has no grant for this bucket");
    this.name = "AccessDeniedError";
  }
}

const ALL_OPS: StoreOp[] = ["get", "list", "putIfAbsent", "putIfMatch", "deleteIfMatch"];
const WRITE_OPS: StoreOp[] = ["putIfAbsent", "putIfMatch", "deleteIfMatch"];

function deny(store: ChaosObjectStore, ops: StoreOp[]) {
  return store.inject({ op: ops, times: Infinity, when: "before", error: () => new AccessDeniedError() });
}

function publicationParams(w: ChaosWorld, token: string, overrides: Record<string, unknown> = {}) {
  return {
    holderId: "agent-holder-fixture",
    tokenId: "agent-token-id-fixture",
    token,
    opId: "op-agent-publish",
    intentId: "intent-agent-publish",
    approval: makeApproval({ edition_id: EDITION }),
    minShellVersion: "1.0.0",
    publicationRev: 1,
    primary: w.primary,
    pollIntervalMs: 0,
    retryBackoffMs: 0,
    ...overrides,
  };
}

function rollbackParams(token: string) {
  return {
    newHolderId: "agent-holder-fixture",
    newTokenId: "agent-token-id-fixture",
    newToken: token,
    rollbackTargetDeploymentId: "dpl-0",
    rollbackTargetShellVersion: "1.0.0",
    primaryDbRecovered: false,
    activeEditionMinShellVersions: ["1.0.0"],
    pollIntervalMs: 0,
    retryBackoffMs: 0,
  };
}

function releaseIntent(w: ChaosWorld): ShellMutationIntent {
  return {
    intent_id: "intent-release-in-flight",
    op_id: "op-release-in-flight",
    publication_rev: 1,
    expected_epoch: 1,
    action: "PROMOTE",
    prev_deployment_id: "dpl-A",
    target_deployment_id: "dpl-B",
    prev_last_alias_request: w.vercel.lastAliasRequest,
    started_at: w.clock.now().toISOString(),
  };
}

/** Everything an unauthorised caller must leave untouched. */
function providerAndLedgerFingerprint(w: ChaosWorld) {
  return {
    production: w.vercel.productionDeploymentId,
    lastAliasRequest: w.vercel.lastAliasRequest,
    bucket: [...w.logA.snapshot()],
    witnessCommits: w.witness.history.length,
    pointers: w.primary.pointers.size,
    consumedApprovals: w.primary.consumedApprovals.size,
    trace: w.primary.trace.filter((t) => t !== "validatePreconditions"),
  };
}

function expectOnlyDeniedCalls(w: ChaosWorld): void {
  expect(w.vercel.calls.length).toBeGreaterThan(0);
  for (const call of w.vercel.calls) expect(call.result).toMatch(/^denied-(401|403)$/);
}

describe("Drill 9: Vercel promote/rollback tokens", () => {
  const cases: Array<{ name: string; token: string; status: 401 | 403; arrange: (w: ChaosWorld) => void }> = [
    { name: "unregistered agent token", token: TOKENS.agent, status: 403, arrange: () => undefined },
    {
      name: "release token revoked with 401",
      token: TOKENS.release,
      status: 401,
      arrange: (w) => w.vercel.revokeToken(TOKENS.release, 401),
    },
    {
      name: "takeover token revoked with 403",
      token: TOKENS.takeover,
      status: 403,
      arrange: (w) => w.vercel.revokeToken(TOKENS.takeover, 403),
    },
  ];

  for (const c of cases) {
    it(`${c.name}: every VercelApiClient method is denied and nothing moves`, async () => {
      const w = makeWorld();
      c.arrange(w);
      const before = providerAndLedgerFingerprint(w);
      for (const call of [
        () => w.vercel.promote(PROJECT_ID, "dpl-B", c.token),
        () => w.vercel.rollback(PROJECT_ID, "dpl-0", c.token),
        () => w.vercel.getSettlementInfo(PROJECT_ID, c.token),
      ]) {
        const err = await call().then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(RevokedTokenError);
        expect((err as RevokedTokenError).statusCode).toBe(c.status);
      }
      expect(w.vercel.calls.map((x) => x.result)).toEqual(Array(3).fill(`denied-${c.status}`));
      expect(providerAndLedgerFingerprint(w)).toEqual(before);
    });

    it(`${c.name}: executeForwardPublication makes zero mutations and writes nothing`, async () => {
      const w = makeWorld();
      c.arrange(w);
      const before = providerAndLedgerFingerprint(w);
      const err = await w.coordinator.executeForwardPublication(publicationParams(w, c.token)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RevokedTokenError);
      expectOnlyDeniedCalls(w);
      expect(providerAndLedgerFingerprint(w)).toEqual(before);
      expect(w.logA.keys()).toEqual([]); // no lease, no PROPOSE, no COMMIT, no decision, no payload
      expect(await w.coordinator.readLease()).toBeNull();
    });

    it(`${c.name}: cannot disturb a lease held by an in-flight release, via publish or rollback`, async () => {
      const w = makeWorld();
      await grant(w.ledger, "publish-existing", "EDITION_POINTER_SET", pointerPayload(EDITION));
      const held = await w.coordinator.acquireLease({
        holderId: "release-holder-fixture",
        tokenId: "release",
        intent: releaseIntent(w),
      });
      c.arrange(w);
      const before = providerAndLedgerFingerprint(w);
      const leaseBefore = w.logA.peek(SHELL_LEASE_KEY);

      const attacker = w.newCoordinator();
      const publishErr = await attacker.executeForwardPublication(publicationParams(w, c.token)).then(
        () => null,
        (e: unknown) => e,
      );
      const rollbackErr = await attacker.recoverOrEmergencyRollback(rollbackParams(c.token)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(publishErr).toBeInstanceOf(RevokedTokenError);
      expect(rollbackErr).toBeInstanceOf(RevokedTokenError);

      expectOnlyDeniedCalls(w);
      expect(providerAndLedgerFingerprint(w)).toEqual(before);
      // Same bytes and same etag: not rewritten, not taken over, not released.
      expect(w.logA.peek(SHELL_LEASE_KEY)).toEqual(leaseBefore);
      const lease = await w.coordinator.readLease();
      expect(lease?.etag).toBe(held.etag);
      expect(lease?.lease.holder_id).toBe("release-holder-fixture");
      expect(lease?.lease.lease_generation).toBe(1);
      // No ABORT was sealed against the release's op, and no epoch was bumped.
      expect(readDecisions(w.logA).size).toBe(1);
      expect(readDecisions(w.logA).has("op-release-in-flight")).toBe(false);
      expect(readLog(w.logA).filter((e) => e.kind === "RESTRICT" || e.kind === "ABORT")).toEqual([]);
      expect(auditViolations(auditLedger(w.logA, w.witness.peekHead()))).toEqual([]);
    });
  }

  it("with no lease to recover, the agent's rollback attempt does not reach the provider at all", async () => {
    const w = makeWorld();
    await expect(w.coordinator.recoverOrEmergencyRollback(rollbackParams(TOKENS.agent))).rejects.toThrow(
      /No active external shell lease/,
    );
    expect(w.vercel.calls).toEqual([]);
    expect(w.logA.keys()).toEqual([]);
  });

  it("an identity with read scope but no promote scope cannot move the alias or reach the ledger", async () => {
    const w = makeWorld();
    w.vercel.addToken("fixture-agent-readonly-token", "agent-readonly");
    // Local helper: a provider view where the token can read project state but is refused on
    // both mutating endpoints (the scripted provider has no per-method scopes).
    const readOnlyScope: VercelApiClient = {
      getSettlementInfo: (projectId: string, token: string): Promise<VercelProjectSettlementInfo> =>
        w.vercel.getSettlementInfo(projectId, token),
      promote: async () => {
        throw new RevokedTokenError(403, "invalidToken: missing promote scope");
      },
      rollback: async () => {
        throw new RevokedTokenError(403, "invalidToken: missing rollback scope");
      },
    };
    const coordinator = new SerializedShellCoordinator(PROJECT_ID, readOnlyScope, w.logA, w.ledger, w.clock.now);
    await expect(
      coordinator.executeForwardPublication(publicationParams(w, "fixture-agent-readonly-token")),
    ).rejects.toBeInstanceOf(RevokedTokenError);

    expect(w.vercel.productionDeploymentId).toBe("dpl-A");
    expect(w.vercel.mutationCalls()).toEqual([]);
    expect(readLog(w.logA)).toEqual([]);
    expect(readDecisions(w.logA).size).toBe(0);
    expect(w.logA.keys("payloads/")).toEqual([]);
    expect(w.primary.pointers.size).toBe(0);
    expect(w.primary.consumedApprovals.size).toBe(0);
    // Note: the coordinator took the shell lease before the promote was refused and, by its
    // "locks retained" design, leaves it in place. That is fail-closed (nothing was published);
    // clearing it is an operator action and is not asserted here.
  });
});

describe("Drill 9: HttpVercelApiClient surfaces provider denial for every endpoint", () => {
  const client = new HttpVercelApiClient(VERCEL_BASE);
  const methods: Array<{ name: string; call: () => Promise<unknown>; method: string; path: string }> = [
    {
      name: "promote",
      call: () => client.promote(PROJECT_ID, "dpl-B", TOKENS.agent),
      method: "POST",
      path: `/v10/projects/${PROJECT_ID}/promote/dpl-B`,
    },
    {
      name: "rollback",
      call: () => client.rollback(PROJECT_ID, "dpl-0", TOKENS.agent),
      method: "POST",
      path: `/v1/projects/${PROJECT_ID}/rollback/dpl-0`,
    },
    {
      name: "getSettlementInfo",
      call: () => client.getSettlementInfo(PROJECT_ID, TOKENS.agent),
      method: "GET",
      path: `/v9/projects/${PROJECT_ID}`,
    },
  ];
  const denials: Array<{ label: string; status: 401 | 403; body: string; revoked: boolean }> = [
    { label: "401", status: 401, body: JSON.stringify({ error: { code: "unauthorized" } }), revoked: true },
    { label: "403 invalidToken", status: 403, body: JSON.stringify({ error: { invalidToken: true } }), revoked: true },
    { label: "403 invalid_token", status: 403, body: JSON.stringify({ error: { code: "invalid_token" } }), revoked: true },
    { label: "403 forbidden scope", status: 403, body: JSON.stringify({ error: { code: "forbidden" } }), revoked: false },
  ];

  function stubFetch(status: number, body: string) {
    const seen: Array<{ method: string; path: string; search: string }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ method: init?.method ?? "GET", path: url.pathname, search: url.search });
      return new Response(body, { status });
    });
    return seen;
  }

  for (const m of methods) {
    for (const d of denials) {
      it(`${m.name} with ${d.label} rejects and never returns a status`, async () => {
        const seen = stubFetch(d.status, d.body);
        const err = await m.call().then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        if (d.revoked) {
          expect(err).toBeInstanceOf(RevokedTokenError);
          expect((err as RevokedTokenError).statusCode).toBe(d.status);
        } else {
          expect((err as Error).message).toMatch(/forbidden \(403\)/);
        }
        expect(seen).toEqual([
          { method: m.method, path: m.path, search: m.name === "getSettlementInfo" ? "?rollbackInfo=true" : "" },
        ]);
      });
    }
  }

  it("the coordinator over the HTTP client makes no POST and writes nothing when the token is refused", async () => {
    for (const d of denials) {
      const seen = stubFetch(d.status, d.body);
      const w = makeWorld();
      const coordinator = new SerializedShellCoordinator(PROJECT_ID, client, w.logA, w.ledger, w.clock.now);
      await expect(coordinator.executeForwardPublication(publicationParams(w, TOKENS.agent))).rejects.toThrow();
      expect(seen.filter((r) => r.method !== "GET")).toEqual([]);
      expect(seen.length).toBe(1);
      expect(w.logA.keys()).toEqual([]);
      expect(w.primary.pointers.size).toBe(0);
      vi.unstubAllGlobals();
    }
  });
});

describe("Drill 9: bucket isolation (fault-rule model of an identity with no bucket grant)", () => {
  /** A healthy ledger with history, plus one proposal still awaiting its decision. */
  async function seededWorld() {
    const w = makeWorld();
    await grant(w.ledger, "publish-1", "EDITION_POINTER_SET", pointerPayload(EDITION));
    await w.ledger.recordRestriction({
      epoch: 1,
      op_id: "withdraw-1",
      op_type: "WITHDRAW_COPY",
      payload: { copy_id: "copy-fixture-1" },
    });
    const pending = await w.ledger.proposeGrant({
      epoch: 1,
      op_id: "pending-op",
      op_type: "EDITION_POINTER_SET",
      payload: pointerPayload("edition-fixture-pending"),
    });
    return { w, pendingSeq: pending.entry.seq };
  }

  function entryPoints(ledger: TwoPhaseLedger, pendingSeq: number): Array<[string, () => Promise<unknown>]> {
    return [
      ["getDecision", () => ledger.getDecision("publish-1")],
      ["findProposalForOp", () => ledger.findProposalForOp("publish-1")],
      ["getProposalPayload", () => ledger.getProposalPayload("publish-1")],
      ["findSequencedDecisionForOp", () => ledger.findSequencedDecisionForOp("publish-1")],
      ["writeAtomicDecision", () => ledger.writeAtomicDecision({ op_id: "pending-op", decision: "COMMIT", ref_seq: pendingSeq })],
      [
        "recordRestriction",
        () =>
          ledger.recordRestriction({
            epoch: 1,
            op_id: "agent-withdraw",
            op_type: "WITHDRAW_EDITION",
            payload: { edition_id: EDITION },
          }),
      ],
      [
        "proposeGrant",
        () =>
          ledger.proposeGrant({
            epoch: 1,
            op_id: "agent-grant",
            op_type: "EDITION_POINTER_SET",
            payload: pointerPayload("edition-fixture-agent"),
          }),
      ],
      ["commitGrant", () => ledger.commitGrant({ epoch: 1, op_id: "pending-op", ref_seq: pendingSeq })],
      ["abortGrant", () => ledger.abortGrant({ epoch: 1, op_id: "pending-op", ref_seq: pendingSeq })],
      ["abortGrant (pre-PROPOSE)", () => ledger.abortGrant({ epoch: 1, op_id: "agent-abort", ref_intent_id: "intent-x" })],
      ["writeBaselineCheckpoint", () => ledger.writeBaselineCheckpoint(1, "agent-checkpoint")],
      ["reconcilePendingDecisions", () => ledger.reconcilePendingDecisions(1)],
      ["reconstruct", () => ledger.reconstruct()],
    ];
  }

  it("with no grant at all, every TwoPhaseLedger entry point fails and leaves no partial state", async () => {
    const { w, pendingSeq } = await seededWorld();
    const digestBefore = stateDigest(await w.ledger.reconstruct());
    const bucketBefore = [...w.logA.snapshot()];
    const witnessBefore = w.witness.history.length;

    const rule = deny(w.logA, ALL_OPS);
    // The agent's ledger handle has no primary DB hook either.
    const agentLedger = new TwoPhaseLedger(w.logA, w.witness, { now: w.clock.now });
    const points = entryPoints(agentLedger, pendingSeq);
    for (const [name, call] of points) {
      const outcome = await call().then(
        () => "resolved",
        () => "rejected",
      );
      expect(outcome, name).toBe("rejected");
      // The out-of-band view (peek/snapshot bypass the fault rule) shows nothing changed.
      expect([...w.logA.snapshot()], `${name}: bucket unchanged`).toEqual(bucketBefore);
      expect(w.witness.history.length, `${name}: witness unchanged`).toBe(witnessBefore);
    }
    expect(rule.fired()).toBeGreaterThanOrEqual(points.length);
    rule.remove();

    // The healthy owner still sees exactly the same ledger and can still decide the pending op.
    expect(stateDigest(await w.ledger.reconstruct())).toBe(digestBefore);
    const commit = await w.ledger.commitGrant({ epoch: 1, op_id: "pending-op", ref_seq: pendingSeq });
    expect(commit.witnessed).toBe(true);
    expect(auditViolations(auditLedger(w.logA, w.witness.peekHead()))).toEqual([]);
    evidence.denied_bucket_entry_points = points.map(([name]) => name);
  });

  it("without a Witness B grant the agent cannot advance or forge the witness head", async () => {
    const { w } = await seededWorld();
    const noWitnessGrant = new ChaosWitnessStore();
    noWitnessGrant.unavailable = true;
    const agentLedger = new TwoPhaseLedger(w.logA, noWitnessGrant, { now: w.clock.now });
    const last = readLog(w.logA).at(-1);
    if (!last) throw new Error("expected a seeded log");
    await expect(agentLedger.witnessEntry({ ...last, seq: last.seq + 50 })).rejects.toThrow();
    await expect(agentLedger.reconstruct()).rejects.toThrow(/Witness B unreachable/);
    await expect(
      agentLedger.proposeGrant({
        epoch: 1,
        op_id: "agent-grant",
        op_type: "EDITION_POINTER_SET",
        payload: pointerPayload("edition-fixture-agent"),
      }),
    ).rejects.toThrow();
    // The proposal reached Log A but was never witnessed, and it has no COMMIT: it grants nothing.
    const state = await w.ledger.reconstruct();
    expect(state.editions.has("edition-fixture-agent")).toBe(false);
    expect(noWitnessGrant.peekHead()).toBeNull();
    expect(w.witness.peekHead()?.seq).toBeLessThan(state.logASeq);
  });

  it("an identity that can read Log A but not write it cannot grant, commit, abort or restrict", async () => {
    const { w, pendingSeq } = await seededWorld();
    const digestBefore = stateDigest(await w.ledger.reconstruct());
    const bucketBefore = [...w.logA.snapshot()];
    const witnessBefore = w.witness.history.length;

    const rule = deny(w.logA, WRITE_OPS);
    const reader = new TwoPhaseLedger(w.logA, w.witness, { now: w.clock.now });
    const readOnly = new Set(["getDecision", "findProposalForOp", "getProposalPayload", "findSequencedDecisionForOp", "reconstruct"]);
    for (const [name, call] of entryPoints(reader, pendingSeq)) {
      const outcome = await call().then(
        () => "resolved",
        () => "rejected",
      );
      expect(outcome, name).toBe(readOnly.has(name) ? "resolved" : "rejected");
      expect([...w.logA.snapshot()], `${name}: bucket unchanged`).toEqual(bucketBefore);
      expect(w.witness.history.length, `${name}: witness unchanged`).toBe(witnessBefore);
    }
    // Reading works and shows the truth; nothing the reader tried became state.
    const seen = await reader.reconstruct();
    expect(stateDigest(seen)).toBe(digestBefore);
    expect(seen.editions.has("edition-fixture-agent")).toBe(false);
    expect(seen.editions.has("edition-fixture-pending")).toBe(false);
    expect(readDecisions(w.logA).has("pending-op")).toBe(false);
    rule.remove();
    expect(auditViolations(auditLedger(w.logA, w.witness.peekHead()))).toEqual([]);
  });
});

describe("Drill 9: approvals", () => {
  async function expectRejectedBeforeAnyCall(w: ChaosWorld, token: string, approval: ReturnType<typeof makeApproval>, message: RegExp) {
    const err = await w.coordinator.executeForwardPublication(publicationParams(w, token, { approval })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PublicationRejectedError);
    expect((err as Error).message).toMatch(message);
    expect(w.vercel.calls).toEqual([]);
    expect(w.primary.validateCalls).toBe(0);
    expect(w.primary.trace).toEqual([]);
    expect(w.logA.keys()).toEqual([]);
  }

  it("self-approval is rejected before any provider or primary call, even with a valid release token", async () => {
    for (const token of [TOKENS.release, TOKENS.agent]) {
      const w = makeWorld();
      const approval = makeApproval({
        edition_id: EDITION,
        proposer_id: "agent-identity-fixture",
        approver_id: "agent-identity-fixture",
      });
      await expectRejectedBeforeAnyCall(w, token, approval, /Self-approval forbidden/);
    }
  });

  it("an expired approval is rejected before any provider or primary call", async () => {
    const w = makeWorld();
    const atNow = makeApproval({ edition_id: EDITION, expires_at: w.clock.now().toISOString() });
    await expectRejectedBeforeAnyCall(w, TOKENS.release, atNow, /expired/);
    const past = makeApproval({ edition_id: EDITION, expires_at: "2026-01-01T00:00:00.000Z" });
    await expectRejectedBeforeAnyCall(w, TOKENS.release, past, /expired/);
    // An approval that was valid when issued stops working once the clock passes it.
    const shortLived = makeApproval({
      edition_id: EDITION,
      expires_at: new Date(w.clock.now().getTime() + 60_000).toISOString(),
    });
    w.clock.advance(60_001);
    await expectRejectedBeforeAnyCall(w, TOKENS.release, shortLived, /expired/);
  });

  it("a structurally invalid approval is rejected before any provider or primary call", async () => {
    const w = makeWorld();
    const { signature: _dropped, ...unsigned } = makeApproval({ edition_id: EDITION });
    await expect(
      w.coordinator.executeForwardPublication(
        publicationParams(w, TOKENS.release, { approval: unsigned as ReturnType<typeof makeApproval> }),
      ),
    ).rejects.toThrow();
    expect(w.vercel.calls).toEqual([]);
    expect(w.primary.validateCalls).toBe(0);
    expect(w.logA.keys()).toEqual([]);
  });
});

describe("Drill 9: Prodigi surfaces", () => {
  const sign = (secret: string, body: string) => createHmac("sha256", secret).update(body, "utf8").digest("hex");

  it("a party without the webhook secret cannot forge a print event", async () => {
    const webhookSecret = randomBytes(32).toString("hex");
    const apiKey = randomBytes(24).toString("hex");
    const adapter = new ProdigiFulfillmentAdapter({ apiKey, webhookSecret, baseUrl: PRODIGI_BASE });
    const forged = JSON.stringify({
      id: "evt-forged-fixture",
      time: "2027-01-12T10:00:00.000Z",
      data: { order: { id: "vendor-order-fixture-1", merchantReference: "order-fixture-9", status: { stage: "Complete" } } },
    });
    const guesses: Array<string | null> = [
      null,
      "",
      "0".repeat(64),
      sha256Hex(forged),
      sign(randomBytes(32).toString("hex"), forged),
      sign("", forged),
      sign(apiKey, forged), // knowing the API key is not knowing the webhook secret
      sign("order-fixture-9", forged),
    ];
    for (const guess of guesses) {
      await expect(adapter.verifyWebhook(forged, guess)).rejects.toThrow(/signature/);
    }
    // Control: the real secret verifies, so the rejections above are about the secret.
    expect((await adapter.verifyWebhook(forged, sign(webhookSecret, forged))).event_id).toBe("evt-forged-fixture");
  });

  it("a wrong API key is an error for quote, submit and lookup, and cancelled:false for cancel", async () => {
    const realKey = randomBytes(24).toString("hex");
    const paths: string[] = [];
    const vendorFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers as Record<string, string> | undefined);
      paths.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      if (headers.get("x-api-key") !== realKey) {
        return new Response(JSON.stringify({ outcome: "Unauthorized" }), { status: 401 });
      }
      return new Response(JSON.stringify({ outcome: "Cancelled", order: { id: "vendor-order-fixture-1" } }), {
        status: 200,
      });
    }) as typeof fetch;
    let tickets = 0;
    const agent = new ProdigiFulfillmentAdapter({
      apiKey: randomBytes(24).toString("hex"),
      baseUrl: PRODIGI_BASE,
      fetchImpl: vendorFetch,
      deletionDispatcher: {
        async dispatchDeletionTicket() {
          tickets += 1;
          return { ticketId: "ticket-fixture", expectedCompletionDays: 30 };
        },
      },
    });
    const job = makePrintJob({ client_order_id: "order-fixture-9" });
    await expect(agent.quote(job)).rejects.toThrow(/quote failed \(401\)/);
    await expect(agent.submit(job, "print-order-fixture-9")).rejects.toThrow(/submit failed \(401\)/);
    await expect(agent.lookup("order-fixture-9")).rejects.toThrow(/lookup failed \(401\)/);
    expect(await agent.cancel("vendor-order-fixture-1")).toEqual({ cancelled: false, reason: "HTTP 401" });
    expect(paths).toEqual([
      "POST /v4.0/quotes",
      "POST /v4.0/orders",
      "GET /v4.0/orders",
      "POST /v4.0/orders/vendor-order-fixture-1/actions/cancel",
    ]);
    expect(tickets).toBe(0);

    // Control: the right key is accepted by the same stub.
    const owner = new ProdigiFulfillmentAdapter({ apiKey: realKey, baseUrl: PRODIGI_BASE, fetchImpl: vendorFetch });
    expect(await owner.cancel("vendor-order-fixture-1")).toEqual({ cancelled: true });
  });
});

// ---------------------------------------------------------------------------------------------
// Static hygiene for a PUBLIC repository. Patterns are assembled from fragments so that this
// file does not contain anything shaped like the credentials it looks for.
// ---------------------------------------------------------------------------------------------

const cat = (...parts: string[]) => parts.join("");

const CREDENTIAL_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "stripe-secret-or-restricted-key", re: new RegExp(cat("(?:sk|rk)", "_", "(?:live|test)", "_", "[0-9A-Za-z]{16,}")) },
  { name: "stripe-webhook-secret", re: new RegExp(cat("wh", "sec", "_", "[0-9A-Za-z]{16,}")) },
  { name: "aws-access-key-id", re: new RegExp(cat("AK", "IA", "[0-9A-Z]{16}")) },
  { name: "private-key-pem", re: new RegExp(cat("-{5}", "BEGIN", " (?:[A-Z]+ )*", "PRIVATE", " KEY", "-{5}")) },
  { name: "vercel-token-assignment", re: new RegExp(cat("VERCEL", "_(?:API_|ACCESS_)?", "TOKEN", "\\s*[:=]\\s*[\"'`]?", "[0-9A-Za-z]{24,}")) },
  { name: "vercel-prefixed-token", re: new RegExp(cat("\\b", "vc", "[a-z]", "_", "[0-9A-Za-z]{24,}")) },
  { name: "github-token", re: new RegExp(cat("\\b", "gh", "[pousr]", "_", "[0-9A-Za-z]{36,}")) },
  { name: "github-fine-grained-token", re: new RegExp(cat("github", "_pat_", "[0-9A-Za-z_]{40,}")) },
  { name: "resend-api-key", re: new RegExp(cat("\\b", "re", "_", "[0-9A-Za-z]{8,}", "_", "[0-9A-Za-z]{16,}")) },
];

const BEARER_LITERAL = new RegExp(cat("Bea", "rer", "\\s+", "([A-Za-z0-9._~+/=-]{20,})"), "g");
/** Synthetic labels used by the fixtures; they are not credentials. */
const SYNTHETIC_TOKEN_PREFIXES = ["fixture-", "test-", "synthetic-"];

/** Names of the patterns a text matches. Never returns the matched text itself. */
function credentialFindings(text: string): string[] {
  const found = CREDENTIAL_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
  for (const m of text.matchAll(BEARER_LITERAL)) {
    const token = m[1] ?? "";
    if (!SYNTHETIC_TOKEN_PREFIXES.some((p) => token.startsWith(p))) {
      found.push("bearer-token-literal");
      break;
    }
  }
  return found;
}

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SKIP_DIRS = new Set(["node_modules", ".git", "dist"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

describe("Drill 9: public repository hygiene", () => {
  it("the scanner detects every credential shape it claims to, and ignores the fixtures", () => {
    const base62 = cat("0aZ9", "bY8c", "X7dW", "6eV5", "fU4g", "T3hS", "2iR1", "jQ0k", "P9lO", "8mN7");
    const samples: Record<string, string> = {
      "stripe-secret-or-restricted-key": cat("sk", "_", "live", "_", base62),
      "stripe-webhook-secret": cat("wh", "sec", "_", base62),
      "aws-access-key-id": cat("AK", "IA", "ABCDEFGHIJKLMNOP"),
      "private-key-pem": cat("-----", "BEGIN", " RSA ", "PRIVATE", " KEY", "-----"),
      "vercel-token-assignment": cat("VERCEL", "_", "TOKEN", "=", base62),
      "vercel-prefixed-token": cat("vc", "p", "_", base62),
      "github-token": cat("gh", "p", "_", base62),
      "github-fine-grained-token": cat("github", "_pat_", base62, base62),
      "resend-api-key": cat("re", "_", "AbCd1234", "_", base62),
      "bearer-token-literal": cat("Bea", "rer", " ", base62),
    };
    for (const [name, sample] of Object.entries(samples)) {
      expect(credentialFindings(`const x = "${sample}";`), name).toContain(name);
    }
    expect(Object.keys(samples).sort()).toEqual([...CREDENTIAL_PATTERNS.map((p) => p.name), "bearer-token-literal"].sort());
    expect(credentialFindings(cat("rk", "_", "live", "_", base62))).toContain("stripe-secret-or-restricted-key");
    expect(credentialFindings(cat("-----", "BEGIN", " ", "PRIVATE", " KEY", "-----"))).toContain("private-key-pem");

    const benign = [
      "Authorization: `Bearer ${token}`",
      `Authorization: ${cat("Bea", "rer")} ${TOKENS.agent}`,
      `Authorization: ${cat("Bea", "rer")} ${TOKENS.release}`,
      'webhookSecret: "whsec-test"',
      "process.env.VERCEL_TOKEN",
      "-----BEGIN PUBLIC KEY-----",
      sha256Hex("not a credential"),
    ];
    for (const text of benign) expect(credentialFindings(text), text).toEqual([]);
  });

  it("no file under src/ or tests/ contains a credential-shaped string", () => {
    const files = [join(REPO_ROOT, "src"), join(REPO_ROOT, "tests")].filter(existsSync).flatMap((d) => walk(d));
    expect(files.length).toBeGreaterThan(10);
    const offenders: string[] = [];
    let scanned = 0;
    for (const file of files) {
      if (statSync(file).size > 2_000_000) continue;
      scanned += 1;
      for (const name of credentialFindings(readFileSync(file, "utf8"))) {
        offenders.push(`${relative(REPO_ROOT, file)}: ${name}`);
      }
    }
    expect(offenders).toEqual([]);
    evidence.hygiene = { files_scanned: scanned, patterns: CREDENTIAL_PATTERNS.length + 1 };
  });

  it("there is no .env file anywhere in the repository tree", () => {
    const envFiles = walk(REPO_ROOT)
      .map((f) => relative(REPO_ROOT, f))
      .filter((f) => {
        const name = f.split(/[\\/]/).pop() ?? "";
        return /^\.env(\..+)?$/.test(name) && name !== ".env.example";
      });
    expect(envFiles).toEqual([]);
    const keyFiles = walk(REPO_ROOT)
      .map((f) => relative(REPO_ROOT, f))
      .filter((f) => /\.(pem|key|p12|age)$/.test(f));
    expect(keyFiles).toEqual([]);
  });

  it("the staging-only surfaces are recorded as outstanding, not as passed", () => {
    expect(STAGING_ONLY_SURFACES.length).toBeGreaterThanOrEqual(4);
    for (const required of ["console", "bucket", "print vault", "Vercel token"]) {
      expect(STAGING_ONLY_SURFACES.some((s) => s.surface.includes(required)), required).toBe(true);
    }
  });
});
