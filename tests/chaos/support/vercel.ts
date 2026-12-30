import { VercelAliasRequest } from "../../../src/contract/jan-v1-contract.js";
import {
  RevokedTokenError,
  VercelApiClient,
  VercelProjectSettlementInfo,
} from "../../../src/coordinator/vercel.js";
import { InjectedFault } from "./stores.js";

export type VercelMethod = "promote" | "rollback" | "getSettlementInfo";
export type JobOutcome = "succeeded" | "failed" | "skipped";

export interface VercelCall {
  method: VercelMethod;
  deploymentId?: string;
  /** Label of the token used (never the token value). */
  tokenLabel: string;
  result: string;
}

interface PendingJob {
  type: "promote" | "rollback";
  from: string | null;
  to: string;
  outcome: JobOutcome;
  pollsRemaining: number;
}

/**
 * Programmable stand-in for the three Vercel endpoints the coordinator uses:
 *   POST /v10/projects/{id}/promote/{dpl}, POST /v1/projects/{id}/rollback/{dpl},
 *   GET /v9/projects/{id}?rollbackInfo=true.
 * Alias jobs are asynchronous: a mutation is accepted, stays "in-progress" for a configurable
 * number of settlement polls, then reaches its scripted terminal state.
 */
export class ScriptedVercel implements VercelApiClient {
  productionDeploymentId: string | null;
  lastAliasRequest: VercelAliasRequest | null;
  readonly calls: VercelCall[] = [];

  /** HTTP statuses returned by the next promote calls (e.g. [409, 409, 202]). Empty: 202. */
  promoteStatuses: number[] = [];
  /** HTTP statuses returned by the next rollback calls. Empty: 201. */
  rollbackStatuses: number[] = [];
  /** Terminal state an accepted alias job reaches. */
  jobOutcome: Record<"promote" | "rollback", JobOutcome> = { promote: "succeeded", rollback: "succeeded" };
  /** Settlement polls an accepted job spends "in-progress" before it terminates. */
  settleAfterPolls = 0;
  /** When true, accepted jobs never reach a terminal state (stale job). */
  hangJobs = false;
  /** Called on every getSettlementInfo, e.g. to advance a manual clock per poll. */
  onPoll: (() => void) | null = null;

  private readonly tokens = new Map<string, { label: string; revoked: null | 401 | 403 }>();
  private readonly timeouts: Array<{ method: VercelMethod; remaining: number; applyAnyway: boolean }> = [];
  private pending: PendingJob | null = null;
  private requestClock: number;

  constructor(init: { productionDeploymentId?: string | null; previousDeploymentId?: string | null } = {}) {
    this.productionDeploymentId = init.productionDeploymentId === undefined ? "dpl-A" : init.productionDeploymentId;
    this.requestClock = 1000;
    this.lastAliasRequest = this.productionDeploymentId
      ? {
          fromDeploymentId: init.previousDeploymentId ?? "dpl-0",
          toDeploymentId: this.productionDeploymentId,
          jobStatus: "succeeded",
          requestedAt: this.requestClock,
          type: "promote",
        }
      : null;
  }

  /** Register a token value under a non-secret label used in the call log. */
  addToken(token: string, label = token): this {
    this.tokens.set(token, { label, revoked: null });
    return this;
  }

  /** Revoke a token: every later call with it gets 401, or 403 invalidToken. */
  revokeToken(token: string, status: 401 | 403 = 403): void {
    const t = this.tokens.get(token);
    if (t) t.revoked = status;
    else this.tokens.set(token, { label: "unknown", revoked: status });
  }

  /**
   * The next n calls of `method` time out on the client side. With applyAnyway the provider
   * still accepts and runs the mutation (the "client timed out but the alias moved" race).
   */
  timeoutNext(method: VercelMethod, n = 1, applyAnyway = false): void {
    this.timeouts.push({ method, remaining: n, applyAnyway });
  }

