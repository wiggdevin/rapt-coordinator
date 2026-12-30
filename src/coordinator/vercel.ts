import {
  ExternalShellLease,
  ExternalShellLeaseSchema,
  ShellMutationIntent,
  VercelAliasRequest,
  VercelAliasRequestSchema,
} from "../contract/jan-v1-contract.js";
import { ConditionalObjectStore, TwoPhaseLedger } from "../ledger/wal.js";

export const SHELL_LEASE_KEY = "locks/shell-mutation.json";
export const VERCEL_STALE_JOB_MS = 3 * 60 * 1000; // Vercel marks unfinished alias jobs stale after 3 minutes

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

export interface VercelProjectSettlementInfo {
  productionDeploymentId: string | null;
  lastAliasRequest: VercelAliasRequest | null;
}

export interface VercelApiClient {
  /** POST /v10/projects/{projectId}/promote/{deploymentId} — accepts 201 or 202. */
  promote(projectId: string, deploymentId: string, token: string): Promise<{ status: 201 | 202 }>;
  /** POST /v1/projects/{projectId}/rollback/{deploymentId} — may return 409 while alias request active. */
  rollback(projectId: string, deploymentId: string, token: string): Promise<{ status: number }>;
  /** GET /v9/projects/{projectId}?rollbackInfo=true — REQUIRED query param for lastAliasRequest. */
  getSettlementInfo(projectId: string, token: string): Promise<VercelProjectSettlementInfo>;
}

/** Real HTTP implementation targeting exact documented Vercel REST endpoints. */
export class HttpVercelApiClient implements VercelApiClient {
  constructor(private readonly baseUrl = "https://api.vercel.com") {}

  private authHeaders(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
  }

  private checkAuthError(status: number, body: string): void {
    if (status === 401 || status === 403) {
      throw new RevokedTokenError(status, `Vercel rejected token (${status}): ${body.slice(0, 200)}`);
    }
  }

  async promote(projectId: string, deploymentId: string, token: string): Promise<{ status: 201 | 202 }> {
    const res = await fetch(
      `${this.baseUrl}/v10/projects/${encodeURIComponent(projectId)}/promote/${encodeURIComponent(deploymentId)}`,
      { method: "POST", headers: this.authHeaders(token) },
    );
    const body = await res.text();
    this.checkAuthError(res.status, body);
    if (res.status !== 201 && res.status !== 202) {
      throw new Error(`Vercel promote failed (${res.status}): ${body.slice(0, 200)}`);
    }
    return { status: res.status as 201 | 202 };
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
    const lastAliasRequest = json.lastAliasRequest
      ? VercelAliasRequestSchema.parse(json.lastAliasRequest)
      : null;
    return {
      productionDeploymentId: json.targets?.production?.id ?? null,
      lastAliasRequest,
    };
  }
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export interface SettlementResult {
  settled: boolean;
  outcome: "succeeded" | "failed" | "skipped";
  productionDeploymentId: string | null;
}

/**
 * Serialized Vercel Shell Promotion & Emergency Takeover Coordinator (Target Architecture v2.7).
 * Enforces:
 * 1. Exact Vercel APIs (POST /v10/.../promote, POST /v1/.../rollback, GET /v9/projects/{id}?rollbackInfo=true).
 * 2. Positive terminal settlement (never treating 409 absence or 3-min staleness as settled).
 * 3. Global §2.2 Log-A COMMIT irrevocability across normal recovery, takeover & primary-DB-down bypass.
 * 4. Pre-PROPOSE ABORT(op_id, ref_intent_id) via atomic decisions/<op_id>.json mutex.
 */
export class SerializedShellCoordinator {
  constructor(
    private readonly projectId: string,
    private readonly vercel: VercelApiClient,
    private readonly leaseStore: ConditionalObjectStore,
    private readonly ledger: TwoPhaseLedger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async acquireLease(params: {
    holderId: string;
    tokenId: string;
    intent: ShellMutationIntent;
    ttlMs?: number;
  }): Promise<{ lease: ExternalShellLease; etag: string }> {
    const acquired = this.now();
    const lease: ExternalShellLease = ExternalShellLeaseSchema.parse({
      lease_generation: 1,
      holder_id: params.holderId,
      token_id: params.tokenId,
      acquired_at: acquired.toISOString(),
      expires_at: new Date(acquired.getTime() + (params.ttlMs ?? 5 * 60 * 1000)).toISOString(),
      intent: params.intent,
    });
    const stored = await this.leaseStore.putIfAbsent(SHELL_LEASE_KEY, JSON.stringify(lease));
    return { lease, etag: stored.etag };
  }

  async readLease(): Promise<{ lease: ExternalShellLease; etag: string } | null> {
    const stored = await this.leaseStore.get(SHELL_LEASE_KEY);
    if (!stored) return null;
    return {
      lease: ExternalShellLeaseSchema.parse(JSON.parse(stored.body)),
      etag: stored.etag,
    };
  }

  /**
   * Correlates Vercel lastAliasRequest against persisted baseline and requires positive terminal confirmation.
   * Throws SettlementFreezeError (retaining locks!) if the job goes stale (>3 min) or remains ambiguous.
   */
  async waitForPositiveSettlement(params: {
    intent: ShellMutationIntent;
    token: string;
    maxPolls?: number;
    pollIntervalMs?: number;
  }): Promise<SettlementResult> {
    const maxPolls = params.maxPolls ?? 10;
    const pollIntervalMs = params.pollIntervalMs ?? 0;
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

      const elapsedMs = this.now().getTime() - startedMs;
      if (elapsedMs >= VERCEL_STALE_JOB_MS) {
        throw new SettlementFreezeError(
          `Vercel alias job for intent ${params.intent.intent_id} reached 3-min stale threshold without positive terminal settlement. Locks retained — manual human Vercel console verification required.`,
        );
      }

      if (pollIntervalMs > 0 && attempt + 1 < maxPolls) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    }

    throw new SettlementFreezeError(
      `Vercel alias job for intent ${params.intent.intent_id} did not reach positive terminal settlement within ${maxPolls} polls. Locks retained.`,
    );
  }

