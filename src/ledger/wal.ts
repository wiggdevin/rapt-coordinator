import { createHash } from "node:crypto";
import {
  DecisionMutex,
  DecisionMutexSchema,
  DecisionValue,
  GrantingOpType,
  LogAEntry,
  LogAEntrySchema,
  RestrictingOpType,
  WitnessHead,
  WitnessHeadSchema,
} from "../contract/jan-v1-contract.js";

export class PreconditionFailedError extends Error {
  readonly status = 412;
  constructor(message: string) {
    super(message);
    this.name = "PreconditionFailedError";
  }
}

export class RecoveryFailClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoveryFailClosedError";
  }
}

export interface StoredObject {
  body: string;
  etag: string;
}

/**
 * Minimal S3/R2-compatible conditional object store interface.
 * Supports atomic If-None-Match: * creation and If-Match CAS updates.
 */
export interface ConditionalObjectStore {
  get(key: string): Promise<StoredObject | null>;
  list(prefix: string): Promise<string[]>;
  putIfAbsent(key: string, body: string): Promise<StoredObject>;
  putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject>;
  deleteIfMatch(key: string, expectedEtag: string): Promise<void>;
}

/**
 * Independent Witness B store (separate cloud provider, admin & credentials).
 */
export interface WitnessStore {
  getHead(): Promise<WitnessHead | null>;
  commitHead(head: WitnessHead): Promise<WitnessHead>;
}

export class InMemoryObjectStore implements ConditionalObjectStore {
  private readonly store = new Map<string, StoredObject>();
  private versionCounter = 0;

  async get(key: string): Promise<StoredObject | null> {
    return this.store.get(key) ?? null;
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  async putIfAbsent(key: string, body: string): Promise<StoredObject> {
    if (this.store.has(key)) {
      throw new PreconditionFailedError(`Object already exists: ${key}`);
    }
    const obj: StoredObject = { body, etag: `etag-${++this.versionCounter}` };
    this.store.set(key, obj);
    return obj;
  }

  async putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject> {
    const cur = this.store.get(key);
    if (!cur || cur.etag !== expectedEtag) {
      throw new PreconditionFailedError(`ETag mismatch for ${key}`);
    }
    const obj: StoredObject = { body, etag: `etag-${++this.versionCounter}` };
    this.store.set(key, obj);
    return obj;
  }

  async deleteIfMatch(key: string, expectedEtag: string): Promise<void> {
    const cur = this.store.get(key);
    if (!cur || cur.etag !== expectedEtag) {
      throw new PreconditionFailedError(`ETag mismatch deleting ${key}`);
    }
    this.store.delete(key);
  }

  /** Chaos testing helper: forcibly remove a key to simulate Log A truncation or missing payload. */
  _chaosDelete(key: string): void {
    this.store.delete(key);
  }
}

export class InMemoryWitnessStore implements WitnessStore {
  private head: WitnessHead | null = null;
  public unavailable = false;

  async getHead(): Promise<WitnessHead | null> {
    if (this.unavailable) {
      throw new Error("Witness B unavailable");
    }
    return this.head;
  }

  async commitHead(next: WitnessHead): Promise<WitnessHead> {
    if (this.unavailable) {
      throw new Error("Witness B unavailable");
    }
    const parsed = WitnessHeadSchema.parse(next);
    if (this.head && parsed.seq < this.head.seq) {
      throw new PreconditionFailedError(`Witness B sequence regression: ${parsed.seq} < ${this.head.seq}`);
    }
    this.head = parsed;
    return parsed;
  }
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",") + "}";
}

function entryKey(seq: number): string {
  return `log/seq-${String(seq).padStart(12, "0")}.json`;
}

export function decisionKey(opId: string): string {
  return `decisions/${opId}.json`;
}

function payloadKey(opId: string, digest: string): string {
  return `payloads/${opId}-${digest}.json`;
}

export interface ReconstructedEdition {
  edition_id: string;
  bundle_sha256: string;
  min_shell_version: string;
  publication_rev: number;
  release_epoch: number;
  approval_id?: string;
}

