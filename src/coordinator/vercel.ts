import {
  ApprovalEnvelope,
  ApprovalEnvelopeSchema,
  ExternalShellLease,
  EmergencyRollbackAuthorizationSchema, type EmergencyRollbackAuthorization,
  ShellMutationIntent,
  VercelAliasRequest,
  VercelAliasRequestSchema,
} from "../contract/jan-v1-contract.js";
import { ShellJournal, type Held } from "./dispatch.js";
import { canonicalJson, sha256Hex, PreconditionFailedError, TwoPhaseLedger, type ConditionalObjectStore } from "../ledger/wal.js";

export { SHELL_LEASE_KEY } from "./dispatch.js";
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
      throw new RevokedTokenError(401, `Vercel rejected token (401)`);
    }
    if (status === 403) {
      const lower = body.toLowerCase();
      if (lower.includes("invalidtoken") || lower.includes("invalid_token")) {
        throw new RevokedTokenError(403, `Vercel invalidToken (403)`);
      }
      throw new Error(`Vercel forbidden (403)`);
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
      throw new Error(`Vercel getSettlementInfo failed (${res.status})`);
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

type MutationOptions = { token: string; pollIntervalMs?: number; retryBackoffMs?: number };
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

export interface CoordinatorOptions {
  verifyEmergencyAuthorization?: (authorization: Readonly<EmergencyRollbackAuthorization>) => Promise<boolean>;
  onUncertainDispatch?: (event: { action: ShellMutationIntent["action"]; generation: number }) => void;
}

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
    leaseStore: ConditionalObjectStore,
    private readonly ledger: TwoPhaseLedger,
    private readonly now: () => Date = () => new Date(),
    private readonly options: CoordinatorOptions = {},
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

  private async settle(held: Held, token: string, pollIntervalMs?: number) {
    const { intent, dispatch } = held.lease;
    let result: SettlementResult;
    try {
      result = await this.waitForPositiveSettlement({ intent, token, pollIntervalMs });
    } catch (error) {
      this.alert(held);
      throw error;
    }
    const { outcome, productionDeploymentId } = result;
    if (dispatch && dispatch.phase !== "SETTLED") {
      held = await this.journal.advance(held, "SETTLED", { settlement: { outcome, productionDeploymentId } });
    }
    return { held, result };
  }

  private alert(held: Held) {
    const event = { action: held.lease.intent.action, generation: held.lease.lease_generation };
    try {
      if (this.options.onUncertainDispatch) return this.options.onUncertainDispatch(event);
    } catch { /* Keep the original failure visible even if the alert sink is unavailable. */ }
    console.warn("Shell settlement uncertain. Lease retained.", event);
  }

  private async dispatch(held: Held, params: MutationOptions, approvalExpiry?: string) {
    const { action, target_deployment_id: target } = held.lease.intent;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const context = held.lease.dispatch!.context;
      const expiry = context.kind === "emergency" ? context.expires_at : approvalExpiry;
      if (expiry && Date.parse(expiry) <= this.now().getTime()) {
        throw new PublicationRejectedError("Dispatch authorization expired");
      }
      held = await this.journal.advance(held, "DISPATCHING");
      let status: number;
      try {
        const response = action === "PROMOTE"
          ? await this.vercel.promote(this.projectId, target, params.token)
          : await this.vercel.rollback(this.projectId, target, params.token);
        status = response.status;
      } catch (error) {
        if (error instanceof RevokedTokenError) {
          await this.refused(held, error.statusCode);
        } else {
          this.alert(held);
        }
        throw error;
      }
      if (status === 409 || status === 401) {
        held = await this.refused(held, status);
        if (status === 401) throw new RevokedTokenError(401, "Vercel rejected token (401)");
        const delay = params.retryBackoffMs ?? 250;
        if (delay > 0 && attempt < 5) await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      if (action === "PROMOTE" ? status !== 201 && status !== 202 : status < 200 || status >= 300) {
        this.alert(held);
        throw new Error(`Vercel ${action} rejected (${status})`);
      }
      held = await this.journal.advance(held, "ACCEPTED");
      return this.settle(held, params.token, params.pollIntervalMs);
    }
    throw new SettlementFreezeError(`Vercel ${action} to ${target} repeatedly returned 409. Locks retained.`);
  }

  private refused(held: Held, status: 409 | 401 | 403) {
    return this.journal.advance(held, "REJECTED", { refusals: [...held.lease.dispatch!.refusals, status] });
  }

  private async revert(held: Held, params: MutationOptions) {
    const original = held.lease.intent;
    const info = await this.vercel.getSettlementInfo(this.projectId, params.token);
    if (info.productionDeploymentId !== original.target_deployment_id) {
      throw new SettlementFreezeError("Live deployment changed before reversion");
    }
    const intent: ShellMutationIntent = {
      ...original, action: "ROLLBACK", intent_id: `rb-${original.intent_id}`, op_id: `rb-${original.op_id}`,
      prev_deployment_id: original.target_deployment_id, target_deployment_id: original.prev_deployment_id,
      prev_last_alias_request: info.lastAliasRequest, started_at: this.now().toISOString(),
    };
    const next = await this.journal.rollback(held, intent, { kind: "reversion", source_op_id: original.op_id });
    const { held: terminal, result } = await this.dispatch(next, params);
    if (result.outcome !== "succeeded") {
      throw new SettlementFreezeError(`Reversion rollback failed (${result.outcome}). Lease retained.`);
    }
    await this.journal.release(terminal);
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
    resume?: boolean;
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

    const snapshot = params.resume ? null : await this.journal.snapshot();
    const prior = params.resume ? await this.journal.read() : null;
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

    const context = {
      kind: "publication" as const,
      approval_hash: sha256Hex(canonicalJson({ approval, minShellVersion: params.minShellVersion })),
    };
    const owner = { holderId: params.holderId, tokenId: safeId(params.tokenId, params.token) };
    let prepared: Held;
    if (!params.resume) {
      prepared = await this.journal.acquire(this.journal.vacancy(snapshot), owner, intent, context);
    } else {
      const d = prior?.lease.dispatch;
      if (!prior || !d || (d.phase !== "PREPARED" && d.phase !== "REJECTED") ||
          d.context.kind !== "publication" || d.context.approval_hash !== context.approval_hash ||
          prior.lease.intent.intent_id !== intent.intent_id || prior.lease.intent.op_id !== intent.op_id ||
          prior.lease.intent.publication_rev !== intent.publication_rev ||
          prior.lease.intent.target_deployment_id !== intent.target_deployment_id ||
          prior.lease.intent.expected_epoch !== intent.expected_epoch) {
        throw new PreconditionFailedError("No matching unsent promotion");
      }
      requireBaseline(prior.lease.intent, baseline);
      const state = await this.ledger.reconstruct();
      if (state.epoch > intent.expected_epoch || state.consumedApprovals.has(approval.approval_id) ||
          state.withdrawnEditions.has(approval.edition_id) || await this.ledger.getDecision(intent.op_id) ||
          await this.ledger.findProposalForOp(intent.op_id)) {
        throw new PublicationRejectedError("Publication no longer eligible");
      }
      prepared = await this.journal.claim(prior, owner);
    }
    const { held, result: settled } = await this.dispatch(prepared, params, approval.expires_at);
    if (settled.outcome !== "succeeded" || settled.productionDeploymentId !== approval.deployment_id) {
      if (settled.productionDeploymentId !== intent.prev_deployment_id) {
        throw new SettlementFreezeError("Rejected promotion left an unexpected live deployment. Lease retained.");
      }
      await this.journal.release(held);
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
      await this.revert(held, params);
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
      await this.revert(held, params);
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
    await this.journal.release(held);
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
    | { status: "cancelled"; opId: string }
    | { status: "blocked_pending_primary_activation"; opId: string; drivenCommits: string[] }
    | { status: "rolled_back"; opId: string; newEpoch: number; productionDeploymentId: string }
  > {
    const existing = await this.readLease();
    if (!existing) {
      throw new Error("No active external shell lease found to recover");
    }

    const { intent, dispatch } = existing.lease;
    if (dispatch && ["PREPARED", "REJECTED", "EPOCH_PENDING", "EPOCH_WITNESSED", "CANCELLING"].includes(dispatch.phase)) {
      return this.resumeUnsent(existing, params);
    }

    // Legacy leases and uncertain POSTs must settle before any change of ownership.
    const { held, result } = await this.settle(existing, params.newToken, params.pollIntervalMs);
    if (dispatch && intent.action === "ROLLBACK" && result.outcome === "succeeded" &&
        intent.target_deployment_id === params.rollbackTargetDeploymentId) {
      await this.journal.release(held);
      return {
        status: "rolled_back", opId: "source_op_id" in dispatch.context
          ? dispatch.context.source_op_id : intent.op_id,
        newEpoch: intent.expected_epoch, productionDeploymentId: intent.target_deployment_id,
      };
    }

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
        await this.journal.claim(held, recoveryOwner(params));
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

    // Legacy rollbacks have no phase evidence. Keep their decision gate, but never repeat a settled POST.
    if (!dispatch && intent.action === "ROLLBACK" && result.outcome === "succeeded" &&
        intent.target_deployment_id === params.rollbackTargetDeploymentId) {
      await this.journal.release(held);
      return { status: "rolled_back", opId: intent.op_id, newEpoch: intent.expected_epoch,
        productionDeploymentId: intent.target_deployment_id };
    }
    // Reserve a stable epoch operation before any rollback side effects.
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

  private async resumeUnsent(existing: Held, params: Recovery) {
    const { intent, dispatch } = existing.lease;
    if (!dispatch) throw new PreconditionFailedError("Dispatch evidence required");
    const context = dispatch.context;
    const info = await this.vercel.getSettlementInfo(this.projectId, params.newToken);
    requireBaseline(intent, info);
    const expectedTarget = intent.action === "PROMOTE" ? intent.prev_deployment_id : intent.target_deployment_id;
    if (params.rollbackTargetDeploymentId !== expectedTarget ||
        ("shell_version" in context && context.shell_version !== params.rollbackTargetShellVersion)) {
      throw new PreconditionFailedError("Cannot change an unsent intent");
    }
    if (context.kind === "emergency" && Date.parse(context.expires_at) <= this.now().getTime()) {
      throw new PublicationRejectedError("Emergency authorization expired");
    }
    const state = await this.ledger.reconstruct();
    if (state.epoch > intent.expected_epoch) throw new SettlementFreezeError("Stale rollback epoch");
    if (dispatch.epoch_seq && (state.epoch !== intent.expected_epoch || state.witnessedSeq < dispatch.epoch_seq)) {
      throw new SettlementFreezeError("Missing rollback epoch witness");
    }
    requireCompatible(params.rollbackTargetShellVersion, [
      ...params.activeEditionMinShellVersions, ...Array.from(state.editions.values(), e => e.min_shell_version),
    ]);
    let held = await this.journal.claim(existing, recoveryOwner(params));
    if (context.kind !== "publication") return this.runRollback(held, params);

    // Fence a concurrent publisher before sealing the intent ABORT, including across a crash.
    if (dispatch.phase !== "CANCELLING") held = await this.journal.advance(held, "CANCELLING");
    await this.ledger.abortGrant({
      epoch: intent.expected_epoch, op_id: intent.op_id, ref_intent_id: intent.intent_id,
    });
    await this.journal.release(held);
    return { status: "cancelled" as const, opId: intent.op_id };
  }

  private async runRollback(held: Held, params: Recovery) {
    const { intent, dispatch } = held.lease;
    if (!dispatch) throw new PreconditionFailedError("Dispatch evidence required");
    const context = dispatch.context;
    if (context.kind === "publication") throw new PreconditionFailedError("Rollback intent required");
    const newEpoch = intent.expected_epoch;
    if ("epoch_op_id" in context) {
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
      if (context.kind === "emergency" && params.primaryDbRecovered && !params.primary) {
        throw new SettlementFreezeError("Emergency rollback requires the recovered primary adapter");
      }
      if (params.primaryDbRecovered && params.primary) {
        await params.primary.revertEditionPointersBeforeShellRollback(newEpoch);
      }
    }
    const { held: terminal, result } = await this.dispatch(held, {
      token: params.newToken, pollIntervalMs: params.pollIntervalMs, retryBackoffMs: params.retryBackoffMs,
    });
    if (result.outcome !== "succeeded") {
      throw new SettlementFreezeError(
        `Vercel rollback did not succeed (outcome=${result.outcome}, live=${result.productionDeploymentId}). Lease retained.`,
      );
    }
    await this.journal.release(terminal);
    return {
      status: "rolled_back" as const, opId: context.source_op_id, newEpoch,
      productionDeploymentId: intent.target_deployment_id,
    };
  }

  /** Separate from takeover. A signed authorization consumes exactly one lease generation. */
  async standaloneEmergencyRollback(params: Omit<Recovery, "newHolderId" | "newTokenId" | "newToken"> & {
    authorization: EmergencyRollbackAuthorization;
    holderId: string;
    tokenId: string;
    token: string;
  }) {
    const parsed = EmergencyRollbackAuthorizationSchema.safeParse(params.authorization);
    if (!parsed.success) throw new PublicationRejectedError("Invalid emergency authorization");
    const auth = Object.freeze(parsed.data);
    const slot = this.journal.vacancy(await this.journal.snapshot());
    if (typeof params.primaryDbRecovered !== "boolean" || (params.primaryDbRecovered && !params.primary) ||
        auth.project_id !== this.projectId || auth.lease_generation !== slot.generation + 1 ||
        auth.target_deployment_id !== params.rollbackTargetDeploymentId ||
        auth.target_shell_version !== params.rollbackTargetShellVersion ||
        Date.parse(auth.expires_at) <= this.now().getTime() ||
        (await this.options.verifyEmergencyAuthorization?.(auth)) !== true) {
      throw new PublicationRejectedError("Missing, expired or mismatched emergency authorization");
    }
    const info = await this.vercel.getSettlementInfo(this.projectId, params.token);
    const state = await this.ledger.reconstruct();
    if (state.epoch !== auth.expected_epoch || state.logASeq !== state.witnessedSeq ||
        state.orphanedDecisions.size || state.pendingLogACommits.size ||
        info.productionDeploymentId !== auth.source_deployment_id ||
        (info.lastAliasRequest && !["succeeded", "failed", "skipped"].includes(info.lastAliasRequest.jobStatus ?? ""))) {
      throw new SettlementFreezeError("Emergency baseline is not confirmed");
    }
    requireCompatible(auth.target_shell_version, [
      ...params.activeEditionMinShellVersions, ...Array.from(state.editions.values(), e => e.min_shell_version),
    ]);
    if (Date.parse(auth.expires_at) <= this.now().getTime()) {
      throw new PublicationRejectedError("Emergency authorization expired");
    }
    const hash = sha256Hex(canonicalJson(auth));
    const op = `emergency-${hash}`;
    const next = await this.journal.acquire(slot, {
      holderId: params.holderId, tokenId: safeId(params.tokenId, params.token),
    }, {
      intent_id: op, op_id: op, action: "ROLLBACK", publication_rev: 0, expected_epoch: state.epoch + 1,
      target_deployment_id: auth.target_deployment_id, prev_deployment_id: auth.source_deployment_id,
      prev_last_alias_request: info.lastAliasRequest, started_at: this.now().toISOString(),
    }, {
      kind: "emergency", authorization_hash: hash, expires_at: auth.expires_at, source_op_id: op,
      shell_version: auth.target_shell_version, epoch_op_id: `epoch-inc-${op}`,
    });
    requireBaseline(next.lease.intent, await this.vercel.getSettlementInfo(this.projectId, params.token));
    return this.runRollback(next, {
      ...params, newHolderId: params.holderId, newTokenId: params.tokenId, newToken: params.token,
    });
  }
}
