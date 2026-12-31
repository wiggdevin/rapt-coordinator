import {
  EmergencyRollbackAuthorizationSchema, type EmergencyRollbackAuthorization,
  TakeoverTargetAuthorizationSchema, type TakeoverTargetAuthorization,
} from "./emergency.js";
import {
  ApprovalEnvelope,
  ApprovalEnvelopeSchema,
  ExternalShellLease,
  ExternalShellLeaseSchema,
  ShellMutationIntent,
  VercelAliasRequest,
  VercelAliasRequestSchema,
} from "../contract/jan-v1-contract.js";
import { ShellJournal, SHELL_LEASE_KEY, emergencyReleaseStatus, type Held } from "./dispatch.js";
import { writeLease } from "../ledger/lease.js";
import { canonicalJson, sha256Hex, ConditionalObjectStore, PreconditionFailedError, type ReconstructedLedgerState, TwoPhaseLedger } from "../ledger/wal.js";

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

type MutationReply = { status: number; alreadyCurrent?: true };

export interface VercelApiClient {
  /** POST /v10/projects/{projectId}/promote/{deploymentId} — accepts 201 or 202; may return 409. */
  promote(projectId: string, deploymentId: string, token: string): Promise<MutationReply>;
  /** POST /v1/projects/{projectId}/rollback/{deploymentId} — may return 409 while alias drains. */
  rollback(projectId: string, deploymentId: string, token: string): Promise<MutationReply>;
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

  private async mutationReply(res: Response, action: "promote" | "rollback"): Promise<MutationReply> {
    const { status } = res;
    if (res.ok) return { status }; // Both endpoints normally return an empty 201.
    const body = await res.text();
    this.checkAuthError(status, body);
    if (status === (action === "promote" ? 409 : 422)) {
      try {
        const error = JSON.parse(body)?.error;
        const alreadyCurrent = action === "promote"
          ? error?.code === "conflict" && typeof error.message === "string" &&
            error.message.includes("is already the current production deployment")
          : error?.code === "unprocessable_entity";
        if (alreadyCurrent) return { status, alreadyCurrent: true };
      } catch {
        // Keep unrecognized errors on the ordinary status handling path.
      }
    }
    return { status };
  }

  async promote(projectId: string, deploymentId: string, token: string): Promise<MutationReply> {
    const res = await fetch(
      `${this.baseUrl}/v10/projects/${encodeURIComponent(projectId)}/promote/${encodeURIComponent(deploymentId)}`,
      { method: "POST", headers: this.authHeaders(token) },
    );
    return this.mutationReply(res, "promote");
  }

  async rollback(projectId: string, deploymentId: string, token: string): Promise<MutationReply> {
    const res = await fetch(
      `${this.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/rollback/${encodeURIComponent(deploymentId)}`,
      { method: "POST", headers: this.authHeaders(token) },
    );
    return this.mutationReply(res, "rollback");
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
    try {
      const json = JSON.parse(body) as {
        targets?: { production?: { id?: string } };
        lastAliasRequest?: unknown;
      };
      const lastAliasRequest = json.lastAliasRequest ? VercelAliasRequestSchema.parse(json.lastAliasRequest) : null;
      return {
        productionDeploymentId: json.targets?.production?.id ?? null,
        lastAliasRequest,
      };
    } catch {
      // JSON and schema errors can include excerpts of the provider response.
      throw new Error("Invalid Vercel settlement response");
    }
  }
}

/** Publication and standalone authorization require complete SemVer versions. */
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
  /**
   * Raise the stored epoch to at least newEpoch and revert only pointers below it.
   * Both operations must be idempotent and preserve newer publications.
   */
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

type TakeoverRecovery = Recovery & { targetAuthorization?: TakeoverTargetAuthorization };

function tokenLabel(id: string, token: string) {
  return id === token ? "unlabelled" : id;
}

function checkRollbackMinimums(
  target: string, state: ReconstructedLedgerState, active: string[] = [], mode: "takeover" | "emergency" = "takeover",
) {
  const minimums = [...active];
  for (const [id, edition] of state.editions) {
    if (!state.withdrawnEditions.has(id)) minimums.push(edition.min_shell_version);
  }
  for (const minimum of minimums) {
    if ((mode === "emergency" && !validShellVersion(minimum)) || compareSemver(target, minimum) < 0) {
      throw new IncompatibleShellError(mode === "emergency"
        ? `Invalid or incompatible emergency minimum ${minimum}`
        : `Target shell ${target} is older than required min_shell_version ${minimum}`);
    }
  }
}

type SettlementPoll = {
  intent: ShellMutationIntent;
  token: string;
  maxPolls?: number;
  pollIntervalMs?: number;
};

interface CoordinatorOptions {
  verifyTakeoverTargetAuthorization?: (authorization: Readonly<TakeoverTargetAuthorization>) => Promise<boolean>;
  verifyEmergencyAuthorization?: (authorization: Readonly<EmergencyRollbackAuthorization>) => Promise<boolean>;
}

