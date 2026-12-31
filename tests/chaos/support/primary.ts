import { ApprovalEnvelope, RestrictingOpType } from "../../../src/contract/jan-v1-contract.js";
import { PrimaryPublicationAdapter } from "../../../src/coordinator/vercel.js";
import { PrimaryDurableHook, ReconstructedEdition, ReconstructedLedgerState } from "../../../src/ledger/wal.js";
import { InjectedFault, SimulatedCrash } from "./stores.js";

export interface PrimaryPointer {
  editionId: string;
  bundleSha256: string;
  minShellVersion: string;
  publicationRev: number;
  releaseEpoch: number;
  approvalId?: string;
}

/**
 * In-memory stand-in for the Plane C primary database. It is both the coordinator's
 * PrimaryPublicationAdapter and the ledger's PrimaryDurableHook, so a withdrawal blocks
 * playback as PENDING_DURABLE before Log A is even written.
 */
export class FakePrimaryDb implements PrimaryPublicationAdapter, PrimaryDurableHook {
  alive = true;
  pointers = new Map<string, PrimaryPointer>();
  consumedApprovals = new Set<string>();
  withdrawnEditions = new Set<string>();
  withdrawnCopies = new Set<string>();
  deletedOrders = new Set<string>();
  /** Restrictions marked PENDING_DURABLE but not yet finalized by a witnessed entry. */
  pendingDurable = new Set<string>();
  epoch = 0;
  /** Epochs passed to revertEditionPointersBeforeShellRollback, in call order. */
  revertCalls: number[] = [];
  /** Ordered trace of every call, for ordering assertions (e.g. "pointers before shell"). */
  trace: string[] = [];
  validateCalls = 0;
  /** Optional override: return a result to force it, or undefined to fall through. */
  onValidate:
    | ((approval: ApprovalEnvelope, callIndex: number) => { ok: boolean; reason?: string } | undefined)
    | null = null;
  /** The next n activations crash before anything is written. */
  crashNextActivations = 0;

  private requireAlive(): void {
    if (!this.alive) throw new InjectedFault("primary DB down");
  }

  private note(event: string): void {
    this.trace[this.trace.length] = event;
  }

  private static restrictionKey(opType: RestrictingOpType, payload: Record<string, unknown>): string {
    return `${opType}:${String(payload.edition_id ?? payload.copy_id ?? payload.order_id ?? payload.new_epoch)}`;
  }

  private applyRestriction(opType: RestrictingOpType, payload: Record<string, unknown>): void {
    if (opType === "WITHDRAW_EDITION") this.withdrawnEditions.add(String(payload.edition_id));
    else if (opType === "WITHDRAW_COPY") this.withdrawnCopies.add(String(payload.copy_id));
    else if (opType === "DELETE_ORDER") this.deletedOrders.add(String(payload.order_id));
    else if (opType === "EPOCH_INCREMENT") this.epoch = Math.max(this.epoch, Number(payload.new_epoch));
  }

  async markPendingDurable(opType: RestrictingOpType, payload: Record<string, unknown>): Promise<void> {
    this.requireAlive();
    this.note(`markPendingDurable:${opType}`);
    this.applyRestriction(opType, payload);
    this.pendingDurable.add(FakePrimaryDb.restrictionKey(opType, payload));
  }

  async finalizeRestriction(opType: RestrictingOpType, payload: Record<string, unknown>, _seq: number): Promise<void> {
    this.requireAlive();
    this.note(`finalizeRestriction:${opType}`);
    this.applyRestriction(opType, payload);
    this.pendingDurable.delete(FakePrimaryDb.restrictionKey(opType, payload));
  }

  async validatePreconditions(approval: ApprovalEnvelope): Promise<{ ok: boolean; reason?: string }> {
    this.requireAlive();
    this.validateCalls += 1;
    this.note("validatePreconditions");
    const forced = this.onValidate?.(approval, this.validateCalls);
    if (forced) return forced;
    if (this.withdrawnEditions.has(approval.edition_id)) return { ok: false, reason: "edition_withdrawn" };
    if (this.consumedApprovals.has(approval.approval_id)) return { ok: false, reason: "approval_consumed" };
    return { ok: true };
  }

  async activatePointerAndConsumeApproval(params: {
    editionId: string;
    bundleSha256: string;
    minShellVersion: string;
    publicationRev: number;
    releaseEpoch: number;
    approvalId: string;
  }): Promise<void> {
    this.requireAlive();
    if (this.crashNextActivations > 0) {
      this.crashNextActivations -= 1;
      this.note("activate:crash");
      throw new SimulatedCrash("crash before primary DB activation");
    }
    this.note("activate");
    this.pointers.set(params.editionId, { ...params });
    this.consumedApprovals.add(params.approvalId);
  }

  async isPointerActivatedAndApprovalConsumed(approvalId: string): Promise<boolean> {
    this.requireAlive();
    return (
      this.consumedApprovals.has(approvalId) && [...this.pointers.values()].some((p) => p.approvalId === approvalId)
    );
  }

  async revertEditionPointersBeforeShellRollback(newEpoch: number): Promise<void> {
    this.requireAlive();
    this.note(`revertPointers:${newEpoch}`);
    this.revertCalls[this.revertCalls.length] = newEpoch;
  }

  /** Total loss of the primary database. Every call fails until restoreFrom(). */
  destroy(): void {
    this.alive = false;
    this.pointers = new Map();
    this.consumedApprovals = new Set();
    this.withdrawnEditions = new Set();
    this.withdrawnCopies = new Set();
    this.deletedOrders = new Set();
    this.pendingDurable = new Set();
    this.epoch = 0;
    this.note("destroy");
  }

  /** Rebuild the primary purely from a ledger reconstruction (Baseline Checkpoint + Log A + Witness B). */
  restoreFrom(state: ReconstructedLedgerState): void {
    this.alive = true;
    this.pointers = new Map(
      [...state.editions.values()].map((e: ReconstructedEdition) => [
        e.edition_id,
        {
          editionId: e.edition_id,
          bundleSha256: e.bundle_sha256,
          minShellVersion: e.min_shell_version,
          publicationRev: e.publication_rev,
          releaseEpoch: e.release_epoch,
          approvalId: e.approval_id,
        },
      ]),
    );
    this.consumedApprovals = new Set(state.consumedApprovals);
    this.withdrawnEditions = new Set(state.withdrawnEditions);
    this.withdrawnCopies = new Set(state.withdrawnCopies);
    this.deletedOrders = new Set(state.deletedOrders);
    this.pendingDurable = new Set();
    this.epoch = state.epoch;
    this.note("restore");
  }
}
