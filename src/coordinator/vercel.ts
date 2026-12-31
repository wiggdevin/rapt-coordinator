import {
  ApprovalEnvelope,
  ApprovalEnvelopeSchema,
  ExternalShellLease,
  ShellMutationIntent,
  VercelAliasRequest,
  VercelAliasRequestSchema,
} from "../contract/jan-v1-contract.js";
import { ShellJournal, SHELL_LEASE_KEY, type Held } from "./dispatch.js";
import { writeLease, releaseLease } from "../ledger/lease.js";
import { canonicalJson, ConditionalObjectStore, PreconditionFailedError, TwoPhaseLedger } from "../ledger/wal.js";

export { SHELL_LEASE_KEY };
export const VERCEL_STALE_JOB_MS = 3 * 60 * 1000;

export class SettlementFreezeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettlementFreezeError";
  }
}

export class IncompatibleShellError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompatibleShellError";
  }
}

export class RevokedTokenError extends Error {
  constructor(readonly statusCode: 401 | 403, message: string) {
    super(message);
    this.name = "RevokedTokenError";
  }
}

export class PublicationRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicationRejectedError";
  }
}

export interface VercelProjectSettlementInfo {
  productionDeploymentId: string | null;
  lastAliasRequest: VercelAliasRequest | null;
}

export interface VercelApiClient {
  /** POST /v10/projects/{projectId}/promote/{deploymentId} — accepts 201 or 202; may return 409. */
  promote(projectId: string, deploymentId: string, token: string): Promise<{ status: number }>;
  /** POST /v1/projects/{projectId}/rollback/{deploymentId} — may return 409 while alias drains. */
  rollback(projectId: string, deploymentId: string, token: string): Promise<{ status: number }>;
  /** GET /v9/projects/{projectId}?rollbackInfo=true — REQUIRED query param for lastAliasRequest. */
  getSettlementInfo(projectId: string, token: string): Promise<VercelProjectSettlementInfo>;
}

export class HttpVercelApiClient implements VercelApiClient {
  constructor(private readonly baseUrl = "https://api.vercel.com") {}

  private authHeaders(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
  }

  private checkAuthError(status: number, body: string): void {
    if (status === 401) {
      throw new RevokedTokenError(401, `Vercel rejected token (401): ${body.slice(0, 200)}`);
    }
    if (status === 403) {
      const lower = body.toLowerCase();
      if (lower.includes("invalidtoken") || lower.includes("invalid_token")) {
        throw new RevokedTokenError(403, `Vercel invalidToken (403): ${body.slice(0, 200)}`);
      }
      throw new Error(`Vercel forbidden (403): ${body.slice(0, 200)}`);
    }
  }

  async promote(projectId: string, deploymentId: string, token: string): Promise<{ status: number }> {
    const res = await fetch(
      `${this.baseUrl}/v10/projects/${encodeURIComponent(projectId)}/promote/${encodeURIComponent(deploymentId)}`,
      { method: "POST", headers: this.authHeaders(token) },
    );
    const body = await res.text();
    this.checkAuthError(res.status, body);
    return { status: res.status };
  }

  async rollback(projectId: string, deploymentId: string, token: string): Promise<{ status: number }> {
    const res = await fetch(
      `${this.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/rollback/${encodeURIComponent(deploymentId)}`,
      { method: "POST", headers: this.authHeaders(token) },
    );
    const body = await res.text();
    this.checkAuthError(res.status, body);
    return { status: res.status };
  }

  async getSettlementInfo(projectId: string, token: string): Promise<VercelProjectSettlementInfo> {
    const res = await fetch(
      `${this.baseUrl}/v9/projects/${encodeURIComponent(projectId)}?rollbackInfo=true`,
      { method: "GET", headers: this.authHeaders(token) },
    );
    const body = await res.text();
    this.checkAuthError(res.status, body);
    if (!res.ok) {
      throw new Error(`Vercel getSettlementInfo failed (${res.status}): ${body.slice(0, 200)}`);
    }
    const json = JSON.parse(body) as {
      targets?: { production?: { id?: string } };
      lastAliasRequest?: unknown;
    };
    const lastAliasRequest = json.lastAliasRequest ? VercelAliasRequestSchema.parse(json.lastAliasRequest) : null;
    return {
      productionDeploymentId: json.targets?.production?.id ?? null,
      lastAliasRequest,
    };
  }
}