// Older ledgers can only proceed after a successful ABORT. The two recovery
// methods must be available together before we can use an epoch as the fence.
type RecoveryMethods = "tryAbortGrant" | "getDecisionOutcome";
type RecoveryLedger = Omit<TwoPhaseLedger, RecoveryMethods> & Partial<Pick<TwoPhaseLedger, RecoveryMethods>>;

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

  private async assertCurrentLease(etag: string): Promise<void> {
    // Ownership can still change between this read and the pointer write or provider POST.
    if ((await this.readLease())?.etag !== etag) {
      throw new SettlementFreezeError("Lease changed before rollback");
    }
  }

  /** Check the actual shell store before deciding a reinstatement. The caller
   * must serialize this operation with shell acquisition across both stores. */
  async commitReinstatement(request: { epoch: number; op_id: string; ref_seq: number }) {
    const { epoch, op_id, ref_seq } = request;
    const proposal = await this.ledger.findProposalForOp(op_id);
    if (!proposal || proposal.seq !== ref_seq || proposal.epoch !== epoch ||
        (proposal.op_type !== "REINSTATE_EDITION" && proposal.op_type !== "REINSTATE_COPY")) {
      throw new PreconditionFailedError("Matching reinstatement proposal required");
    }
    this.journal.vacancy(await this.journal.snapshot());
    return this.ledger.commitGrant({ epoch, op_id, ref_seq });
  }

  async waitForPositiveSettlement(params: SettlementPoll): Promise<SettlementResult> {
    const { settled, outcome, productionDeploymentId } = await this.pollSettlement(params);
    return { settled, outcome, productionDeploymentId };
  }

  private async pollSettlement(params: SettlementPoll): Promise<SettlementResult & { lastAliasRequest: VercelAliasRequest }> {
    // The production pointer may lead the public alias by about three seconds.
    const maxPolls = params.maxPolls ?? 60;
    const pollIntervalMs = params.pollIntervalMs ?? 500;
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
            settled: true, lastAliasRequest: { ...req },
            outcome: "succeeded",
            productionDeploymentId: info.productionDeploymentId,
          };
        }
        if (req.jobStatus === "failed" || req.jobStatus === "skipped") {
          return {
            settled: true, lastAliasRequest: { ...req },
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
    maxRetries?: number;
    beforeSend?: () => Promise<void>;
    onRefused?: (status: 401 | 403 | 409) => Promise<void>;
    retryBackoffMs?: number;
  }): Promise<void> {
    const maxRetries = params.maxRetries ?? 5;
    const retryBackoffMs = params.retryBackoffMs ?? 250;
    for (let i = 0; i < maxRetries; i++) {
      if (params.beforeSend) await params.beforeSend();
      let res: MutationReply;
      try {
        res = params.action === "PROMOTE"
          ? await this.vercel.promote(this.projectId, params.targetDeploymentId, params.token)
          : await this.vercel.rollback(this.projectId, params.targetDeploymentId, params.token);
      } catch (error) {
        // Only a refusal from this POST is evidence. A failed read or lost reply is not.
        if (error instanceof RevokedTokenError) await params.onRefused?.(error.statusCode);
        throw error;
      }
      // Stop sending. The caller still requires a newer, matching terminal alias job.
      if (res.alreadyCurrent) return;
      if (params.action === "PROMOTE" && (res.status === 201 || res.status === 202)) return;
      if (params.action === "ROLLBACK" && res.status >= 200 && res.status < 300) return;
      if (res.status === 409) {
        await params.onRefused?.(409);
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
    await this.journal.reconcilePointers(params.primary);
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

    const snapshot = await this.journal.snapshot();
    if ((await this.ledger.reconstruct()).epoch > approval.release_epoch) {
      this.journal.vacancy(snapshot); // A held lease takes precedence over a stale approval.
      throw new PublicationRejectedError("Approval release epoch superseded");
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

    let held = await this.journal.acquire(this.journal.vacancy(snapshot), {
      holderId: params.holderId, tokenId: tokenLabel(params.tokenId, params.token),
    }, intent, {
      kind: "publication", approval_hash: sha256Hex(canonicalJson({ approval, minShellVersion: params.minShellVersion })),
    });

    // Step 1: The conditional dispatch write races cancellation. Only its winner can send.
    await this.executeProviderMutationWith409Backoff({
      action: "PROMOTE",
      targetDeploymentId: approval.deployment_id,
      token: params.token,
      retryBackoffMs: params.retryBackoffMs,
      beforeSend: async () => {
        if ((await this.ledger.reconstruct()).epoch > approval.release_epoch) {
          throw new PublicationRejectedError("Approval release epoch superseded");
        }
        if (Date.parse(approval.expires_at) <= this.now().getTime()) {
          throw new PublicationRejectedError("Owner approval expired");
        }
        held = await this.journal.advance(held, "DISPATCHING");
      },
      onRefused: async status => {
        held = await this.journal.advance(held, "REJECTED", { refusals: [...held.lease.dispatch!.refusals, status] });
      },
    });
    held = await this.journal.advance(held, "ACCEPTED");
    const settled = await this.waitForPositiveSettlement({
      intent, token: params.token, pollIntervalMs: params.pollIntervalMs,
    });
    held = await this.journal.advance(held, "SETTLED", {
      settlement: { outcome: settled.outcome, productionDeploymentId: settled.productionDeploymentId },
    });
    const { etag } = held;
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
        beforeSend: () => this.assertCurrentLease(etag),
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
      await this.journal.release(held);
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
        beforeSend: () => this.assertCurrentLease(etag),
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
      await this.journal.release(held);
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

  private async cancelUnsentPublication(existing: Held, params: Recovery) {
    const { intent, dispatch } = existing.lease;
    const info = await this.vercel.getSettlementInfo(this.projectId, params.newToken);
    if (info.productionDeploymentId !== intent.prev_deployment_id ||
        canonicalJson(info.lastAliasRequest) !== canonicalJson(intent.prev_last_alias_request) ||
        params.rollbackTargetDeploymentId !== intent.prev_deployment_id) {
      throw new SettlementFreezeError("Unsent promotion baseline or recovery target changed. Lease retained.");
    }
    let held = await this.journal.claim(existing, {
      holderId: params.newHolderId, tokenId: tokenLabel(params.newTokenId, params.newToken),
    });
    if (dispatch?.phase !== "CANCELLING") held = await this.journal.advance(held, "CANCELLING");
    // Fence delayed publication work before returning the slot. An interrupted ABORT
    // is safely retried with the same grant and intent identifiers.
    const abort = await this.ledger.tryAbortGrant({
      epoch: intent.expected_epoch, op_id: intent.op_id, ref_intent_id: intent.intent_id,
    });
    if (!abort.sealed && abort.reason !== "superseded") {
      throw new SettlementFreezeError("Publication cancellation not confirmed. Lease retained.");
    }
    await this.journal.release(held);
    return { status: "cancelled" as const, opId: intent.op_id };
  }

  private async authorizeTarget(lease: ExternalShellLease, params: TakeoverRecovery, source: string) {
    const { intent, lease_generation } = lease;
    const parsed = TakeoverTargetAuthorizationSchema.safeParse(params.targetAuthorization);
    if (!parsed.success) throw new SettlementFreezeError("Signed takeover target required. Lease retained.");
    const auth = Object.freeze(parsed.data);
    const expires = Date.parse(auth.expires_at);
    if (auth.project_id !== this.projectId || auth.intent_id !== intent.intent_id ||
        auth.expected_epoch !== intent.expected_epoch || auth.lease_generation !== lease_generation + 1 ||
        auth.source_deployment_id !== source || auth.target_deployment_id !== params.rollbackTargetDeploymentId ||
        auth.target_shell_version !== params.rollbackTargetShellVersion ||
        auth.primary_available !== params.primaryDbRecovered || (auth.primary_available && !params.primary) ||
        !(expires > this.now().getTime()) || await this.options.verifyTakeoverTargetAuthorization?.(auth) !== true) {
      throw new SettlementFreezeError("Takeover target authorization rejected. Lease retained.");
    }
    return Object.freeze({
      intentId: `retarget-${sha256Hex(canonicalJson(auth))}`, expires,
      target: auth.target_deployment_id, version: auth.target_shell_version,
      primaryAvailable: auth.primary_available, generation: auth.lease_generation,
    });
  }

  private checkTargetExpiry(expires = Infinity) {
    if (expires <= this.now().getTime()) {
      throw new SettlementFreezeError("Takeover target authorization expired. Lease retained.");
    }
  }

  private async checkRollbackBaseline(token: string, source: string | null, alias: VercelAliasRequest | null) {
    const current = await this.vercel.getSettlementInfo(this.projectId, token);
    if (current.productionDeploymentId !== source || canonicalJson(current.lastAliasRequest) !== canonicalJson(alias)) {
      throw new SettlementFreezeError("Rollback baseline changed. Lease retained.");
    }
    return { productionDeploymentId: source, lastAliasRequest: alias };
  }

  private async resumeTakeover(existing: Held, params: TakeoverRecovery) {
    const { intent, dispatch } = existing.lease;
    if (dispatch?.context.kind !== "takeover" || !dispatch.epoch_seq ||
        dispatch.refusals.some(code => code !== 401 && code !== 403 && code !== 409)) {
      throw new SettlementFreezeError("Rollback dispatch uncertain. Lease retained.");
    }

    const changed = intent.target_deployment_id !== params.rollbackTargetDeploymentId;
    if (!changed && dispatch.context.shell_version !== params.rollbackTargetShellVersion) {
      throw new SettlementFreezeError("Rollback version changed. Lease retained.");
    }
    const choice = changed || intent.intent_id.startsWith("retarget-") || params.targetAuthorization !== undefined
      ? await this.authorizeTarget(existing.lease, params, intent.prev_deployment_id) : undefined;
    const baseline = () => this.checkRollbackBaseline(params.newToken, intent.prev_deployment_id, intent.prev_last_alias_request);
    await baseline();
    const state = await this.ledger.reconstruct();
    if (state.epoch !== intent.expected_epoch || state.witnessedSeq < dispatch.epoch_seq ||
        state.logASeq !== state.witnessedSeq || state.orphanedDecisions.size || state.pendingLogACommits.size) {
      throw new SettlementFreezeError("Rollback epoch no longer confirmed. Lease retained.");
    }
    checkRollbackMinimums(choice?.version ?? params.rollbackTargetShellVersion, state, params.activeEditionMinShellVersions);
    await this.assertCurrentLease(existing.etag);
    this.checkTargetExpiry(choice?.expires);
    // One conditional claim fences prior senders and consumes this generation.
    const candidate = choice ? {
      etag: existing.etag,
      lease: {
        ...existing.lease,
        intent: {
          ...intent, intent_id: choice.intentId,
          target_deployment_id: choice.target, started_at: this.now().toISOString(),
        },
        dispatch: { ...dispatch, context: { ...dispatch.context, shell_version: choice.version } },
      },
    } : existing;
    const held = await this.journal.claim(candidate, {
      holderId: params.newHolderId, tokenId: tokenLabel(params.newTokenId, params.newToken),
    });
    return this.finishRollback(params, held, intent.expected_epoch, dispatch.context.source_op_id, {
      baseline, checkExpiry: () => this.checkTargetExpiry(choice?.expires),
    });
  }

  /**
   * Global §2.2 + §2.4 Takeover & Primary-DB-Down Emergency Rollback Gate.
   */
  async recoverOrEmergencyRollback(params: TakeoverRecovery): Promise<
    | { status: "cancelled"; opId: string }
    | { status: "blocked_pending_primary_activation"; opId: string; drivenCommits: string[] }
    | { status: "released_unsent" | "released_refused"; opId: string }
    | { status: "rolled_back"; opId: string; newEpoch: number; productionDeploymentId: string; pointersPending?: true }
  > {
    params = { ...params, activeEditionMinShellVersions: [...params.activeEditionMinShellVersions] };
    if (params.primaryDbRecovered && params.targetAuthorization === undefined) {
      await this.journal.reconcilePointers(params.primary);
    }
    const existing = await this.readLease();
    if (!existing) {
      throw new Error("No active external shell lease found to recover");
    }

    const { lease, etag } = existing;
    const { intent } = lease;

    if (lease.dispatch?.context.kind === "takeover" &&
        (lease.dispatch.phase === "EPOCH_WITNESSED" || lease.dispatch.phase === "REJECTED")) {
      return this.resumeTakeover(existing, params);
    }
    const replacement = intent.action === "ROLLBACK" && intent.target_deployment_id !== params.rollbackTargetDeploymentId;
    const renewal = intent.action === "ROLLBACK" && intent.intent_id.startsWith("retarget-");
    if (params.targetAuthorization !== undefined &&
        (lease.dispatch?.context.kind === "emergency" || (!replacement && !renewal))) {
      throw new SettlementFreezeError("No eligible takeover for this authorization. Lease retained.");
    }

    if (lease.dispatch?.context.kind === "publication" &&
        ["PREPARED", "REJECTED", "CANCELLING"].includes(lease.dispatch.phase)) {
      return this.cancelUnsentPublication(existing, params);
    }

    // A fresh authorization must bind the next generation and the epoch actually recorded.
    const status = emergencyReleaseStatus(existing);
    if (status) {
      await this.journal.endIdleEmergency(existing);
      return { status, opId: intent.op_id };
    }

    // Step 1: Positively settle prior provider intent before mutating anything
    const priorSettlement = await this.pollSettlement({
      intent,
      token: params.newToken,
      pollIntervalMs: params.pollIntervalMs,
    });

    const completedRollback = intent.action === "ROLLBACK" && priorSettlement.outcome === "succeeded" && !replacement;
    if (intent.action === "ROLLBACK") {
      const { outcome, productionDeploymentId } = priorSettlement;
      const recorded = lease.dispatch?.settlement;
      if ((recorded && (recorded.outcome !== outcome || recorded.productionDeploymentId !== productionDeploymentId)) ||
          (outcome !== "succeeded" && productionDeploymentId !== intent.prev_deployment_id)) {
        throw new SettlementFreezeError("Rollback settlement disagrees with production. Lease retained.");
      }
      if (lease.dispatch?.context.kind === "emergency") {
        if (replacement) throw new SettlementFreezeError("Emergency rollback target changed. Lease retained.");
        if (outcome !== "succeeded") {
          const terminal = recorded ? existing : await this.journal.advance(existing, "SETTLED", {
            settlement: { outcome, productionDeploymentId },
          });
          await this.journal.release(terminal);
          return { status: "released_refused", opId: intent.op_id };
        }
      }
      if (!replacement && lease.dispatch?.context.kind === "takeover" &&
          lease.dispatch.context.shell_version !== params.rollbackTargetShellVersion) {
        throw new SettlementFreezeError("Rollback version changed. Lease retained.");
      }
    }
    if (completedRollback && params.targetAuthorization !== undefined) {
      throw new SettlementFreezeError("Completed rollback needs no replacement. Lease retained.");
    }
    // Check witnessed editions before the reconciliation lock. Reconciliation only finishes
    // existing decisions. Check caller minimums after the activation gate so a primary
    // outage can still report blocked_pending_primary_activation for a late COMMIT.
    if (!completedRollback) {
      checkRollbackMinimums(params.rollbackTargetShellVersion, await this.ledger.reconstruct());
    }

    // A terminal job proves the previous outcome only. A replacement needs its
    // own signed choice, bound to the deployment live after that job.
    const source = priorSettlement.outcome === "succeeded" ? intent.target_deployment_id : intent.prev_deployment_id;
    const choice = replacement || (renewal && !completedRollback)
      ? await this.authorizeTarget(lease, params, source) : undefined;
    const target = choice?.target ?? params.rollbackTargetDeploymentId;
    const version = choice?.version ?? params.rollbackTargetShellVersion;
    const baseline = intent.action === "ROLLBACK"
      ? () => this.checkRollbackBaseline(params.newToken, source, priorSettlement.lastAliasRequest) : undefined;
    if (choice) await baseline?.();
    this.checkTargetExpiry(choice?.expires);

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
          token_id: tokenLabel(params.newTokenId, params.newToken),
        };
        await writeLease(this.leaseStore, SHELL_LEASE_KEY, updated, etag);
        return {
          status: "blocked_pending_primary_activation",
          opId: intent.op_id,
          drivenCommits: reconciled.drivenCommits,
        };
      }
    }

    // The prior owner may have lost the POST response or stopped before release.
    if (completedRollback) {
      if (state.epoch < intent.expected_epoch || state.witnessedSeq !== state.logASeq) {
        throw new SettlementFreezeError("Rollback epoch not witnessed. Lease retained.");
      }
      if (lease.dispatch?.context.kind === "takeover") {
        checkRollbackMinimums(lease.dispatch.context.shell_version, state, params.activeEditionMinShellVersions);
      }
      const phase = lease.dispatch?.phase;
      const terminal = phase && phase !== "SETTLED"
        ? await this.journal.advance(existing, "SETTLED", {
          settlement: { outcome: priorSettlement.outcome, productionDeploymentId: priorSettlement.productionDeploymentId },
        }) : existing;
      if (params.primaryDbRecovered && params.primary) {
        await this.assertCurrentLease(terminal.etag);
        await params.primary.revertEditionPointersBeforeShellRollback(intent.expected_epoch);
      }
      return {
        ...await this.releaseRollback(terminal, params, intent.expected_epoch),
        status: "rolled_back", opId: intent.op_id, newEpoch: intent.expected_epoch,
        productionDeploymentId: intent.target_deployment_id,
      };
    }

    // Step 4: Check the reconciled editions and the caller's active set.
    checkRollbackMinimums(version, state, params.activeEditionMinShellVersions);

    // Step 5: If no decision exists yet, seal ABORT with ref_seq (if PROPOSE exists) OR ref_intent_id (pre-PROPOSE!)
    const ledger: RecoveryLedger = this.ledger;
    let unsealed = false;
    let newEpoch = Math.max(intent.expected_epoch + 1, state.epoch);
    if (!decObj && !sequenced && !hasCommit) {
      const existingProp = await ledger.findProposalForOp(intent.op_id);
      if (existingProp) newEpoch = Math.max(newEpoch, existingProp.epoch + 1);
      const request = {
        epoch: intent.expected_epoch,
        op_id: intent.op_id,
        ref_seq: existingProp ? existingProp.seq : undefined,
        ref_intent_id: existingProp ? undefined : intent.intent_id,
      };
      if (typeof ledger.tryAbortGrant === "function" && typeof ledger.getDecisionOutcome === "function") {
        const abort = await ledger.tryAbortGrant(request);
        unsealed = !abort.sealed;
        newEpoch = Math.max(newEpoch, abort.sealed ? abort.entry.epoch : abort.epoch);
      } else {
        await ledger.abortGrant(request);
      }
    }

    // Step 6: Keep the grant identity recoverable until the witnessed epoch
    // has closed the race with any delayed COMMIT at its original epoch.
    const preRollbackInfo = baseline ? await baseline()
      : structuredClone(await this.vercel.getSettlementInfo(this.projectId, params.newToken));
    const prevLive = preRollbackInfo.productionDeploymentId ?? intent.target_deployment_id;
    const rollbackIntent: ShellMutationIntent = {
      intent_id: choice?.intentId ?? `rb-${intent.intent_id}-${newEpoch}`,
      op_id: `rb-op-${intent.op_id}`,
      publication_rev: intent.publication_rev + 1,
      expected_epoch: newEpoch,
      action: "ROLLBACK",
      prev_deployment_id: prevLive,
      target_deployment_id: target,
      prev_last_alias_request: preRollbackInfo.lastAliasRequest,
      started_at: this.now().toISOString(),
    };

    const nextLease: ExternalShellLease = {
      lease_generation: choice?.generation ?? lease.lease_generation + 1,
      holder_id: params.newHolderId,
      token_id: tokenLabel(params.newTokenId, params.newToken),
      acquired_at: this.now().toISOString(),
      expires_at: new Date(this.now().getTime() + 5 * 60 * 1000).toISOString(),
      intent: rollbackIntent,
    };
    this.checkTargetExpiry(choice?.expires);
    const claim = await writeLease(this.leaseStore, SHELL_LEASE_KEY, {
      ...nextLease, intent, dispatch: intent.action === "ROLLBACK" ? lease.dispatch : undefined,
    }, etag);

    const epoch_op_id = `epoch-inc-${newEpoch}-${intent.intent_id}`;
    const epoch_seq = await this.witnessRollbackEpoch(newEpoch, epoch_op_id, choice?.primaryAvailable ?? params.primaryDbRecovered);

    if (unsealed) {
      const prior = await ledger.findSequencedDecisionForOp(intent.op_id);
      const outcome = await ledger.getDecisionOutcome!(intent.op_id);
      if (prior?.kind === "COMMIT" || ("decision" in outcome && outcome.decision.record.decision === "COMMIT")) {
        // Retry through the normal COMMIT / primary activation gate with the original intent.
        throw new SettlementFreezeError("COMMIT raced the epoch fence. Original lease retained.");
      }
    }

    // A reinstatement can commit before the epoch is witnessed. Keep the original
    // intent until the target is compatible with the witnessed editions.
    checkRollbackMinimums(version, await this.ledger.reconstruct(), params.activeEditionMinShellVersions);

    // A failed promotion can leave the requested previous deployment live.
    // Preserve the original identity for recovery because there is no new POST.
    const unchanged = intent.action === "PROMOTE" && priorSettlement.outcome !== "succeeded" &&
      priorSettlement.productionDeploymentId === intent.prev_deployment_id &&
      target === intent.prev_deployment_id;
    const finalLease: ExternalShellLease = unchanged ? { ...nextLease, intent } : {
      ...nextLease,
      dispatch: {
        project_id: this.projectId, phase: "EPOCH_WITNESSED", epoch_seq, refusals: [],
        context: { kind: "takeover", source_op_id: intent.op_id, epoch_op_id, shell_version: version },
      },
    };
    const stored = await writeLease(this.leaseStore, SHELL_LEASE_KEY, ExternalShellLeaseSchema.parse(finalLease), claim.etag);
    return this.finishRollback(params, { lease: finalLease, etag: stored.etag }, newEpoch, intent.op_id, {
      baseline: () => this.checkRollbackBaseline(
        params.newToken, preRollbackInfo.productionDeploymentId, preRollbackInfo.lastAliasRequest,
      ),
      checkExpiry: () => this.checkTargetExpiry(choice?.expires),
    });
  }

  private async witnessRollbackEpoch(newEpoch: number, epochOpId: string, primaryDbRecovered: boolean) {
    const request = { epoch: newEpoch, op_id: epochOpId };
    const epochRes = primaryDbRecovered === false
      ? await this.ledger.recordOfflineRollbackEpoch({ ...request, primaryDbRecovered })
      : await this.ledger.recordRestriction({
        ...request, op_type: "EPOCH_INCREMENT",
        payload: { new_epoch: newEpoch, reason: "emergency_rollback" },
      });
    if (!epochRes.witnessed) {
      throw new SettlementFreezeError(
        `EPOCH_INCREMENT to ${newEpoch} was NOT confirmed by Witness B; aborting rollback.`,
      );
    }
    return epochRes.entry.seq;
  }

  private async releaseRollback(held: Held, params: Recovery, epoch: number) {
    const pending = !params.primaryDbRecovered || !params.primary;
    await this.journal.release(held, pending ? epoch : undefined);
    return pending ? { pointersPending: true as const } : {};
  }

  private async finishRollback(
    params: Recovery, held: Held, newEpoch: number, opId: string,
    checks: { baseline: () => Promise<VercelProjectSettlementInfo>; checkExpiry: () => void },
  ) {
    const { intent, dispatch } = held.lease;
    const version = dispatch?.context.kind === "takeover" || dispatch?.context.kind === "emergency"
      ? dispatch.context.shell_version : params.rollbackTargetShellVersion;
    try {
      if (dispatch?.context.kind === "emergency") {
        await checks.baseline();
        await this.assertCurrentLease(held.etag);
        checks.checkExpiry();
        held = await this.journal.advance(held, "EPOCH_PENDING");
        const epoch_seq = await this.witnessRollbackEpoch(newEpoch, dispatch.context.epoch_op_id, params.primaryDbRecovered);
        held = await this.journal.advance(held, "EPOCH_WITNESSED", { epoch_seq });
      }

      // Step 7: Revalidate before changing pointers, then again before every POST.
      const checkBeforeMutation = async (sending = false) => {
        // The dispatch CAS fences ownership on sends, so finish all
        // provider and lease reads before the final compatibility snapshot.
        await checks.baseline();
        if (sending) await this.assertCurrentLease(held.etag);
        checks.checkExpiry();
        checkRollbackMinimums(
          version, await this.ledger.reconstruct(), params.activeEditionMinShellVersions,
          dispatch?.context.kind === "emergency" ? "emergency" : "takeover",
        );
        if (!sending) await this.assertCurrentLease(held.etag);
        checks.checkExpiry();
      };
      await checkBeforeMutation();
      if (params.primaryDbRecovered && params.primary) {
        await params.primary.revertEditionPointersBeforeShellRollback(newEpoch);
      }

      // A retained promotion intent means the previous deployment was already live.
      if (intent.action === "PROMOTE") {
        const confirmed = await this.waitForPositiveSettlement({ intent, token: params.newToken, maxPolls: 1 });
        if (confirmed.outcome === "succeeded" || confirmed.productionDeploymentId !== intent.prev_deployment_id) {
          throw new SettlementFreezeError("Previous deployment no longer confirmed. Lease retained.");
        }
        return {
          ...await this.releaseRollback(held, params, newEpoch),
          status: "rolled_back" as const, opId, newEpoch, productionDeploymentId: intent.prev_deployment_id,
        };
      }

      // Step 8: Only a definite conflict permits a new dispatch attempt.
      await this.executeProviderMutationWith409Backoff({
        action: "ROLLBACK", targetDeploymentId: intent.target_deployment_id,
        token: params.newToken, retryBackoffMs: params.retryBackoffMs,
        beforeSend: async () => {
          await checkBeforeMutation(true);
          if (dispatch) held = await this.journal.advance(held, "DISPATCHING");
        },
        onRefused: dispatch && (async status => {
          const refusals = [...held.lease.dispatch!.refusals, status].slice(0, 16);
          held = await this.journal.advance(held, "REJECTED", { refusals });
        }),
      });
    } catch (error) {
      if (emergencyReleaseStatus(held) === "released_unsent") {
        try {
          await this.journal.endIdleEmergency(held);
        } catch (releaseError) {
          // A newer phase or owner now holds the fence. Never retry with its ETag.
          if (!(releaseError instanceof PreconditionFailedError)) throw releaseError;
        }
      }
      throw error;
    }
    if (dispatch) held = await this.journal.advance(held, "ACCEPTED");
    const settled = await this.waitForPositiveSettlement({
      intent, token: params.newToken, pollIntervalMs: params.pollIntervalMs,
    });
    if (settled.outcome !== "succeeded" || settled.productionDeploymentId !== intent.target_deployment_id) {
      throw new SettlementFreezeError(
        `Vercel rollback did not succeed (outcome=${settled.outcome}, live=${settled.productionDeploymentId}). Lease retained.`,
      );
    }

    // Step 9: Release only after a correlated, successful settlement on the target.
    if (dispatch) {
      held = await this.journal.advance(held, "SETTLED", {
        settlement: { outcome: settled.outcome, productionDeploymentId: settled.productionDeploymentId },
      });
    }
    return {
      ...await this.releaseRollback(held, params, newEpoch),
      status: "rolled_back" as const, opId, newEpoch, productionDeploymentId: settled.productionDeploymentId,
    };
  }

  /** Separate from takeover. A signed authorization consumes exactly one lease generation. */
  async standaloneEmergencyRollback(params: Omit<Recovery, "newHolderId" | "newTokenId" | "newToken"> & {
    authorization: EmergencyRollbackAuthorization;
    holderId: string;
    tokenId: string;
    token: string;
  }) {
    params = { ...params, activeEditionMinShellVersions: [...params.activeEditionMinShellVersions] };
    const parsed = EmergencyRollbackAuthorizationSchema.safeParse(params.authorization);
    if (!parsed.success) throw new PublicationRejectedError("Invalid emergency authorization");
    const auth = Object.freeze(parsed.data);
    if (auth.primary_available !== params.primaryDbRecovered || (params.primaryDbRecovered && !params.primary) ||
        auth.project_id !== this.projectId ||
        auth.target_deployment_id !== params.rollbackTargetDeploymentId ||
        auth.target_shell_version !== params.rollbackTargetShellVersion || !validShellVersion(auth.target_shell_version) ||
        Date.parse(auth.expires_at) <= this.now().getTime() ||
        (await this.options.verifyEmergencyAuthorization?.(auth)) !== true) {
      throw new PublicationRejectedError("Missing, expired or mismatched emergency authorization");
    }
    if (params.primaryDbRecovered) await this.journal.reconcilePointers(params.primary);
    const slot = this.journal.vacancy(await this.journal.snapshot());
    if (auth.lease_generation !== slot.generation + 1) {
      throw new PublicationRejectedError("Emergency authorization has a mismatched lease generation");
    }
    const checkBaseline = async (state: ReconstructedLedgerState, allowPending: boolean) => {
      if (state.epoch !== auth.expected_epoch || (!allowPending && state.logASeq !== state.witnessedSeq) ||
          state.orphanedDecisions.size || state.pendingLogACommits.size) {
        throw new SettlementFreezeError("Emergency ledger baseline is not confirmed");
      }
      checkRollbackMinimums(auth.target_shell_version, state, params.activeEditionMinShellVersions, "emergency");
      if (params.primaryDbRecovered) {
        // A previous rollback can remove the primary pointer while its edition remains in Log A.
        for (const { approval_id, release_epoch } of state.editions.values()) {
          if (release_epoch >= state.epoch && approval_id && !await params.primary?.isPointerActivatedAndApprovalConsumed(approval_id)) {
            throw new SettlementFreezeError("Primary activation unconfirmed");
          }
        }
      }
      const info = await this.vercel.getSettlementInfo(this.projectId, params.token);
      if (info.productionDeploymentId !== auth.source_deployment_id ||
          (info.lastAliasRequest && !["succeeded", "failed", "skipped"].includes(info.lastAliasRequest.jobStatus ?? ""))) {
        throw new SettlementFreezeError("Emergency baseline is not confirmed");
      }
      return info;
    };
    const state = await this.ledger.reconstruct();
    const pendingEpoch = slot.generation > 0 && state.pendingEpoch && state.epoch === auth.expected_epoch;
    let info = await checkBaseline(state, pendingEpoch);
    if (pendingEpoch) {
      // A retry can finish witnessing the prior epoch after verifying its authorization and baseline.
      if (Date.parse(auth.expires_at) <= this.now().getTime()) {
        throw new PublicationRejectedError("Emergency authorization expired");
      }
      await this.ledger.reconcilePendingDecisions(auth.expected_epoch);
      const confirmed = await this.ledger.reconstruct();
      if (confirmed.logASeq !== state.logASeq) throw new SettlementFreezeError("Emergency ledger baseline changed");
      info = await checkBaseline(confirmed, false);
    }
    const hash = sha256Hex(canonicalJson(auth));
    const op = `emergency-${hash}`;
    const acquired = this.now();
    if (Date.parse(auth.expires_at) <= acquired.getTime()) {
      throw new PublicationRejectedError("Emergency authorization expired");
    }
    const held = await this.journal.acquire(slot, {
      holderId: params.holderId, tokenId: tokenLabel(params.tokenId, params.token),
    }, {
      intent_id: op, op_id: op, action: "ROLLBACK", publication_rev: 0, expected_epoch: state.epoch + 1,
      target_deployment_id: auth.target_deployment_id, prev_deployment_id: auth.source_deployment_id,
      prev_last_alias_request: info.lastAliasRequest, started_at: acquired.toISOString(),
    }, {
      kind: "emergency", authorization_hash: hash, expires_at: auth.expires_at, source_op_id: op,
      epoch_op_id: `epoch-inc-${op}`, shell_version: auth.target_shell_version,
    });
    const baseline = async () => {
      const current = await this.vercel.getSettlementInfo(this.projectId, params.token);
      if (current.productionDeploymentId !== auth.source_deployment_id ||
          canonicalJson(current.lastAliasRequest) !== canonicalJson(held.lease.intent.prev_last_alias_request)) {
        throw new SettlementFreezeError("Emergency baseline changed");
      }
      return current;
    };
    const checkExpiry = () => {
      if (Date.parse(auth.expires_at) <= this.now().getTime()) {
        throw new PublicationRejectedError("Emergency authorization expired");
      }
    };
    return this.finishRollback({
      ...params, newHolderId: params.holderId, newTokenId: params.tokenId, newToken: params.token,
    }, held, held.lease.intent.expected_epoch, op, { baseline, checkExpiry });
  }
}
