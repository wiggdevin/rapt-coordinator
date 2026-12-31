import { z } from "zod";
import { ExternalShellLeaseSchema, type ExternalShellLease, type ShellMutationIntent } from "../contract/jan-v1-contract.js";
import { writeLease, releasedGeneration, releaseLease } from "../ledger/lease.js";
import { PreconditionFailedError, type ConditionalObjectStore, type StoredObject } from "../ledger/wal.js";

export const SHELL_LEASE_KEY = "locks/shell-mutation.json";
export type Held = { lease: ExternalShellLease; etag: string };
export type Dispatch = NonNullable<ExternalShellLease["dispatch"]>;
type Phase = Dispatch["phase"];
type Owner = { holderId: string; tokenId: string; ttlMs?: number };
type Vacancy = { generation: number; etag?: string };

// Only the shell lock has a deferred pointer obligation. Other lease readers
// must reject this marker until the primary has reconciled the epoch.
const pendingMarker = z.object({
  state: z.literal("released"), generation: z.number().int().safe().positive(), nonce: z.string().regex(/\S/),
  pointers_pending_epoch: z.number().int().safe().positive(),
}).strict();

function pendingPointers(stored: StoredObject) {
  try {
    return pendingMarker.safeParse(JSON.parse(stored.body)).data;
  } catch {
    return undefined; // releasedGeneration validates malformed markers.
  }
}

export function emergencyReleaseStatus({ lease: { dispatch } }: Held) {
  if (dispatch?.context.kind !== "emergency") return;
  if (dispatch.phase === "REJECTED") return "released_refused" as const;
  if (["PREPARED", "EPOCH_PENDING", "EPOCH_WITNESSED"].includes(dispatch.phase)) return "released_unsent" as const;
}

const successors: Record<Phase, Phase[]> = {
  PREPARED: ["EPOCH_PENDING", "DISPATCHING", "CANCELLING"],
  EPOCH_PENDING: ["EPOCH_WITNESSED"],
  EPOCH_WITNESSED: ["DISPATCHING"],
  DISPATCHING: ["REJECTED", "ACCEPTED", "SETTLED"],
  REJECTED: ["DISPATCHING", "CANCELLING"],
  ACCEPTED: ["SETTLED"],
  SETTLED: [], CANCELLING: [],
};

/** Each ETag identifies one generation, phase and random write nonce. Never refresh it on conflict. */
export class ShellJournal {
  constructor(
    private readonly store: ConditionalObjectStore,
    private readonly project: string,
    private readonly now: () => Date,
  ) {}

  async read(): Promise<Held | null> {
    const stored = await this.store.get(SHELL_LEASE_KEY);
    if (!stored || pendingPointers(stored) || releasedGeneration(stored.body) !== null) return null;
    const lease = ExternalShellLeaseSchema.parse(JSON.parse(stored.body));
    if (lease.dispatch && lease.dispatch.project_id !== this.project) {
      throw new PreconditionFailedError("Lease belongs to another project");
    }
    return { lease, etag: stored.etag };
  }

  snapshot() {
    return this.store.get(SHELL_LEASE_KEY);
  }

  vacancy(prior: StoredObject | null): Vacancy {
    if (prior && pendingPointers(prior)) throw new PreconditionFailedError("Primary pointer reconciliation required");
    const generation = prior ? releasedGeneration(prior.body) : 0;
    if (generation === null) throw new PreconditionFailedError("Shell lease held");
    return { generation, etag: prior?.etag };
  }

  async reconcilePointers(primary?: { revertEditionPointersBeforeShellRollback(epoch: number): Promise<void> }) {
    const stored = await this.snapshot();
    if (!stored) return;
    const marker = pendingPointers(stored);
    if (!marker) return;
    if (!primary) throw new PreconditionFailedError("Primary pointer reconciliation required");
    await primary.revertEditionPointersBeforeShellRollback(marker.pointers_pending_epoch);
    await releaseLease(this.store, SHELL_LEASE_KEY, marker.generation, stored.etag);
  }

  private async save(value: ExternalShellLease, etag?: string): Promise<Held> {
    const { data: lease } = ExternalShellLeaseSchema.safeParse(value);
    if (!lease) throw new PreconditionFailedError("Invalid lease or dispatch evidence");
    const stored = await writeLease(this.store, SHELL_LEASE_KEY, lease, etag);
    return { lease, etag: stored.etag };
  }

  private owner(owner: Owner, previous: number) {
    const time = this.now();
    return {
      holder_id: owner.holderId, token_id: owner.tokenId, lease_generation: previous + 1,
      acquired_at: time.toISOString(), expires_at: new Date(time.getTime() + (owner.ttlMs ?? 300_000)).toISOString(),
    };
  }

  private prepared(context: Dispatch["context"]): Dispatch {
    return { project_id: this.project, context, phase: "PREPARED", refusals: [] };
  }

  acquire(slot: Vacancy, owner: Owner, intent: ShellMutationIntent, context?: Dispatch["context"]) {
    const dispatch = context && this.prepared(context);
    return this.save({ ...this.owner(owner, slot.generation), intent, dispatch }, slot.etag);
  }

  claim(held: Held, owner: Owner) {
    return this.save({ ...held.lease, ...this.owner(owner, held.lease.lease_generation) }, held.etag);
  }

  rollback(held: Held, intent: ShellMutationIntent, context: Dispatch["context"], owner?: Owner) {
    if (intent.action !== "ROLLBACK" || context.kind === "publication") {
      throw new PreconditionFailedError("Rollback intent and context required");
    }
    if (held.lease.dispatch && held.lease.dispatch.phase !== "SETTLED") {
      throw new PreconditionFailedError("Previous request not settled");
    }
    return this.save({
      ...held.lease, ...(owner && this.owner(owner, held.lease.lease_generation)),
      intent, dispatch: this.prepared(context),
    }, held.etag);
  }

  advance(held: Held, phase: Phase, evidence: Partial<Pick<Dispatch, "refusals" | "settlement" | "epoch_seq">> = {}) {
    const current = held.lease.dispatch;
    if (!current || !successors[current.phase].includes(phase) ||
        (current.phase === "PREPARED" && phase === "DISPATCHING" && "epoch_op_id" in current.context)) {
      throw new PreconditionFailedError("Invalid dispatch transition");
    }
    const dispatch = { ...current, ...evidence, phase };
    if ((current.epoch_seq !== undefined && dispatch.epoch_seq !== current.epoch_seq) ||
        current.refusals.some((code, i) => dispatch.refusals?.[i] !== code)) {
      throw new PreconditionFailedError("Cannot rewrite dispatch evidence");
    }
    return this.save({ ...held.lease, dispatch }, held.etag);
  }

  endIdleEmergency(held: Held) {
    if (!emergencyReleaseStatus(held)) throw new PreconditionFailedError("Emergency request may be in flight");
    return releaseLease(this.store, SHELL_LEASE_KEY, held.lease.lease_generation, held.etag);
  }

  release(held: Held, pointersPendingEpoch?: number) {
    const phase = held.lease.dispatch?.phase;
    if (phase && phase !== "SETTLED" && phase !== "CANCELLING") {
      throw new PreconditionFailedError("Cannot release an unresolved dispatch");
    }
    if (pointersPendingEpoch !== undefined) {
      return writeLease(this.store, SHELL_LEASE_KEY, {
        state: "released", generation: held.lease.lease_generation, pointers_pending_epoch: pointersPendingEpoch,
      }, held.etag);
    }
    return releaseLease(this.store, SHELL_LEASE_KEY, held.lease.lease_generation, held.etag);
  }
}