/** Strict at publication only. Older active editions can carry nonstandard minimums. */
function validShellVersion(version: string): boolean {
  const match = /^([0-9]+[.][0-9]+[.][0-9]+)(?:-([0-9A-Za-z.-]+))?(?:[+]([0-9A-Za-z.-]+))?$/.exec(version);
  if (!match) return false;
  const [, core, pre, build] = match;
  const validNumber = (id: string) => !/^0[0-9]+$/.test(id);
  return core!.split(".").every(validNumber) &&
    (pre === undefined || pre.split(".").every(id => id.length > 0 && validNumber(id))) &&
    (build === undefined || build.split(".").every(Boolean));
}

function precedenceParts(version: string) {
  const [value = ""] = version.split("+", 1);
  const dash = value.indexOf("-");
  const core = dash < 0 ? value : value.slice(0, dash);
  const parts = core.split(".").map(part => /^[0-9]+/.exec(part.trimStart())?.[0] ?? "0");
  return { core: parts, pre: dash < 0 ? undefined : value.slice(dash + 1) };
}

// Compare exact decimal values even for legacy zero-padded numbers.
function compareDigits(a: string, b: string): number {
  a = a.replace(/^0+(?=\d)/, "");
  b = b.replace(/^0+(?=\d)/, "");
  if (a.length !== b.length) return a.length - b.length;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** SemVer 2.0 precedence, treating omitted core components as zero. */
export function compareSemver(a: string, b: string): number {
  const { core: pa, pre: aPre } = precedenceParts(a);
  const { core: pb, pre: bPre } = precedenceParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = compareDigits(pa[i] ?? "0", pb[i] ?? "0");
    if (diff !== 0) return diff;
  }
  if (aPre === undefined) return bPre === undefined ? 0 : 1;
  if (bPre === undefined) return -1;
  const ap = aPre.split(".");
  const bp = bPre.split(".");
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const ai = ap[i];
    const bi = bp[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = compareDigits(ai, bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export interface SettlementResult {
  settled: boolean;
  outcome: "succeeded" | "failed" | "skipped";
  productionDeploymentId: string | null;
}

export interface PrimaryPublicationAdapter {
  /** Verifies current rights_rev, zero tombstone, receipt freshness, unused approval, and live config digest. */
  validatePreconditions(approval: ApprovalEnvelope): Promise<{ ok: boolean; reason?: string }>;
  /** Idempotently activates the committed edition pointer and consumes approval_id in primary DB. */
  activatePointerAndConsumeApproval(params: {
    editionId: string;
    bundleSha256: string;
    minShellVersion: string;
    publicationRev: number;
    releaseEpoch: number;
    approvalId: string;
  }): Promise<void>;
  /** Checks whether primary DB already reflects pointer activation + consumed approval for opId/approvalId. */
  isPointerActivatedAndApprovalConsumed(approvalId: string): Promise<boolean>;
  /** Reverts edition pointers BEFORE rolling back the shell (rollback = pointers first, then shell). */
  revertEditionPointersBeforeShellRollback(newEpoch: number): Promise<void>;
}

type Recovery = {
  newHolderId: string;
  newTokenId: string;
  newToken: string;
  rollbackTargetDeploymentId: string;
  rollbackTargetShellVersion: string;
  primaryDbRecovered: boolean;
  primaryPointerActivatedAndApprovalConsumed?: boolean;
  primary?: PrimaryPublicationAdapter;
  activeEditionMinShellVersions: string[];
  pollIntervalMs?: number;
  retryBackoffMs?: number;
};

function requireBaseline(intent: ShellMutationIntent, info: VercelProjectSettlementInfo) {
  if (info.productionDeploymentId !== intent.prev_deployment_id ||
      canonicalJson(info.lastAliasRequest) !== canonicalJson(intent.prev_last_alias_request)) {
    throw new SettlementFreezeError("Provider baseline changed. Lease retained.");
  }
}

function requireCompatible(version: string, minima: string[]) {
  for (const minimum of minima) {
    if (compareSemver(version, minimum) < 0) {
      throw new IncompatibleShellError(`Target shell ${version} is older than required min_shell_version ${minimum}`);
    }
  }
}

function recoveryOwner(params: Recovery) {
  return { holderId: params.newHolderId, tokenId: safeId(params.newTokenId, params.newToken) };
}

function safeId(id: string, token: string) {
  return id === token ? "unlabelled" : id;
}

/**
 * Serialized Vercel Shell Promotion & Emergency Takeover Coordinator (Target Architecture v2.7).
 */
export class SerializedShellCoordinator {
  private readonly journal: ShellJournal;

  constructor(
    private readonly projectId: string,
    private readonly vercel: VercelApiClient,
    private readonly leaseStore: ConditionalObjectStore,
    private readonly ledger: TwoPhaseLedger,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.journal = new ShellJournal(leaseStore, projectId, now);
  }

  async acquireLease(params: {
    holderId: string;
    tokenId: string;
    intent: ShellMutationIntent;
    ttlMs?: number;
  }): Promise<{ lease: ExternalShellLease; etag: string }> {
    // A caller-managed lease provides no proof about whether a POST was sent.
    return this.journal.acquire(this.journal.vacancy(await this.journal.snapshot()), params, params.intent);
  }

  async readLease(): Promise<Held | null> {
    return this.journal.read();
  }

  async waitForPositiveSettlement(params: {
    intent: ShellMutationIntent;
    token: string;
    maxPolls?: number;
    pollIntervalMs?: number;
  }): Promise<SettlementResult> {
    const maxPolls = params.maxPolls ?? 10;
    const pollIntervalMs = params.pollIntervalMs ?? 250;
    const expectedType = params.intent.action === "PROMOTE" ? "promote" : "rollback";
    const prevReqAt = params.intent.prev_last_alias_request?.requestedAt ?? 0;
    const startedMs = Date.parse(params.intent.started_at);

    for (let attempt = 0; attempt < maxPolls; attempt++) {
      const info = await this.vercel.getSettlementInfo(this.projectId, params.token);
      const req = info.lastAliasRequest;

      const correlated =
        req !== null &&
        req.requestedAt > prevReqAt &&
        req.type === expectedType &&
        req.fromDeploymentId === params.intent.prev_deployment_id &&
        req.toDeploymentId === params.intent.target_deployment_id;

      if (correlated && req) {
        if (req.jobStatus === "succeeded" && info.productionDeploymentId === params.intent.target_deployment_id) {
          return {
            settled: true,
            outcome: "succeeded",
            productionDeploymentId: info.productionDeploymentId,
          };
        }
        if (req.jobStatus === "failed" || req.jobStatus === "skipped") {
          return {
            settled: true,
            outcome: req.jobStatus,
            productionDeploymentId: info.productionDeploymentId,
          };
        }
      }

      if (this.now().getTime() - startedMs >= VERCEL_STALE_JOB_MS) {
        throw new SettlementFreezeError(
          `Vercel alias job for intent ${params.intent.intent_id} reached 3-min stale threshold without positive terminal settlement. Locks retained.`,
        );
      }

      if (pollIntervalMs > 0 && attempt + 1 < maxPolls) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    }

    throw new SettlementFreezeError(
      `Vercel alias job for intent ${params.intent.intent_id} did not settle within ${maxPolls} polls. Locks retained.`,
    );
  }

  private async executeProviderMutationWith409Backoff(params: {
    action: "PROMOTE" | "ROLLBACK";
    targetDeploymentId: string;
    token: string;
    beforeSend?: () => Promise<void>;
    refused?: (status: 409 | 401 | 403) => Promise<void>;
    maxRetries?: number;
    retryBackoffMs?: number;
  }): Promise<void> {
    const maxRetries = params.maxRetries ?? 5;
    const retryBackoffMs = params.retryBackoffMs ?? 250;
    for (let i = 0; i < maxRetries; i++) {
      await params.beforeSend?.();
      let res: { status: number };
      try {
        res = params.action === "PROMOTE"
          ? await this.vercel.promote(this.projectId, params.targetDeploymentId, params.token)
          : await this.vercel.rollback(this.projectId, params.targetDeploymentId, params.token);
      } catch (error) {
        if (error instanceof RevokedTokenError) await params.refused?.(error.statusCode);
        throw error;
      }
      if (res.status === 401) {
        await params.refused?.(401);
        throw new RevokedTokenError(401, "Vercel rejected token (401)");
      }
      if (params.action === "PROMOTE" && (res.status === 201 || res.status === 202)) return;
      if (params.action === "ROLLBACK" && res.status >= 200 && res.status < 300) return;
      if (res.status === 409) {
        await params.refused?.(409);
        if (retryBackoffMs > 0 && i + 1 < maxRetries) {
          await new Promise((r) => setTimeout(r, retryBackoffMs));
        }
        continue;
      }
      throw new Error(`Vercel ${params.action} rejected (${res.status})`);
    }
    throw new SettlementFreezeError(
      `Vercel ${params.action} to ${params.targetDeploymentId} repeatedly returned 409. Locks retained.`,
    );
  }

  /**
   * Coordinated Forward Publication (Target Architecture v2.7 §§2.1–2.3):
   * Forward = Shell first (POST /v10/.../promote -> positive settlement) -> Pointer WAL commit -> Primary activation.
   */
  async executeForwardPublication(params: {
    holderId: string;
    tokenId: string;
    token: string;
    opId: string;
    intentId: string;
    approval: ApprovalEnvelope;
    minShellVersion: string;
    publicationRev: number;
    primary: PrimaryPublicationAdapter;
    pollIntervalMs?: number;
    retryBackoffMs?: number;
  }): Promise<{ status: "LIVE_VERIFIED"; ledgerSeq: number; productionDeploymentId: string }> {
    if (!validShellVersion(params.minShellVersion)) {
      throw new PublicationRejectedError("Invalid minShellVersion " + JSON.stringify(params.minShellVersion));
    }
    const approval = ApprovalEnvelopeSchema.parse(params.approval);
    if (approval.approver_id === approval.proposer_id) {
      throw new PublicationRejectedError("Self-approval forbidden (approver_id === proposer_id)");
    }
    if (Date.parse(approval.expires_at) <= this.now().getTime()) {
      throw new PublicationRejectedError("Owner approval expired");
    }

    const preCheck = await params.primary.validatePreconditions(approval);
    if (!preCheck.ok) {
      throw new PublicationRejectedError(`Preconditions failed: ${preCheck.reason ?? "unknown"}`);
    }

    const baseline = await this.vercel.getSettlementInfo(this.projectId, params.token);
    if (!baseline.productionDeploymentId) {
      throw new PublicationRejectedError("Cannot establish current production deployment baseline");
    }

    const intent: ShellMutationIntent = {
      intent_id: params.intentId,
      op_id: params.opId,
      publication_rev: params.publicationRev,
      expected_epoch: approval.release_epoch,
      action: "PROMOTE",
      prev_deployment_id: baseline.productionDeploymentId,
      target_deployment_id: approval.deployment_id,
      prev_last_alias_request: baseline.lastAliasRequest,
      started_at: this.now().toISOString(),
    };

    const { lease, etag } = await this.acquireLease({
      holderId: params.holderId,
      tokenId: params.tokenId,
      intent,
    });

    // Step 1: Forward shell promotion -> positive terminal settlement
    await this.executeProviderMutationWith409Backoff({
      action: "PROMOTE",
      targetDeploymentId: approval.deployment_id,
      token: params.token,
      retryBackoffMs: params.retryBackoffMs,
    });
    const settled = await this.waitForPositiveSettlement({
      intent,
      token: params.token,
      pollIntervalMs: params.pollIntervalMs,
    });
    if (settled.outcome !== "succeeded" || settled.productionDeploymentId !== approval.deployment_id) {
      if (settled.productionDeploymentId !== intent.prev_deployment_id) {
        throw new SettlementFreezeError("Rejected promotion left an unexpected live deployment. Lease retained.");
      }
      await releaseLease(this.leaseStore, SHELL_LEASE_KEY, lease.lease_generation, etag);
      throw new PublicationRejectedError(`Vercel promote terminated with outcome=${settled.outcome}`);
    }

    // Step 2: Re-verify preconditions after shell settled (catches concurrent withdrawal during promotion!)
    const postShellCheck = await params.primary.validatePreconditions(approval);
    if (!postShellCheck.ok) {
      // No PROPOSE yet -> seal pre-PROPOSE ABORT(op_id, ref_intent_id) & rollback shell to prev_deployment_id!
      await this.ledger.abortGrant({
        epoch: approval.release_epoch,
        op_id: params.opId,
        ref_intent_id: params.intentId,
      });
      const preRb = await this.vercel.getSettlementInfo(this.projectId, params.token);
      const rbIntent: ShellMutationIntent = {
        intent_id: `rb-${params.intentId}`,
        op_id: `rb-${params.opId}`,
        publication_rev: params.publicationRev,
        expected_epoch: approval.release_epoch,
        action: "ROLLBACK",
        prev_deployment_id: approval.deployment_id,
        target_deployment_id: intent.prev_deployment_id,
        prev_last_alias_request: preRb.lastAliasRequest,
        started_at: this.now().toISOString(),
      };
      await this.executeProviderMutationWith409Backoff({
        action: "ROLLBACK",
        targetDeploymentId: intent.prev_deployment_id,
        token: params.token,
        retryBackoffMs: params.retryBackoffMs,
      });
      const rbSettled = await this.waitForPositiveSettlement({
        intent: rbIntent,
        token: params.token,
        pollIntervalMs: params.pollIntervalMs,
      });
      if (rbSettled.outcome !== "succeeded" || rbSettled.productionDeploymentId !== intent.prev_deployment_id) {
        throw new SettlementFreezeError(`Reversion rollback failed (${rbSettled.outcome}). Lease retained.`);
      }
      await releaseLease(this.leaseStore, SHELL_LEASE_KEY, lease.lease_generation, etag);
      throw new PublicationRejectedError(`Concurrent invalidation after shell settle: ${postShellCheck.reason}`);
    }

    // Step 3: Two-phase WAL PROPOSE -> re-check withdrawal before COMMIT -> atomic COMMIT -> Witness B
    const prop = await this.ledger.proposeGrant({
      epoch: approval.release_epoch,
      op_id: params.opId,
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: approval.edition_id,
        bundle_sha256: approval.bundle_sha256,
        min_shell_version: params.minShellVersion,
        publication_rev: params.publicationRev,
        release_epoch: approval.release_epoch,
        approval_id: approval.approval_id,
      },
    });
    const preCommitState = await this.ledger.reconstruct();
    const preCommitCheck = await params.primary.validatePreconditions(approval);
    if (!preCommitCheck.ok || preCommitState.withdrawnEditions.has(approval.edition_id)) {
      await this.ledger.abortGrant({
        epoch: approval.release_epoch,
        op_id: params.opId,
        ref_seq: prop.entry.seq,
      });
      const preRb = await this.vercel.getSettlementInfo(this.projectId, params.token);
      const rbIntent: ShellMutationIntent = {
        intent_id: `rb-postprop-${params.intentId}`,
        op_id: `rb-postprop-${params.opId}`,
        publication_rev: params.publicationRev,
        expected_epoch: approval.release_epoch,
        action: "ROLLBACK",
        prev_deployment_id: approval.deployment_id,
        target_deployment_id: intent.prev_deployment_id,
        prev_last_alias_request: preRb.lastAliasRequest,
        started_at: this.now().toISOString(),
      };
      await this.executeProviderMutationWith409Backoff({
        action: "ROLLBACK",
        targetDeploymentId: intent.prev_deployment_id,
        token: params.token,
        retryBackoffMs: params.retryBackoffMs,
      });
      const rbSettled = await this.waitForPositiveSettlement({
        intent: rbIntent,
        token: params.token,
        pollIntervalMs: params.pollIntervalMs,
      });
      if (rbSettled.outcome !== "succeeded" || rbSettled.productionDeploymentId !== intent.prev_deployment_id) {
        throw new SettlementFreezeError(`Post-PROPOSE reversion rollback failed (${rbSettled.outcome}). Lease retained.`);
      }
      await releaseLease(this.leaseStore, SHELL_LEASE_KEY, lease.lease_generation, etag);
      throw new PublicationRejectedError(`Withdrawal occurred during WAL PROPOSE for ${approval.edition_id}`);
    }

    const commit = await this.ledger.commitGrant({
      epoch: approval.release_epoch,
      op_id: params.opId,
      ref_seq: prop.entry.seq,
    });
    if (!commit.witnessed) {
      throw new SettlementFreezeError(
        `COMMIT ${params.opId} reached Log A but Witness B lagged; lease retained for forward witnessing.`,
      );
    }

    // Re-check ledger withdrawal precedence AFTER witnessed COMMIT before reporting LIVE_VERIFIED!
    const postCommitState = await this.ledger.reconstruct();
    // Step 4: Idempotent primary DB activation & approval consumption
    await params.primary.activatePointerAndConsumeApproval({
      editionId: approval.edition_id,
      bundleSha256: approval.bundle_sha256,
      minShellVersion: params.minShellVersion,
      publicationRev: params.publicationRev,
      releaseEpoch: approval.release_epoch,
      approvalId: approval.approval_id,
    });

    if (!await params.primary.isPointerActivatedAndApprovalConsumed(approval.approval_id)) {
      throw new SettlementFreezeError("Primary activation unconfirmed. Lease retained.");
    }
    await releaseLease(this.leaseStore, SHELL_LEASE_KEY, lease.lease_generation, etag);
    if (postCommitState.withdrawnEditions.has(approval.edition_id)) {
      throw new PublicationRejectedError(`Edition ${approval.edition_id} withdrawn concurrently during COMMIT; never LIVE_VERIFIED.`);
    }
    return {
      status: "LIVE_VERIFIED",
      ledgerSeq: commit.entry.seq,
      productionDeploymentId: approval.deployment_id,
    };
  }

  /**
   * Global §2.2 + §2.4 Takeover & Primary-DB-Down Emergency Rollback Gate.
   */
  async recoverOrEmergencyRollback(params: Recovery): Promise<
    | { status: "blocked_pending_primary_activation"; opId: string; drivenCommits: string[] }
    | { status: "rolled_back"; opId: string; newEpoch: number; productionDeploymentId: string }
  > {
    const existing = await this.readLease();
    if (!existing) {
      throw new Error("No active external shell lease found to recover");
    }

    const { intent, dispatch } = existing.lease;
    if (dispatch?.context.kind === "takeover") {
      if (["PREPARED", "EPOCH_PENDING", "EPOCH_WITNESSED", "REJECTED"].includes(dispatch.phase)) {
        requireBaseline(intent, await this.vercel.getSettlementInfo(this.projectId, params.newToken));
        if (intent.target_deployment_id !== params.rollbackTargetDeploymentId ||
            dispatch.context.shell_version !== params.rollbackTargetShellVersion) {
          throw new PreconditionFailedError("Cannot change an unsent rollback");
        }
        const state = await this.ledger.reconstruct();
        if (state.epoch > intent.expected_epoch ||
            (dispatch.epoch_seq && (state.epoch !== intent.expected_epoch || state.witnessedSeq < dispatch.epoch_seq))) {
          throw new SettlementFreezeError("Rollback epoch no longer confirmed");
        }
        requireCompatible(params.rollbackTargetShellVersion, [
          ...params.activeEditionMinShellVersions, ...Array.from(state.editions.values(), e => e.min_shell_version),
        ]);
        return this.runRollback(await this.journal.claim(existing, recoveryOwner(params)), params);
      }
    }

    // Uncertain requests can only be settled. A new operator may then choose another target.
    let held = existing;
    if (dispatch?.context.kind === "takeover") {
      const terminal = await this.settleRollback(existing, params);
      if (terminal.result.outcome === "succeeded" && intent.target_deployment_id === params.rollbackTargetDeploymentId) {
        return this.releaseRollback(terminal.held, dispatch.context.source_op_id);
      }
      held = terminal.held;
    } else {
      await this.waitForPositiveSettlement({
        intent, token: params.newToken, pollIntervalMs: params.pollIntervalMs,
      });
    }

    const { lease, etag } = held;
    // Step 2: Reconcile any orphaned atomic decisions & unwitnessed COMMIT/ABORT entries first
    const reconciled = await this.ledger.reconcilePendingDecisions(intent.expected_epoch);

    // Step 3: MANDATORY §2.2 Global Gate — inspect atomic decision mutex for intent.op_id
    let state = await this.ledger.reconstruct();
    let decObj = await this.ledger.getDecision(intent.op_id);
    let sequenced = await this.ledger.findSequencedDecisionForOp(intent.op_id);
    // A delayed holder may have sealed a mutex during the sequence scan.
    if (!decObj && !sequenced) decObj = await this.ledger.getDecision(intent.op_id);
    const hasCommit = decObj?.record.decision === "COMMIT" || sequenced?.kind === "COMMIT" ||
      state.orphanedDecisions.get(intent.op_id)?.decision === "COMMIT" || state.pendingLogACommits.has(intent.op_id);
    if (hasCommit) {
      if (state.pendingLogACommits.has(intent.op_id) || sequenced?.kind !== "COMMIT" || sequenced.seq > state.witnessedSeq) {
        const retry = await this.ledger.reconcilePendingDecisions(intent.expected_epoch);
        reconciled.drivenCommits.push(...retry.drivenCommits);
        state = await this.ledger.reconstruct();
        sequenced = await this.ledger.findSequencedDecisionForOp(intent.op_id);
      }
      const payload = await this.ledger.getProposalPayload(intent.op_id);
      const approvalId = typeof payload?.approval_id === "string" && payload.approval_id.trim() ? payload.approval_id : undefined;
      const editionId = typeof payload?.edition_id === "string" ? payload.edition_id : undefined;
      const pointer = editionId ? state.editions.get(editionId) : undefined;
      // Withdrawal can suppress the pointer during replay without undoing the COMMIT.
      const matches = pointer && pointer.approval_id === approvalId && pointer.bundle_sha256 === payload?.bundle_sha256;
      if (state.pendingLogACommits.has(intent.op_id) || sequenced?.kind !== "COMMIT" || sequenced.seq > state.witnessedSeq ||
          !approvalId || !state.consumedApprovals.has(approvalId) || !editionId ||
          (!matches && !state.withdrawnEditions.has(editionId))) {
        throw new SettlementFreezeError("COMMIT not confirmed for this pointer. Lease retained.");
      }
      let verifiedActivated = false;
      if (params.primaryDbRecovered) {
        if (params.primary) {
          verifiedActivated = await params.primary.isPointerActivatedAndApprovalConsumed(approvalId);
        } else {
          verifiedActivated = Boolean(params.primaryPointerActivatedAndApprovalConsumed);
        }
      }
      if (!verifiedActivated) {
        const updated: ExternalShellLease = {
          ...lease,
          lease_generation: lease.lease_generation + 1,
          holder_id: params.newHolderId,
          token_id: params.newTokenId,
        };
        await writeLease(this.leaseStore, SHELL_LEASE_KEY, updated, etag);
        return {
          status: "blocked_pending_primary_activation",
          opId: intent.op_id,
          drivenCommits: reconciled.drivenCommits,
        };
      }
    }

    // Step 4: Verify shell compatibility envelope (rollback target MUST satisfy every active edition)
    requireCompatible(params.rollbackTargetShellVersion, params.activeEditionMinShellVersions);

    // Step 5: If no decision exists yet, seal ABORT with ref_seq (if PROPOSE exists) OR ref_intent_id (pre-PROPOSE!)
    if (!decObj && !sequenced && !hasCommit) {
      const existingProp = await this.ledger.findProposalForOp(intent.op_id);
      await this.ledger.abortGrant({
        epoch: intent.expected_epoch,
        op_id: intent.op_id,
        ref_seq: existingProp ? existingProp.seq : undefined,
        ref_intent_id: existingProp ? undefined : intent.intent_id,
      });
    }

    // Step 6: Replace lease generation via If-Match + append DUAL-WITNESSED EPOCH_INCREMENT (must witness!)
    const newEpoch = intent.expected_epoch + 1;
    const preRollbackInfo = await this.vercel.getSettlementInfo(this.projectId, params.newToken);
    const prevLive = preRollbackInfo.productionDeploymentId ?? intent.target_deployment_id;
    const rollbackIntent: ShellMutationIntent = {
      intent_id: `rb-${intent.intent_id}-${newEpoch}`,
      op_id: `rb-op-${intent.op_id}`,
      publication_rev: intent.publication_rev + 1,
      expected_epoch: newEpoch,
      action: "ROLLBACK",
      prev_deployment_id: prevLive,
      target_deployment_id: params.rollbackTargetDeploymentId,
      prev_last_alias_request: preRollbackInfo.lastAliasRequest,
      started_at: this.now().toISOString(),
    };

    const next = await this.journal.rollback(held, rollbackIntent, {
      kind: "takeover", source_op_id: intent.op_id, shell_version: params.rollbackTargetShellVersion,
      epoch_op_id: `epoch-inc-${newEpoch}-${intent.intent_id}`,
    }, recoveryOwner(params));
    return this.runRollback(next, params);
  }

  private async runRollback(held: Held, params: Recovery) {
    const { intent, dispatch } = held.lease;
    if (!dispatch) throw new PreconditionFailedError("Dispatch evidence required");
    const context = dispatch.context;
    if (context.kind !== "takeover") throw new PreconditionFailedError("Rollback intent required");
    const newEpoch = intent.expected_epoch;
    if (dispatch.phase === "PREPARED") held = await this.journal.advance(held, "EPOCH_PENDING");
    if (held.lease.dispatch!.phase === "EPOCH_PENDING") {
      // Retry the same restriction. The ledger matches its original sequence and payload.
      const epoch = await this.ledger.recordRestriction({
        epoch: newEpoch, op_id: context.epoch_op_id, op_type: "EPOCH_INCREMENT",
        payload: { new_epoch: newEpoch, reason: "emergency_rollback" },
      });
      if (!epoch.witnessed) {
        throw new SettlementFreezeError(
          `EPOCH_INCREMENT to ${newEpoch} was NOT confirmed by Witness B; aborting rollback and retaining lease.`,
        );
      }
      held = await this.journal.advance(held, "EPOCH_WITNESSED", { epoch_seq: epoch.entry.seq });
    }
    if (params.primaryDbRecovered && params.primary) {
      await params.primary.revertEditionPointersBeforeShellRollback(newEpoch);
    }
    await this.executeProviderMutationWith409Backoff({
      action: "ROLLBACK", targetDeploymentId: intent.target_deployment_id, token: params.newToken,
      retryBackoffMs: params.retryBackoffMs,
      beforeSend: async () => { held = await this.journal.advance(held, "DISPATCHING"); },
      refused: async status => {
        held = await this.journal.advance(held, "REJECTED", {
          refusals: [...held.lease.dispatch!.refusals, status],
        });
      },
    });
    const terminal = await this.settleRollback(await this.journal.advance(held, "ACCEPTED"), params);
    if (terminal.result.outcome !== "succeeded") {
      throw new SettlementFreezeError(`Vercel rollback did not succeed (outcome=${terminal.result.outcome}). Lease retained.`);
    }
    return this.releaseRollback(terminal.held, context.source_op_id);
  }

  private async settleRollback(held: Held, params: Recovery) {
    const { intent, dispatch } = held.lease;
    if (dispatch?.context.kind !== "takeover") throw new PreconditionFailedError("Rollback intent required");
    const result = await this.waitForPositiveSettlement({
      intent, token: params.newToken, pollIntervalMs: params.pollIntervalMs,
    }).catch(error => {
      console.warn("Rollback settlement uncertain. Lease retained.", held.lease.lease_generation);
      throw error;
    });
    if (dispatch.phase !== "SETTLED") {
      held = await this.journal.advance(held, "SETTLED", {
        settlement: { outcome: result.outcome, productionDeploymentId: result.productionDeploymentId },
      });
    }
    return { held, result };
  }

  private async releaseRollback(held: Held, opId: string) {
    const { intent } = held.lease;
    await this.journal.release(held);
    return {
      status: "rolled_back" as const, opId, newEpoch: intent.expected_epoch,
      productionDeploymentId: intent.target_deployment_id,
    };
  }
}