export interface ReconstructedLedgerState {
  epoch: number;
  witnessedSeq: number;
  logASeq: number;
  withdrawnEditions: Set<string>;
  withdrawnCopies: Set<string>;
  deletedOrders: Set<string>;
  consumedApprovals: Set<string>;
  editions: Map<string, ReconstructedEdition>;
  batches: Map<string, Record<string, unknown>>;
  credentialMappings: Map<string, Record<string, unknown>>;
  pendingLogACommits: Set<string>;
}

const GENESIS_HASH = "0".repeat(64);

/**
 * Asymmetric Two-Phase Write-Ahead Ledger (Target Architecture v2.7 — Astra 6.3 Verified).
 *
 * - Class 1 restricting ops (WITHDRAW_*, DELETE_ORDER, EPOCH_INCREMENT): single-phase,
 *   replayed everywhere (both <= witness_B.seq AND unwitnessed Log A tail > witness_B.seq).
 * - Class 2 granting ops (EDITION_POINTER_SET, BATCH_MINTED, CREDENTIAL_MAPPED, REINSTATE_*):
 *   two-phase PROPOSE + atomic decisions/<op_id>.json (If-None-Match: *) + witnessed COMMIT / ABORT.
 *   Replayed IF AND ONLY IF a matching witnessed COMMIT exists <= witness_B.seq and NO ABORT exists.
 */