  /** Executes POST /v1/projects/{id}/rollback/{target} with 409 backoff while an earlier alias drains. */
  async executeRollbackWithBackoff(params: {
    targetDeploymentId: string;
    token: string;
    maxRetries?: number;
  }): Promise<void> {
    const maxRetries = params.maxRetries ?? 5;
    for (let i = 0; i < maxRetries; i++) {
      const res = await this.vercel.rollback(this.projectId, params.targetDeploymentId, params.token);
      if (res.status >= 200 && res.status < 300) {
        return;
      }
      if (res.status === 409) {
        continue; // Alias update still draining; retry
      }
      throw new Error(`Vercel rollback rejected (${res.status})`);
    }
    throw new SettlementFreezeError(
      `Vercel rollback to ${params.targetDeploymentId} repeatedly returned 409. Locks retained.`,
    );
  }

  /**
   * Global §2.2 + §2.4 Takeover & Primary-DB-Down Emergency Rollback Gate.
   *
   * 1. Caller MUST have already revoked the old token & minted `newToken` / `newTokenId`.
   * 2. Positively settles any prior Vercel intent first.
   * 3. Checks `decisions/<op_id>.json` in Log A:
   *    - If COMMIT exists -> BLOCKS rollback and BLOCKS lease release, drives Witness B forward,
   *      and returns `blocked_pending_primary_activation` until primary DB activates pointer + approval!
   *    - If NO COMMIT exists -> atomically seals `decisions/<op_id>.json = ABORT` (using `ref_seq` if
   *      PROPOSE exists, OR `ref_intent_id` for pre-PROPOSE crash!), appends dual-witnessed ABORT,
   *      verifies `min_shell_version`, increments epoch, rolls back to `rollbackTargetDeploymentId`,
   *      and releases the external lease.
   */
  async recoverOrEmergencyRollback(params: {
    newHolderId: string;
    newTokenId: string;
    newToken: string;
    rollbackTargetDeploymentId: string;
    rollbackTargetShellVersion: string;
    primaryDbRecovered: boolean;
    activeEditionMinShellVersions: string[];
  }): Promise<
    | { status: "blocked_pending_primary_activation"; opId: string; drivenToWitness: string[] }
    | { status: "rolled_back"; opId: string; newEpoch: number; productionDeploymentId: string | null }
  > {
    const existing = await this.readLease();
    if (!existing) {
      throw new Error("No active external shell lease found to recover");
    }

    const { lease, etag } = existing;
    const { intent } = lease;

    // Step 1: Positively settle prior provider intent before mutating anything
    await this.waitForPositiveSettlement({ intent, token: params.newToken });

    // Step 2: MANDATORY §2.2 Global Gate — inspect atomic decision mutex for intent.op_id
    const decision = await this.ledger.getDecision(intent.op_id);
    if (decision && decision.decision === "COMMIT") {
      const driven = await this.ledger.drivePendingCommitsToWitness();
      if (!params.primaryDbRecovered) {
        // Retain external lease (update holder metadata via If-Match, NEVER release or roll back!)
        const updated: ExternalShellLease = {
          ...lease,
          lease_generation: lease.lease_generation + 1,
          holder_id: params.newHolderId,
          token_id: params.newTokenId,
        };
        await this.leaseStore.putIfMatch(SHELL_LEASE_KEY, JSON.stringify(updated), etag);
        return {
          status: "blocked_pending_primary_activation",
          opId: intent.op_id,
          drivenToWitness: driven,
        };
      }
    }

    // Step 3: Verify shell compatibility envelope (rollback target MUST satisfy every active edition)
    for (const minVer of params.activeEditionMinShellVersions) {
      if (compareSemver(params.rollbackTargetShellVersion, minVer) < 0) {
        throw new IncompatibleShellError(
          `Target shell ${params.rollbackTargetShellVersion} is older than required min_shell_version ${minVer}`,
        );
      }
    }

    // Step 4: If no COMMIT existed, atomically seal ABORT (handles BOTH post-PROPOSE and pre-PROPOSE!)
    if (!decision) {
      await this.ledger.abortGrant({
        epoch: intent.expected_epoch,
        op_id: intent.op_id,
        ref_intent_id: intent.intent_id,
      });
    }

    // Step 5: Replace lease generation via If-Match + append fenced EPOCH_INCREMENT
    const newEpoch = intent.expected_epoch + 1;
    const preRollbackInfo = await this.vercel.getSettlementInfo(this.projectId, params.newToken);
    const rollbackIntent: ShellMutationIntent = {
      intent_id: `rb-${intent.intent_id}-${newEpoch}`,
      op_id: `rb-op-${intent.op_id}`,
      publication_rev: intent.publication_rev + 1,
      expected_epoch: newEpoch,
      action: "ROLLBACK",
      prev_deployment_id: preRollbackInfo.productionDeploymentId ?? intent.target_deployment_id,
      target_deployment_id: params.rollbackTargetDeploymentId,
      prev_last_alias_request: preRollbackInfo.lastAliasRequest,
      started_at: this.now().toISOString(),
    };

    const nextLease: ExternalShellLease = {
      lease_generation: lease.lease_generation + 1,
      holder_id: params.newHolderId,
      token_id: params.newTokenId,
      acquired_at: this.now().toISOString(),
      expires_at: new Date(this.now().getTime() + 5 * 60 * 1000).toISOString(),
      intent: rollbackIntent,
    };
    const updatedStored = await this.leaseStore.putIfMatch(SHELL_LEASE_KEY, JSON.stringify(nextLease), etag);

    await this.ledger.recordRestriction({
      epoch: newEpoch,
      op_id: `epoch-inc-${newEpoch}-${intent.intent_id}`,
      op_type: "EPOCH_INCREMENT",
      payload: { new_epoch: newEpoch, reason: "emergency_rollback" },
    });

    // Step 6: Execute Vercel Instant Rollback (POST /v1) with 409 backoff + positive settlement
    await this.executeRollbackWithBackoff({
      targetDeploymentId: params.rollbackTargetDeploymentId,
      token: params.newToken,
    });
    const settled = await this.waitForPositiveSettlement({
      intent: rollbackIntent,
      token: params.newToken,
    });

    // Step 7: Release external lease only after positive settlement
    await this.leaseStore.deleteIfMatch(SHELL_LEASE_KEY, updatedStored.etag);
    return {
      status: "rolled_back",
      opId: intent.op_id,
      newEpoch,
      productionDeploymentId: settled.productionDeploymentId,
    };
  }
}