  mutationCalls(): VercelCall[] {
    return this.calls.filter((c) => c.method !== "getSettlementInfo");
  }

  private log(call: VercelCall): void {
    this.calls[this.calls.length] = call;
  }

  private auth(method: VercelMethod, token: string, deploymentId?: string): string {
    const t = this.tokens.get(token);
    const label = t?.label ?? "unregistered";
    if (!t || t.revoked) {
      const status = t?.revoked ?? 403;
      this.log({ method, deploymentId, tokenLabel: label, result: `denied-${status}` });
      throw new RevokedTokenError(status, status === 401 ? "Unauthorized" : "invalidToken");
    }
    return label;
  }

  private takeTimeout(method: VercelMethod): { applyAnyway: boolean } | null {
    const t = this.timeouts.find((x) => x.method === method && x.remaining > 0);
    if (!t) return null;
    t.remaining -= 1;
    return { applyAnyway: t.applyAnyway };
  }

  private accept(type: "promote" | "rollback", deploymentId: string): void {
    this.requestClock += 1000;
    this.pending = {
      type,
      from: this.productionDeploymentId,
      to: deploymentId,
      outcome: this.jobOutcome[type],
      pollsRemaining: this.settleAfterPolls,
    };
    this.lastAliasRequest = {
      fromDeploymentId: this.pending.from,
      toDeploymentId: deploymentId,
      jobStatus: "in-progress",
      requestedAt: this.requestClock,
      type,
    };
    this.advanceJob(false);
  }

  private advanceJob(countPoll: boolean): void {
    const job = this.pending;
    if (!job || this.hangJobs) return;
    if (job.pollsRemaining > 0) {
      if (countPoll) job.pollsRemaining -= 1;
      return;
    }
    if (job.outcome === "succeeded") this.productionDeploymentId = job.to;
    if (this.lastAliasRequest) this.lastAliasRequest = { ...this.lastAliasRequest, jobStatus: job.outcome };
    this.pending = null;
  }

  private async mutate(
    type: "promote" | "rollback",
    deploymentId: string,
    token: string,
    statuses: number[],
    okStatus: number,
  ): Promise<{ status: number }> {
    const label = this.auth(type, token, deploymentId);
    const timeout = this.takeTimeout(type);
    if (timeout) {
      if (timeout.applyAnyway) this.accept(type, deploymentId);
      this.log({
        method: type,
        deploymentId,
        tokenLabel: label,
        result: timeout.applyAnyway ? "timeout-applied" : "timeout",
      });
      throw new InjectedFault(`Vercel ${type} timed out`);
    }
    const status = statuses.length > 0 ? statuses.shift()! : okStatus;
    if (status >= 200 && status < 300) this.accept(type, deploymentId);
    this.log({ method: type, deploymentId, tokenLabel: label, result: String(status) });
    return { status };
  }

  async promote(_projectId: string, deploymentId: string, token: string): Promise<{ status: number }> {
    return this.mutate("promote", deploymentId, token, this.promoteStatuses, 202);
  }

  async rollback(_projectId: string, deploymentId: string, token: string): Promise<{ status: number }> {
    return this.mutate("rollback", deploymentId, token, this.rollbackStatuses, 201);
  }

  async getSettlementInfo(_projectId: string, token: string): Promise<VercelProjectSettlementInfo> {
    const label = this.auth("getSettlementInfo", token);
    if (this.takeTimeout("getSettlementInfo")) {
      this.log({ method: "getSettlementInfo", tokenLabel: label, result: "timeout" });
      throw new InjectedFault("Vercel getSettlementInfo timed out");
    }
    this.onPoll?.();
    this.advanceJob(true);
    this.log({
      method: "getSettlementInfo",
      tokenLabel: label,
      result: this.lastAliasRequest?.jobStatus ?? "none",
    });
    return {
      productionDeploymentId: this.productionDeploymentId,
      lastAliasRequest: this.lastAliasRequest ? { ...this.lastAliasRequest } : null,
    };
  }
}