export class TwoPhaseLedger {
  constructor(
    private readonly logA: ConditionalObjectStore,
    private readonly witnessB: WitnessStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async getLatestLogAEntry(): Promise<LogAEntry | null> {
    const keys = await this.logA.list("log/seq-");
    if (keys.length === 0) return null;
    const lastKey = keys[keys.length - 1]!;
    const obj = await this.logA.get(lastKey);
    if (!obj) return null;
    return LogAEntrySchema.parse(JSON.parse(obj.body));
  }

  private computeEntryHash(fields: Omit<LogAEntry, "entry_hash">): string {
    return sha256Hex(canonicalJson(fields));
  }

  private async appendLogA(
    partial: Omit<LogAEntry, "seq" | "prev_hash" | "entry_hash" | "ts">,
  ): Promise<LogAEntry> {
    const prev = await this.getLatestLogAEntry();
    const seq = prev ? prev.seq + 1 : 1;
    const prev_hash = prev ? prev.entry_hash : GENESIS_HASH;
    const base: Omit<LogAEntry, "entry_hash"> = {
      ...partial,
      seq,
      prev_hash,
      ts: this.now().toISOString(),
    };
    const entry: LogAEntry = {
      ...base,
      entry_hash: this.computeEntryHash(base),
    };
    await this.logA.putIfAbsent(entryKey(seq), JSON.stringify(entry));
    return entry;
  }

  async witnessEntry(entry: LogAEntry): Promise<WitnessHead> {
    return this.witnessB.commitHead({
      epoch: entry.epoch,
      seq: entry.seq,
      head_hash: entry.entry_hash,
      updated_at: this.now().toISOString(),
    });
  }

  async getDecision(opId: string): Promise<DecisionMutex | null> {
    const obj = await this.logA.get(decisionKey(opId));
    if (!obj) return null;
    return DecisionMutexSchema.parse(JSON.parse(obj.body));
  }

  /**
   * Atomically creates decisions/<op_id>.json via If-None-Match: *.
   * Physically rejects (412 PreconditionFailedError) any delayed conflicting COMMIT after ABORT or vice versa.
   */
  async writeAtomicDecision(params: {
    op_id: string;
    decision: DecisionValue;
    ref_seq?: number;
    ref_intent_id?: string;
  }): Promise<{ record: DecisionMutex; hash: string }> {
    const record: DecisionMutex = DecisionMutexSchema.parse({
      op_id: params.op_id,
      decision: params.decision,
      ref_seq: params.ref_seq,
      ref_intent_id: params.ref_intent_id,
      decided_at: this.now().toISOString(),
    });
    const serialized = JSON.stringify(record);
    await this.logA.putIfAbsent(decisionKey(params.op_id), serialized);
    return { record, hash: sha256Hex(serialized) };
  }

  /** Class 1: Single-phase restricting op (WITHDRAW_EDITION, WITHDRAW_COPY, DELETE_ORDER, EPOCH_INCREMENT). */
  async recordRestriction(params: {
    epoch: number;
    op_id: string;
    op_type: RestrictingOpType;
    payload: Record<string, unknown>;
  }): Promise<{ entry: LogAEntry; witnessed: boolean; witnessHead?: WitnessHead }> {
    const entry = await this.appendLogA({
      epoch: params.epoch,
      kind: "RESTRICT",
      op_id: params.op_id,
      op_type: params.op_type,
      payload: params.payload,
    });
    try {
      const witnessHead = await this.witnessEntry(entry);
      return { entry, witnessed: true, witnessHead };
    } catch {
      // Restriction is already durable in Log A and immediately blocks playback; stays unacknowledged.
      return { entry, witnessed: false };
    }
  }

  /** Class 2 Phase 1: Propose granting op with complete replayable non-PII payload uploaded & verified first. */
  async proposeGrant(params: {
    epoch: number;
    op_id: string;
    op_type: GrantingOpType;
    payload: Record<string, unknown>;
  }): Promise<{ entry: LogAEntry; witnessHead: WitnessHead }> {
    const serializedPayload = JSON.stringify(params.payload);
    const payload_sha256 = sha256Hex(serializedPayload);
    const payload_blob_key = payloadKey(params.op_id, payload_sha256);
    await this.logA.putIfAbsent(payload_blob_key, serializedPayload);

    const entry = await this.appendLogA({
      epoch: params.epoch,
      kind: "PROPOSE",
      op_id: params.op_id,
      op_type: params.op_type,
      payload_sha256,
      payload_blob_key,
    });
    const witnessHead = await this.witnessEntry(entry);
    return { entry, witnessHead };
  }

  /** Class 2 Phase 2a: Irrevocably commit a proposed op via atomic decision mutex + sequenced COMMIT + Witness B. */
  async commitGrant(params: {
    epoch: number;
    op_id: string;
    ref_seq: number;
  }): Promise<{ entry: LogAEntry; witnessed: boolean; witnessHead?: WitnessHead }> {
    const { hash } = await this.writeAtomicDecision({
      op_id: params.op_id,
      decision: "COMMIT",
      ref_seq: params.ref_seq,
    });
    const entry = await this.appendLogA({
      epoch: params.epoch,
      kind: "COMMIT",
      op_id: params.op_id,
      ref_seq: params.ref_seq,
      decision_hash: hash,
    });
    try {
      const witnessHead = await this.witnessEntry(entry);
      return { entry, witnessed: true, witnessHead };
    } catch {
      // Globally irrevocable once in Log A: caller MUST retain locks & drive Witness B forward (never revert!).
      return { entry, witnessed: false };
    }
  }

  /**
   * Class 2 Phase 2b: Permanently abort an uncommitted op via atomic decision mutex + dual-witnessed ABORT.
   * Supports BOTH post-PROPOSE `ref_seq` AND pre-PROPOSE `ref_intent_id` (Astra v2.7 conditional sign-off amendment).
   */
  async abortGrant(params: {
    epoch: number;
    op_id: string;
    ref_seq?: number;
    ref_intent_id?: string;
  }): Promise<{ entry: LogAEntry; witnessHead: WitnessHead }> {
    if (!params.ref_seq && !params.ref_intent_id) {
      throw new Error("abortGrant requires either ref_seq (post-PROPOSE) or ref_intent_id (pre-PROPOSE)");
    }
    const { hash } = await this.writeAtomicDecision({
      op_id: params.op_id,
      decision: "ABORT",
      ref_seq: params.ref_seq,
      ref_intent_id: params.ref_intent_id,
    });
    const entry = await this.appendLogA({
      epoch: params.epoch,
      kind: "ABORT",
      op_id: params.op_id,
      ref_seq: params.ref_seq,
      ref_intent_id: params.ref_intent_id,
      decision_hash: hash,
    });
    const witnessHead = await this.witnessEntry(entry);
    return { entry, witnessHead };
  }

  /** Drive any Log-A-only COMMIT forward to Witness B confirmation (Global §2.2 prerequisite). */
  async drivePendingCommitsToWitness(): Promise<string[]> {
    const keys = await this.logA.list("log/seq-");
    const witness = await this.witnessB.getHead();
    const witnessedSeq = witness?.seq ?? 0;
    const driven: string[] = [];
    for (const k of keys) {
      const obj = await this.logA.get(k);
      if (!obj) continue;
      const entry = LogAEntrySchema.parse(JSON.parse(obj.body));
      if (entry.seq > witnessedSeq && entry.kind === "COMMIT") {
        await this.witnessEntry(entry);
        driven.push(entry.op_id);
      }
    }
    return driven;
  }

  /**
   * Fail-closed deterministic ledger reconstruction from Log A + Witness B.
   * Rejects gaps, forks, hash mismatches, missing payloads, unreachable Witness B, or witness > log A.
   */
  async reconstruct(): Promise<ReconstructedLedgerState> {
    let witness: WitnessHead | null;
    try {
      witness = await this.witnessB.getHead();
    } catch (err) {
      throw new RecoveryFailClosedError(`Witness B unreachable: ${(err as Error).message}`);
    }

    const keys = await this.logA.list("log/seq-");
    const entries: LogAEntry[] = [];
    let expectedPrevHash = GENESIS_HASH;
    let expectedSeq = 1;

    for (const k of keys) {
      const obj = await this.logA.get(k);
      if (!obj) {
        throw new RecoveryFailClosedError(`Missing Log A entry object: ${k}`);
      }
      const entry = LogAEntrySchema.parse(JSON.parse(obj.body));
      if (entry.seq !== expectedSeq) {
        throw new RecoveryFailClosedError(`Sequence gap in Log A: expected ${expectedSeq}, found ${entry.seq}`);
      }
      if (entry.prev_hash !== expectedPrevHash) {
        throw new RecoveryFailClosedError(`Hash-chain fork at seq ${entry.seq}`);
      }
      const { entry_hash, ...rest } = entry;
      const recomputed = this.computeEntryHash(rest);
      if (recomputed !== entry_hash) {
        throw new RecoveryFailClosedError(`Corrupt entry_hash at seq ${entry.seq}`);
      }
      entries.push(entry);
      expectedPrevHash = entry_hash;
      expectedSeq += 1;
    }

    const logASeq = entries.length;
    const witnessedSeq = witness?.seq ?? 0;

    if (witnessedSeq > logASeq) {
      throw new RecoveryFailClosedError(
        `Log A truncated behind Witness B: witness seq ${witnessedSeq} > Log A seq ${logASeq}`,
      );
    }
    if (witness && witnessedSeq > 0) {
      const witnessedEntry = entries[witnessedSeq - 1];
      if (!witnessedEntry || witnessedEntry.entry_hash !== witness.head_hash) {
        throw new RecoveryFailClosedError(
          `Witness B head_hash mismatch at seq ${witnessedSeq}`,
        );
      }
    }

    // Index proposals, witnessed commits, aborts, and unwitnessed Log-A COMMITs
    const proposals = new Map<string, { entry: LogAEntry; payload: Record<string, unknown> }>();
    const witnessedCommits = new Set<string>();
    const aborts = new Set<string>();
    const pendingLogACommits = new Set<string>();

    for (const e of entries) {
      if (e.kind === "PROPOSE") {
        if (!e.payload_blob_key || !e.payload_sha256) {
          throw new RecoveryFailClosedError(`PROPOSE ${e.op_id} missing payload metadata`);
        }
        const blob = await this.logA.get(e.payload_blob_key);
        if (!blob) {
          throw new RecoveryFailClosedError(`Missing replayable payload blob: ${e.payload_blob_key}`);
        }
        if (sha256Hex(blob.body) !== e.payload_sha256) {
          throw new RecoveryFailClosedError(`Corrupt payload blob digest for ${e.op_id}`);
        }
        proposals.set(e.op_id, {
          entry: e,
          payload: JSON.parse(blob.body) as Record<string, unknown>,
        });
      } else if (e.kind === "ABORT") {
        aborts.add(e.op_id);
      } else if (e.kind === "COMMIT") {
        if (e.seq <= witnessedSeq) {
          witnessedCommits.add(e.op_id);
        } else {
          pendingLogACommits.add(e.op_id);
        }
      }
    }

    const state: ReconstructedLedgerState = {
      epoch: 0,
      witnessedSeq,
      logASeq,
      withdrawnEditions: new Set<string>(),
      withdrawnCopies: new Set<string>(),
      deletedOrders: new Set<string>(),
      consumedApprovals: new Set<string>(),
      editions: new Map<string, ReconstructedEdition>(),
      batches: new Map<string, Record<string, unknown>>(),
      credentialMappings: new Map<string, Record<string, unknown>>(),
      pendingLogACommits,
    };

    // Replay in strict sequence order
    for (const e of entries) {
      if (e.epoch > state.epoch) state.epoch = e.epoch;

      // 1. Class 1 Restricting ops apply EVERYWHERE (<= witnessedSeq AND unwitnessed tail > witnessedSeq)
      if (e.kind === "RESTRICT") {
        const p = e.payload ?? {};
        if (e.op_type === "WITHDRAW_EDITION" && typeof p.edition_id === "string") {
          state.withdrawnEditions.add(p.edition_id);
        } else if (e.op_type === "WITHDRAW_COPY" && typeof p.copy_id === "string") {
          state.withdrawnCopies.add(p.copy_id);
        } else if (e.op_type === "DELETE_ORDER" && typeof p.order_id === "string") {
          state.deletedOrders.add(p.order_id);
        } else if (e.op_type === "EPOCH_INCREMENT" && typeof p.new_epoch === "number") {
          state.epoch = Math.max(state.epoch, p.new_epoch);
        }
        continue;
      }

      // 2. Class 2 Granting ops apply ONLY at witnessed COMMIT (<= witnessedSeq) with NO ABORT!
      if (e.kind === "COMMIT" && e.seq <= witnessedSeq && !aborts.has(e.op_id)) {
        const prop = proposals.get(e.op_id);
        if (!prop) {
          throw new RecoveryFailClosedError(`Witnessed COMMIT ${e.op_id} has no matching PROPOSE`);
        }
        const { entry: propEntry, payload: p } = prop;
        if (propEntry.op_type === "EDITION_POINTER_SET") {
          const editionId = String(p.edition_id);
          state.editions.set(editionId, {
            edition_id: editionId,
            bundle_sha256: String(p.bundle_sha256),
            min_shell_version: String(p.min_shell_version),
            publication_rev: Number(p.publication_rev),
            release_epoch: Number(p.release_epoch),
            approval_id: typeof p.approval_id === "string" ? p.approval_id : undefined,
          });
          if (typeof p.approval_id === "string") {
            state.consumedApprovals.add(p.approval_id);
          }
        } else if (propEntry.op_type === "REINSTATE_EDITION" && typeof p.edition_id === "string") {
          state.withdrawnEditions.delete(p.edition_id);
        } else if (propEntry.op_type === "REINSTATE_COPY" && typeof p.copy_id === "string") {
          state.withdrawnCopies.delete(p.copy_id);
        } else if (propEntry.op_type === "BATCH_MINTED" && typeof p.batch_id === "string") {
          state.batches.set(p.batch_id, p);
        } else if (propEntry.op_type === "CREDENTIAL_MAPPED" && typeof p.credential_hash === "string") {
          state.credentialMappings.set(p.credential_hash, p);
        }
      }
    }

    return state;
  }
}
