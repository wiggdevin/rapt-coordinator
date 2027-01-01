import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  DecisionMutex,
  DecisionMutexSchema,
  DecisionValue,
  GrantingOpType,
  LogAEntry,
  LogAEntrySchema,
  RestrictingOpType,
  RestrictingOpTypeSchema,
  WitnessHead,
} from "../contract/jan-v1-contract.js";

import {
  LedgerIntegrityError, UnwitnessedPrefixError, WitnessReadError, StorageAuthError, checkSize, RecoveryFailClosedError,
  StorageUnavailableError, PrimaryHookError, PayloadDecryptionError, StorageResponseError, UnsupportedConditionalError,
} from "./errors.js";
import type { PayloadCipher, PayloadContext } from "./cipher.js";
import { acquireReconcileLock } from "./lease.js";
import { parseBaseline, type SerializedBaselineSnapshot } from "./baseline.js";
import type { CacheEvent } from "./cache.js";
export type { CacheEvent, SerializedBaselineSnapshot };
import { DecisionProof, DecisionSigningKeyError, type VerifiedDecision } from "./decision.js";
import { VersionedWitnessStore } from "./witness.js";
import { AuditFence, AuditFencedError } from "./audit-fence.js";
import { capture, indexEntry, type OperationIndex, serialize, Checkpoints, UncoveredCheckpointError, type Checkpoint, type CheckpointKeys, type SignedManifest } from "./checkpoint.js";
export type { CheckpointKeys };
import { mapReads } from "./parallel.js";
import { RestrictPayloadSchemas, decode, atSeq, height, checkEpoch, checkIds, checkWitness, entryKey, GENESIS_HASH, LogReader, WitnessBudget, toWitness, type Prefix } from "./protocol.js";

export class PreconditionFailedError extends Error {
  readonly status = 412;
  readonly epoch?: number;
  constructor(message: string) {
    super(message);
    this.name = "PreconditionFailedError";
  }
}

export * from "./cipher.js";
export * from "./errors.js";

export class SupersededByEpochError extends PreconditionFailedError {
  override name = "SupersededByEpochError";
  constructor(override readonly epoch: number) { super(`Operation superseded by epoch ${epoch}`); }
}

class OccupiedDecisionError extends PreconditionFailedError {
  constructor(override readonly epoch: number) { super("Decision name occupied without valid proof"); }
}
class DecisionMismatch extends LedgerIntegrityError {}

type AbortRequest = { epoch: number; op_id: string; ref_seq?: number; ref_intent_id?: string };
type AbortOutcome =
  | { sealed: true; entry: LogAEntry; witnessHead: WitnessHead }
  | { sealed: false; reason: "occupied_without_valid_proof" | "no_signing_key" | "superseded"; epoch: number };

type DecisionOutcome =
  | { status: "absent" | "invalid" }
  | { status: "superseded"; epoch: number }
  | { status: "sequenced" | "pending"; decision: VerifiedDecision };

export interface StoredObject {
  body: string;
  etag: string;
}

export interface ConditionalObjectStore {
  listObjects?(prefix: string, startAfter?: string): Promise<{ key: string; etag?: string }[]>;
  get(key: string): Promise<StoredObject | null>;
  list(prefix: string): Promise<string[]>;
  putIfAbsent(key: string, body: string): Promise<StoredObject>;
  putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject>;
  deleteIfMatch(key: string, expectedEtag: string): Promise<void>;
}

export interface WitnessStore {
  getRecord?(seq: number, signal?: AbortSignal): Promise<WitnessHead>;
  getHistoryFrom?(first: number, signal?: AbortSignal): Promise<WitnessHead[]>;
  getHistory?(signal?: AbortSignal): Promise<WitnessHead[]>;
  exportVersions?(): Array<[string, string]>;
  resetVersions?(): void;
  acceptVersion?(record: WitnessHead): void;
  primeVersions?(versions: Array<[string, string]>): void;
  getHead(signal?: AbortSignal): Promise<WitnessHead | null>;
  commitHead(head: WitnessHead, verified?: WitnessHead[]): Promise<WitnessHead>;
  commitBatch?(records: WitnessHead[], verified: WitnessHead[], onWitnessed?: (head: WitnessHead) => void,
    beforeWrite?: () => Promise<void>): Promise<void>;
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

  _chaosDelete(key: string): void {
    this.store.delete(key);
  }
}

export { InMemoryWitnessStore } from "./witness.js";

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

export function decisionKey(opId: string): string {
  return `decisions/${opId}.json`;
}

function payloadKey(opId: string, digest: string): string {
  return `payloads/${opId}-${digest}.json`;
}

type DecisionRequest = Pick<DecisionMutex, "op_id" | "ref_seq" | "ref_intent_id"> & {
  decision: DecisionValue;
  epoch?: number;
};

function canReplay(error: unknown) {
  return !(error instanceof StorageAuthError || error instanceof StorageResponseError ||
    error instanceof UnsupportedConditionalError || error instanceof StorageUnavailableError);
}

type RestrictionRequest = {
  epoch: number;
  op_id: string;
  op_type: RestrictingOpType;
  payload: Record<string, unknown>;
};

const OfflineRollbackEpoch = z.object({
  primaryDbRecovered: z.literal(false),
  epoch: z.number().int().safe().positive(),
  op_id: z.string().regex(/\S/),
}).strict();

export interface PrimaryDurableHook {
  /** Called BEFORE writing a restriction to Log A to immediately block playback as PENDING_DURABLE. */
  markPendingDurable(opType: RestrictingOpType, payload: Record<string, unknown>): Promise<void>;
  /** Called AFTER dual-durable Witness B confirmation. */
  finalizeRestriction(opType: RestrictingOpType, payload: Record<string, unknown>, seq: number): Promise<void>;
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
  pendingEpoch: boolean;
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
  orphanedDecisions: Map<string, DecisionMutex>;
}



/**
 * Asymmetric Two-Phase Write-Ahead Ledger (Target Architecture v2.7 — Astra 6.3 Verified).
 */
export class TwoPhaseLedger {
  private readonly reader: LogReader;
  private readonly decisions: DecisionProof;
  // Node 22 propagates every enabled AsyncLocalStorage on every async resource.
  // Keep one store per process, with separate diagnostics for each ledger pass.
  private static readonly reports = new AsyncLocalStorage<{ owner: symbol; seen: Set<string> }>();
  private readonly reportOwner = Symbol();

  private get reported() {
    const pass = TwoPhaseLedger.reports.getStore();
    return pass?.owner === this.reportOwner ? pass.seen : undefined;
  }

  private withReports<T>(work: () => Promise<T>, fresh = false) {
    if (!fresh && this.reported) return work();
    return TwoPhaseLedger.reports.run({ owner: this.reportOwner, seen: new Set() }, work);
  }

  private reportDecision(key: string, sequence = 0, size = 0) {
    const seen = this.reported;
    if (seen?.has(key)) return;
    seen?.add(key);
    this.reader.cache.report({ kind: "decision-proof", sequence, size });
  }
  private readonly checkpoints?: Checkpoints;
  private readonly fence?: AuditFence;
  private payloadFailure?: PayloadDecryptionError;
  private priming?: Promise<void>;
  private allowPrime = true;
  private audited?: { boundary: LogAEntry; base: Checkpoint };
  private active?: { boundary: LogAEntry; operations: OperationIndex };

  constructor(
    private readonly logA: ConditionalObjectStore,
    private readonly witnessB: WitnessStore,
    private readonly options: {
      now?: () => Date;
      cipher: PayloadCipher;
      checkpoints?: CheckpointKeys;
      onCacheEvent?: (event: CacheEvent) => void;
      primaryHook?: PrimaryDurableHook;
      maxAppendRetries?: number;
      restrictionPreflightMs?: number;
    },
  ) {
    if (!options?.cipher) throw new RecoveryFailClosedError("Payload cipher required");
    const deadline = options.restrictionPreflightMs ?? 1000;
    if (!Number.isSafeInteger(deadline) || deadline <= 0 || deadline > 1000) {
      throw new RecoveryFailClosedError("Invalid restriction preflight deadline");
    }
    this.decisions = new DecisionProof(options.checkpoints);
    if (options.checkpoints) {
      if (!logA.listObjects || !witnessB.getHistoryFrom) throw new RecoveryFailClosedError("Checkpoint range support required");
      this.fence = new AuditFence(logA);
      this.checkpoints = new Checkpoints(logA, {
        encrypt: (value, context) => options.cipher.encrypt(value, context),
        decrypt: (value, context) => this.decryptVerified(value, context),
      }, options.checkpoints, (sequence, size) => this.reader.cache.report({ kind: "checkpoint-segments", sequence, size }));
    }
    this.reader = new LogReader(logA, witnessB, options.onCacheEvent, !!this.checkpoints);
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  // Only called after digest verification. A key mismatch belongs to this
  // reader, never to the shared audit fence or to a disposable cache bundle.
  private decryptVerified(body: string, context: PayloadContext, sequence = 0) {
    try { return this.options.cipher.decrypt(body, context); }
    catch (error) {
      if (error instanceof PayloadDecryptionError && !this.payloadFailure) {
        this.payloadFailure = error;
        this.reader.cache.report({ kind: "payload-key", sequence, size: 0 });
      }
      throw error;
    }
  }

  /**
   * Throws while an integrity failure fences the ledger, or if this instance cannot read its payloads. Another read may have met a
   * checkpoint that covers more than B showed, so this also waits until a full read has found all of that. A withdrawal that comes
   * past a pending grant is `restricting`: it never waits for that read, and leaves the grant for later.
   */
  async checkGrant(restricting = false) {
    await this.fence?.check();
    if (this.payloadFailure) throw this.payloadFailure;
    if (!this.checkpoints?.uncovered.size) return;
    if (restricting) throw new StorageUnavailableError("A full read has to come first");
    await this.readLedger("full");
  }

  /** No reading counts while it is open whether a record is lost. A withdrawal does not ask. */
  private settled(prefix: Prefix): Prefix | Promise<Prefix> {
    return this.checkpoints?.uncovered.size ? this.readLedger("full") : prefix;
  }

  private reportMissingLocator(prefix: Prefix) {
    // Before the first checkpoint an absent locator is expected.
    const proposal = prefix.entries.find(e => e.op_type === "BASELINE_CHECKPOINT");
    if (proposal) this.reader.cache.missing(proposal.seq);
    return prefix;
  }

  private async preflight(opId: string, budget?: WitnessBudget, ref?: number): Promise<Prefix> {
    const prefix = await this.look(opId, budget, ref);
    return budget ? prefix : this.settled(prefix);
  }

  private async look(opId: string, budget?: WitnessBudget, ref = Infinity): Promise<Prefix> {
    await this.waitForPrime();
    const fenced = await this.fence?.read();
    if (!budget && this.payloadFailure) throw this.payloadFailure;
    if (fenced && !budget) throw new AuditFencedError(fenced);
    let offline = !!fenced || budget?.expired;
    if (this.checkpoints && !this.active && !this.audited && !offline) {
      const attempt = { sequence: 0 };
      try {
        const window = await this.signedPrefix(attempt, budget);
        if (window) {
          const result = await this.replay(false, window, !!budget);
          this.advance(window.prefix, result.state.witnessedSeq, window.base.operations);
        } else {
          // A missing locator cannot establish that no checkpoint exists.
          const direct: Promise<Prefix> = budget ? this.reader.read(true, true, ref, budget) : this.readLedger("full");
          return window === undefined ? direct.then(prefix => this.reportMissingLocator(prefix)) : direct;
        }
      } catch (error) {
        if (!budget && !canReplay(error)) throw error;
        this.reader.cache.fallback(error, attempt.sequence);
        if (!budget) return this.readLedger("full");
        // A withdrawal needs verified chain continuity, not a working
        // accelerator or replayable grants. Let the direct read decide.
        offline = error instanceof StorageUnavailableError;
      }
    }
    const base = this.active;
    if (!base) return this.reader.read(true, !!budget, ref, offline ? new WitnessBudget(0) : budget);
    let prefix: Prefix;
    try {
      prefix = offline ? await this.reader.readSuffix(base.boundary) : await this.reader.suffix(base.boundary, budget);
    } catch (error) {
      if (!budget || offline || !(error instanceof StorageUnavailableError)) throw error;
      prefix = await this.reader.readSuffix(base.boundary);
    }
    // A signed index authenticates point reads even for closed operations.
    // Historical entries never enter the contiguous suffix used for appends.
    const { proposed, decided, restricted } = base.operations;
    prefix.related = [];
    for (const index of [proposed, decided, restricted]) {
      const location = index.get(opId);
      if (!location || location.seq > base.boundary.seq) continue;
      // The inclusive suffix already checked this boundary against Log A.
      let entry: LogAEntry | null = base.boundary;
      if (location.seq !== base.boundary.seq) {
        const obj = await this.logA.get(entryKey(location.seq));
        entry = obj && decode(obj.body);
      }
      if (!entry || entry.seq !== location.seq || entry.entry_hash !== location.hash || entry.op_id !== opId) {
        throw new LedgerIntegrityError("Checkpoint operation mismatch");
      }
      prefix.related.push(entry);
    }
    return prefix;
  }

  private async waitForPrime() {
    while (this.priming) await this.priming;
    // Once an independent read starts, it owns a live cache. Never import
    // unverified bytes into it during a concurrent cold reconstruction.
    this.allowPrime = false;
  }

  private advance(prefix: Prefix, through: number, operations: OperationIndex) {
    const boundary = atSeq(prefix, through);
    if (!boundary || through <= (this.active?.boundary.seq ?? 0)) return;
    for (const entry of prefix.entries) {
      if (entry.seq > through) break;
      indexEntry(operations, entry);
    }
    this.active = { boundary, operations };
  }

  private advanceVerified(prefix: Prefix, through = height(prefix.history)) {
    const active = this.active;
    if (active && prefix.boundary === active.boundary) this.advance(prefix, through, active.operations);
  }

  private async retire(entry: LogAEntry) {
    if (!this.checkpoints || (entry.kind !== "COMMIT" && entry.kind !== "ABORT")) return;
    try { await this.checkpoints.retire(entry.op_id); }
    catch { this.reader.cache.report({ kind: "write", sequence: entry.seq, size: 0 }); }
  }

  // A successful conditional create at N serializes all appenders. A loser
  // MUST refresh the immutable prefix and repeat the op-id check before N+1.
  private async appendLogA(
    partial: Omit<LogAEntry, "seq" | "prev_hash" | "entry_hash" | "ts">,
    initial?: Prefix,
    proposalBytes?: string,
  ) {
    const limit = this.options.maxAppendRetries ?? 32;
    // One preflight budget per restriction, even across sequence races.
    let budget = partial.kind === "RESTRICT" ? new WitnessBudget(this.options.restrictionPreflightMs ?? 1000) : undefined;
    for (let attempt = 0; attempt < limit; attempt++) {
      const prefix = attempt === 0 && initial ? initial : await this.preflight(partial.op_id, budget, partial.ref_seq);
      if (prefix.unavailable) budget = new WitnessBudget(0);
      const { entries } = prefix;
      const matchesId = prefix.related?.length ? [...prefix.related, ...entries] : entries;
      if (partial.kind === "PROPOSE" && matchesId.some((e) => e.op_id === partial.op_id && e.kind === "ABORT")) {
        throw new PreconditionFailedError("Operation already aborted");
      }
      const isDecision = partial.kind === "COMMIT" || partial.kind === "ABORT";
      const prior = matchesId.find((e) => e.op_id === partial.op_id && (e.kind === partial.kind ||
        (isDecision && (e.kind === "COMMIT" || e.kind === "ABORT"))));
      if (prior) {
        const matches = prior.kind === partial.kind && prior.op_type === partial.op_type && prior.decision_hash === partial.decision_hash &&
          prior.ref_seq === partial.ref_seq && prior.ref_intent_id === partial.ref_intent_id &&
          // A duplicate restriction may resume after takeover advanced the
          // epoch. Its durable sequence and original epoch must not move.
          (isDecision || prior.epoch === partial.epoch || (prior.kind === "RESTRICT" && partial.epoch > prior.epoch)) &&
          canonicalJson(prior.payload) === canonicalJson(partial.payload);
        if (!matches || (prior.kind === "PROPOSE" && canonicalJson(await this.payload(prior)) !== proposalBytes)) {
          throw new PreconditionFailedError("Conflicting operation retry");
        }
        return { entry: prior, prefix };
      }
      if (partial.ref_seq) {
        const prop = atSeq(prefix, partial.ref_seq);
        if (prop?.kind !== "PROPOSE" || prop.op_id !== partial.op_id ||
            (partial.kind === "COMMIT" && partial.ref_seq > height(prefix.history))) {
          throw new RecoveryFailClosedError("Decision proposal mismatch");
        }
      }
      const prev = entries.at(-1) ?? prefix.boundary;
      if (prev && partial.epoch < prev.epoch) {
        if (!isDecision) throw new PreconditionFailedError("Stale epoch");
        this.reportDecision(decisionKey(partial.op_id), partial.ref_seq);
        throw new SupersededByEpochError(prev.epoch);
      }
      const seq = (prev?.seq ?? 0) + 1;
      const fields = { ...partial, seq, prev_hash: prev?.entry_hash ?? GENESIS_HASH, ts: this.now().toISOString() };
      const entry = LogAEntrySchema.parse({ ...fields, entry_hash: sha256Hex(canonicalJson(fields)) });
      try {
        if (partial.kind !== "RESTRICT") await this.checkGrant();
        const obj = await this.logA.putIfAbsent(entryKey(seq), JSON.stringify(entry));
        this.reader.cache.remember(entryKey(seq), obj);
      } catch (error) {
        if (error instanceof PreconditionFailedError && attempt + 1 < limit) continue;
        throw error;
      }
      const next = [...entries, entry];
      if (!prefix.boundary) this.reader.remember(next);
      return { entry, prefix: { ...prefix, entries: next } };
    }
    throw new PreconditionFailedError("Exceeded max concurrent Log A append retries");
  }

  /** For a withdrawal, `restricting` never waits for a full read. What is not witnessed now, the next reconciliation does. */
  private async cover(entry: LogAEntry, prefix: Prefix, restricting = false): Promise<WitnessHead> {
    const check = async (next: LogAEntry) => next.kind === "RESTRICT" ? this.fence?.check() : this.checkGrant(restricting);
    const { history, entries } = prefix;
    const offset = prefix.boundary?.seq ?? 0;
    checkWitness(atSeq(prefix, entry.seq), toWitness(entry));
    if (height(history) >= entry.seq) {
      // A repeat can precede the verified overlap. Check that exact witness
      // against Log A, retaining full verification for legacy adapters.
      let record = history.find(h => h.seq === entry.seq);
      if (!record) {
        try {
          record = this.witnessB.getRecord ? await this.witnessB.getRecord(entry.seq)
            : (await this.reader.read()).history[entry.seq - 1];
        } catch (error) {
          if (error instanceof RecoveryFailClosedError) throw error;
          throw new WitnessReadError("Witness B unreachable");
        }
      }
      if (!record) throw new RecoveryFailClosedError("Witness B gap");
      checkWitness(entry, record, this.witnessB);
      return record;
    }
    // A delayed writer may have been overtaken. Verify each missing predecessor.
    for (const next of entries.slice(height(history) - offset, entry.seq - offset - 1)) {
      if (next.kind === "PROPOSE") await this.payload(next);
      if (next.kind === "COMMIT" || next.kind === "ABORT") {
        const hash = next.ref_seq ? atSeq(prefix, next.ref_seq)?.entry_hash ??
          this.active?.operations.proposed.get(next.op_id)?.hash : undefined;
        this.checkDecision(next, await this.storedDecision(next.op_id), hash);
      }
    }
    const pending = entries.slice(height(history) - offset, entry.seq - offset);
    // Legacy custom batches may ignore a per-write guard. Use individual
    // writes for them when a durable fence is configured.
    const fence = this.fence;
    if (pending.length > 1 && this.witnessB.commitBatch && (!fence || this.witnessB instanceof VersionedWitnessStore)) {
      let verified = 0;
      await this.witnessB.commitBatch(pending.map(toWitness), history, head => {
        checkWitness(pending[verified++], head);
        this.reader.witnessed(head);
      }, fence && (() => check(pending[verified]!)));
      if (verified !== pending.length) throw new RecoveryFailClosedError("Incomplete witness batch");
      this.reader.witnessed(toWitness(entry));
      return toWitness(entry);
    }
    for (const next of pending) {
      try {
        await check(next);
        const result = await this.witnessB.commitHead(toWitness(next), next.seq === height(history) + 1 ? history : undefined);
        checkWitness(next, result);
        this.reader.witnessed(result);
      } catch (error) {
        if (!(error instanceof PreconditionFailedError)) throw error;
        const current = await this.reader.read(true, false, next.seq);
        if (height(current.history) < next.seq) throw error;
        checkWitness(next, current.history.find(h => h.seq === next.seq)!);
      }
    }
    return toWitness(entry);
  }

  async witnessEntry(entry: LogAEntry): Promise<WitnessHead> {
    await this.checkGrant();
    // From the last verified boundary on, and an older entry through the signed index. Anything else could come from memory after the
    // log lost it, so it needs both histories.
    await this.waitForPrime();
    let prefix = this.checkpoints && await this.preflight(entry.op_id);
    if (!prefix?.boundary || !atSeq(prefix, entry.seq)) prefix = await this.reader.read();
    const stored = atSeq(prefix, entry.seq);
    if (!stored || canonicalJson(stored) !== canonicalJson(entry)) throw new RecoveryFailClosedError("Witness target mismatch");
    if (stored.kind === "PROPOSE") await this.payload(stored);
    if (stored.kind === "COMMIT" || stored.kind === "ABORT") this.checkDecision(stored,
      await this.storedDecision(stored.op_id), stored.ref_seq ? atSeq(prefix, stored.ref_seq)?.entry_hash : undefined);
    const head = await this.cover(stored, prefix);
    this.advanceVerified(prefix, stored.seq);
    return head;
  }

  private async confirm({ entry, prefix }: { entry: LogAEntry; prefix: Prefix }) {
    try {
      if (prefix.unavailable) return { entry: structuredClone(entry), witnessed: false };
      const witnessHead = await this.cover(entry, prefix, entry.kind === "RESTRICT");
      await this.retire(entry);
      this.advanceVerified(prefix, entry.seq);
      return { entry: structuredClone(entry), witnessed: true, witnessHead };
    } catch (error) {
      if (!(error instanceof StorageUnavailableError) && !(entry.kind === "RESTRICT" && (error instanceof AuditFencedError || error instanceof PayloadDecryptionError || error instanceof DecisionMismatch))) throw error;
      return { entry: structuredClone(entry), witnessed: false };
    }
  }

  private readDecision(key: string, obj: StoredObject) {
    const decision = this.decisions.read(key, obj.body);
    if (!decision) {
      if (this.reader.cache.fromBundle(key, obj)) throw new LedgerIntegrityError("Invalid cached decision");
      this.reportDecision(key, 0, Buffer.byteLength(obj.body));
    }
    return decision;
  }

  private async storedDecision(opId: string) {
    const key = decisionKey(opId);
    const obj = await this.logA.get(key);
    return obj ? this.readDecision(key, obj) : null;
  }

  async getDecisionOutcome(opId: string): Promise<DecisionOutcome> {
    const key = decisionKey(opId);
    const obj = await this.logA.get(key);
    if (!obj) return { status: "absent" };
    const decision = this.readDecision(key, obj);
    if (!decision) return { status: "invalid" };
    const { record, epoch, proposalHash } = decision;
    // A cold lookup needs the verified chain, without discovering other mutexes.
    await this.waitForPrime();
    const prefix = this.active ? await this.preflight(opId) : await this.settled(await this.reader.read());
    const prior = this.finished(prefix, opId);
    const prop = record.ref_seq && atSeq(prefix, record.ref_seq);
    if ((record.ref_seq && (!prop || prop.kind !== "PROPOSE" || prop.op_id !== opId ||
        prop.entry_hash !== proposalHash || prop.epoch > epoch ||
        (record.decision === "COMMIT" && prop.seq > height(prefix.history)))) ||
        (prior && (prior.decision_hash !== decision.hash || prior.kind !== record.decision ||
          prior.epoch !== epoch || prior.ref_seq !== record.ref_seq || prior.ref_intent_id !== record.ref_intent_id))) {
      this.reportDecision(key, record.ref_seq);
      return { status: "invalid" };
    }
    const current = prefix.entries.at(-1)?.epoch ?? prefix.boundary?.epoch ?? 0;
    if (!prior && epoch < current) {
      this.reportDecision(key, record.ref_seq);
      return { status: "superseded", epoch: current };
    }
    return { status: prior ? "sequenced" : "pending", decision };
  }

  async getDecision(opId: string) {
    const result = await this.getDecisionOutcome(opId);
    return "decision" in result ? result.decision : null;
  }

  private finished(prefix: Prefix, id: string) {
    return [...(prefix.related ?? []), ...prefix.entries].find(e =>
      e.op_id === id && (e.kind === "COMMIT" || e.kind === "ABORT"));
  }

  private checkDecision(e: LogAEntry, mutex: VerifiedDecision | null | undefined, proposalHash?: string) {
    if (!mutex || mutex.epoch !== e.epoch || mutex.proposalHash !== proposalHash ||
        !e.decision_hash || mutex.hash !== e.decision_hash || mutex.record.decision !== e.kind ||
        mutex.record.ref_seq !== e.ref_seq || mutex.record.ref_intent_id !== e.ref_intent_id ||
        (e.kind === "COMMIT" && !e.ref_seq) || Boolean(e.ref_seq) === Boolean(e.ref_intent_id)) {
      this.reportDecision(decisionKey(e.op_id), e.seq);
      throw new DecisionMismatch(`Atomic decision mutex mismatch for ${e.op_id}`);
    }
  }

  async findProposalForOp(opId: string): Promise<LogAEntry | null> {
    const prefix = await this.preflight(opId);
    this.advanceVerified(prefix);
    const { entries, related = [] } = prefix;
    return structuredClone([...related, ...entries].find((e) => e.kind === "PROPOSE" && e.op_id === opId) ?? null);
  }

  /**
   * The proposal of a grant, if it has one, whether its decision is in Log A, and the epoch at which the ledger stands now.
   * A new ledger starts at 1. Log A can lose what Witness B has not seen, so the witnessed height and its epoch come along.
   * All of it is from one reading.
   */
  async findGrant(opId: string): Promise<{
    proposal: LogAEntry | null; decided: boolean; epoch: number; witnessedSeq: number; witnessedEpoch: number;
  }> {
    const prefix = await this.preflight(opId);
    this.advanceVerified(prefix);
    const { entries, boundary, related = [] } = prefix;
    const proposal = [...related, ...entries].find(e => e.kind === "PROPOSE" && e.op_id === opId) ?? null;
    const witnessedSeq = height(prefix.history);
    const witnessed = atSeq(prefix, witnessedSeq) ?? boundary;
    return {
      proposal: structuredClone(proposal), decided: !!this.finished(prefix, opId), epoch: entries.at(-1)?.epoch ?? boundary?.epoch ?? 1,
      witnessedSeq, witnessedEpoch: witnessed?.epoch ?? 0,
    };
  }

  /**
   * How far the ledger is witnessed, and how far the checkpoint that its locator names covers it (0 for none). Refuses while the
   * ledger is fenced. The locator itself proves nothing, so both records it names have to be in the verified log.
   */
  async checkpointPosition(): Promise<{ witnessedSeq: number; coveredSeq: number }> {
    const prefix = await this.preflight("");
    this.advanceVerified(prefix);
    const witnessedSeq = height(prefix.history);
    const named = await this.checkpoints?.named();
    if (!named || named.commit.seq > witnessedSeq || !this.holds(prefix, named.proposal) || !this.holds(prefix, named.commit)) {
      return { witnessedSeq, coveredSeq: 0 };
    }
    const payload = await this.payload(named.proposal);
    return { witnessedSeq, coveredSeq: this.checkpoints!.verify(payload, named.proposal, witnessedSeq).checkpoint_seq };
  }

  /** Whether the verified log has exactly this proposal or decision. */
  private holds(prefix: Prefix, entry: LogAEntry) {
    const operations = this.active?.operations;
    const known = (entry.kind === "PROPOSE" ? operations?.proposed : operations?.decided)?.get(entry.op_id);
    return (known?.seq === entry.seq ? known.hash : atSeq(prefix, entry.seq)?.entry_hash) === entry.entry_hash;
  }

  private async payload(prop: LogAEntry, objects?: Map<string, StoredObject>): Promise<Record<string, unknown>> {
    if (!prop.payload_blob_key || !prop.payload_sha256 || !prop.op_type) {
      throw new LedgerIntegrityError("Missing payload metadata");
    }
    const blob = objects ? objects.get(prop.payload_blob_key) : await this.logA.get(prop.payload_blob_key);
    if (!blob) throw new LedgerIntegrityError("Missing replayable payload blob");
    if (sha256Hex(blob.body) !== prop.payload_sha256) throw new LedgerIntegrityError("Corrupt payload blob digest");
    const value = this.decryptVerified(blob.body, { ...prop, op_type: prop.op_type }, prop.seq);
    try {
      const payload = z.record(z.unknown()).parse(JSON.parse(value));
      checkIds(payload);
      return payload;
    } catch {
      throw new LedgerIntegrityError("Invalid proposal payload");
    }
  }

  async getProposalPayload(opId: string) {
    const prop = await this.findProposalForOp(opId);
    return prop ? this.payload(prop) : null;
  }

  async findSequencedDecisionForOp(opId: string): Promise<LogAEntry | null> {
    const prefix = await this.preflight(opId);
    this.advanceVerified(prefix);
    const { entries, related = [] } = prefix;
    return structuredClone([...related, ...entries].find((e) => (e.kind === "COMMIT" || e.kind === "ABORT") && e.op_id === opId) ?? null);
  }

  async writeAtomicDecision(params: DecisionRequest) {
    return (await this.prepareDecision(params)).decision;
  }

  private prepareDecision(params: DecisionRequest) {
    return this.withReports(async () => {
      const prefix = await this.preflight(params.op_id, undefined, params.ref_seq);
      return { prefix, decision: await this.decide(params, prefix) };
    });
  }

  private async existingDecision(params: DecisionRequest, current: number) {
    const outcome = await this.getDecisionOutcome(params.op_id);
    if (outcome.status === "superseded") throw new SupersededByEpochError(outcome.epoch);
    if (outcome.status === "invalid") throw new OccupiedDecisionError(current);
    if (!("decision" in outcome)) return;
    if (params.decision === "ABORT" && outcome.decision.record.decision === "COMMIT") {
      throw new PreconditionFailedError("Already committed");
    }
    return outcome.decision;
  }

  private async decide(params: DecisionRequest, prefix: Prefix) {
    checkIds(params);
    const proposal = params.ref_seq ? atSeq(prefix, params.ref_seq) : undefined;
    const current = prefix.entries.at(-1)?.epoch ?? prefix.boundary?.epoch ?? 0;
    const prior = this.finished(prefix, params.op_id);
    if (prior) {
      if (prior.kind === "COMMIT" && params.decision === "ABORT") throw new PreconditionFailedError("Log A contains a COMMIT entry");
      if (prior.kind !== params.decision || prior.ref_seq !== params.ref_seq ||
          prior.ref_intent_id !== params.ref_intent_id) throw new PreconditionFailedError("Decision reference mismatch");
      const stored = await this.storedDecision(params.op_id);
      if (!stored) throw new OccupiedDecisionError(current);
      this.checkDecision(prior, stored, proposal?.entry_hash);
      return stored;
    }
    if (params.ref_intent_id && [...(prefix.related ?? []), ...prefix.entries].some(e =>
        e.op_id === params.op_id && e.kind === "PROPOSE")) {
      const existing = await this.existingDecision(params, current);
      if (existing?.record.ref_intent_id !== params.ref_intent_id) throw new PreconditionFailedError("ABORT proposal mismatch");
    }
    const requested = params.epoch ?? proposal?.epoch ?? (current || 1);
    const epoch = params.decision === "ABORT" ? Math.max(current, requested) : requested;
    if (params.ref_seq && (proposal?.kind !== "PROPOSE" || proposal.op_id !== params.op_id)) {
      throw new PreconditionFailedError("Decision proposal mismatch");
    }
    if (params.decision === "COMMIT" && params.ref_seq && params.ref_seq > height(prefix.history)) {
      throw new PreconditionFailedError("COMMIT proposal is unwitnessed. Retry the proposal first");
    }
    if (epoch < current) {
      await this.getDecisionOutcome(params.op_id);
      throw new SupersededByEpochError(current);
    }
    if (!Number.isSafeInteger(epoch) || epoch < 0 || (params.decision === "COMMIT" && !params.ref_seq) ||
        Boolean(params.ref_seq) === Boolean(params.ref_intent_id)) {
      throw new PreconditionFailedError("Invalid decision reference or epoch");
    }
    const record = DecisionMutexSchema.parse({ ...params, decided_at: this.now().toISOString() });
    const proposalHash = record.ref_seq ? proposal?.entry_hash : undefined;
    let serialized: string;
    try { serialized = this.decisions.seal({ record, epoch, proposalHash }); }
    catch (error) {
      if (!(error instanceof DecisionSigningKeyError)) throw error;
      await this.existingDecision(params, current);
      throw new DecisionSigningKeyError(error.message, current);
    }
    const key = decisionKey(params.op_id);
    await this.waitForPrime();
    await this.checkGrant();
    await this.checkpoints?.track(params.op_id);
    await this.checkGrant();
    try {
      this.reader.cache.remember(key, await this.logA.putIfAbsent(key, serialized));
    } catch (error) {
      if (!(error instanceof PreconditionFailedError || error instanceof StorageUnavailableError)) throw error;
      const prior = await this.existingDecision(params, current);
      if (!prior || (record.decision === "COMMIT" && prior.epoch !== epoch) || prior.proposalHash !== proposalHash ||
          prior.record.decision !== record.decision || prior.record.ref_seq !== record.ref_seq ||
          prior.record.ref_intent_id !== record.ref_intent_id) throw error;
      return prior;
    }
    return { record, epoch, proposalHash, hash: sha256Hex(serialized) };
  }

  async recordRestriction(params: RestrictionRequest) {
    return this.persistRestriction(params, this.options.primaryHook);
  }

  /** Only a rollback epoch can be fenced by Log A and Witness B while the primary is down. */
  async recordOfflineRollbackEpoch(request: z.infer<typeof OfflineRollbackEpoch>) {
    const { epoch, op_id } = OfflineRollbackEpoch.parse(request);
    return this.persistRestriction({
      epoch, op_id, op_type: "EPOCH_INCREMENT",
      payload: { new_epoch: epoch, reason: "emergency_rollback" },
    }, undefined);
  }

  private async persistRestriction(params: RestrictionRequest, hook: PrimaryDurableHook | undefined) {
    checkIds(params);
    checkIds(params.payload);
    RestrictPayloadSchemas[params.op_type].parse(params.payload);
    checkEpoch(params);
    try {
      await hook?.markPendingDurable(params.op_type, params.payload);
    } catch {
      throw new PrimaryHookError("Failed to mark restriction pending");
    }
    const result = await this.withReports(async () =>
      this.confirm(await this.appendLogA({ ...params, kind: "RESTRICT" })), true);
    if (result.witnessed && hook) {
      try {
        await hook.finalizeRestriction(params.op_type, params.payload, result.entry.seq);
      } catch {
        throw new PrimaryHookError("Failed to finalize witnessed restriction");
      }
    }
    return result;
  }

  async proposeGrant(params: {
    epoch: number;
    op_id: string;
    op_type: GrantingOpType;
    payload: Record<string, unknown>;
  }) {
    checkIds(params);
    checkIds(params.payload);
    const initial = await this.withReports(async () => {
      const prefix = await this.preflight(params.op_id);
      const previous = [...(prefix.related ?? []), ...prefix.entries].find(e => e.kind === "PROPOSE" && e.op_id === params.op_id);
      // An intent-only ABORT can occupy the decision name without a Log A entry.
      const current = prefix.entries.at(-1)?.epoch ?? prefix.boundary?.epoch ?? 0;
      if ((previous?.epoch ?? 0) < current) {
        const outcome = await this.getDecisionOutcome(params.op_id);
        if (outcome.status === "superseded") throw new SupersededByEpochError(outcome.epoch);
      }
      return prefix;
    });
    if (params.op_type === "BASELINE_CHECKPOINT") {
      if (this.checkpoints) throw new RecoveryFailClosedError("Use writeBaselineCheckpoint for signed ledgers");
      parseBaseline(params.payload, (initial.entries.at(-1)?.seq ?? 0) + 1, height(initial.history));
    }
    return this.storeProposal(params, initial);
  }

  private async storeProposal(params: {
    epoch: number; op_id: string; op_type: GrantingOpType; payload: Record<string, unknown>;
  }, initial: Prefix) {
    const plaintext = canonicalJson(params.payload);
    // A retry keeps the stored payload. Every encryption differs, so storing it again would leave an object that nothing refers to.
    const stored = [...(initial.related ?? []), ...initial.entries].find(e => e.kind === "PROPOSE" && e.op_id === params.op_id);
    const blob = stored ? { payload_sha256: stored.payload_sha256, payload_blob_key: stored.payload_blob_key }
      : await this.storePayload(plaintext, params);
    const { entry, prefix } = await this.appendLogA({
      epoch: params.epoch, kind: "PROPOSE", op_id: params.op_id, op_type: params.op_type, ...blob,
    }, initial, plaintext);
    const witnessHead = await this.cover(entry, prefix);
    this.advanceVerified(prefix, entry.seq);
    return { entry: structuredClone(entry), witnessHead };
  }

  private async storePayload(plaintext: string, params: { epoch: number; op_id: string; op_type: GrantingOpType }) {
    const body = this.options.cipher.encrypt(plaintext, params);
    checkSize(body);
    const payload_sha256 = sha256Hex(body);
    const payload_blob_key = payloadKey(params.op_id, payload_sha256);
    await this.checkGrant();
    try {
      this.reader.cache.remember(payload_blob_key, await this.logA.putIfAbsent(payload_blob_key, body));
    } catch (error) {
      if (!(error instanceof PreconditionFailedError || error instanceof StorageUnavailableError)) throw error;
      if ((await this.logA.get(payload_blob_key))?.body !== body) throw error;
    }
    return { payload_sha256, payload_blob_key };
  }

  async commitGrant(params: { epoch: number; op_id: string; ref_seq: number }) {
    checkIds(params);
    const { prefix, decision: { hash, epoch } } = await this.prepareDecision({ ...params, decision: "COMMIT" });
    return this.confirm(await this.appendLogA({ ...params, epoch, kind: "COMMIT", decision_hash: hash }, prefix));
  }

  async tryAbortGrant(params: AbortRequest): Promise<AbortOutcome> {
    try { return { sealed: true, ...await this.abortGrant(params) }; }
    catch (error) {
      if (error instanceof SupersededByEpochError) return { sealed: false, reason: "superseded", epoch: error.epoch };
      if (error instanceof OccupiedDecisionError) return { sealed: false, reason: "occupied_without_valid_proof", epoch: error.epoch };
      if (error instanceof DecisionSigningKeyError) return { sealed: false, reason: "no_signing_key", epoch: error.epoch };
      throw error;
    }
  }

  async abortGrant(params: AbortRequest) {
    const { prefix, decision: { hash, epoch } } = await this.prepareDecision({ ...params, decision: "ABORT" });
    const { entry, prefix: appended } = await this.appendLogA({ ...params, epoch, kind: "ABORT", decision_hash: hash }, prefix);
    const witnessHead = await this.cover(entry, appended);
    await this.retire(entry);
    this.advanceVerified(appended, entry.seq);
    return { entry: structuredClone(entry), witnessHead };
  }

  /**
   * Writes a full authenticated and encrypted Baseline Checkpoint anchored via witnessed two-phase COMMIT. `beforeWrite` may throw,
   * and runs before reconciliation, before another issuer's checkpoint is aborted and before each step of this one up to its commit.
   * The locator follows in any case: it never moves back, and a committed checkpoint without it would be issued again.
   */
  async writeBaselineCheckpoint(epoch: number, opId: string, beforeWrite?: () => void): Promise<{ seq: number; snapshot: SerializedBaselineSnapshot }> {
    return this.withReports(() => this.issueCheckpoint(epoch, opId, beforeWrite), true);
  }

  private async issueCheckpoint(epoch: number, opId: string, beforeWrite: () => void = () => {}) {
    // Checkpoint creation replays the whole log, never an extension of a cached hint. Like every grant, it refuses a fenced ledger.
    let audited = await this.readLedger("full");
    const completed = this.finished(audited, opId);
    if (audited.superseded.has(opId)) throw new SupersededByEpochError(audited.state.epoch);
    if (!completed && epoch > (audited.state.logASeq ? audited.state.epoch : 1)) {
      throw new PreconditionFailedError("Checkpoint epoch ahead of ledger");
    }
    if (audited.state.witnessedSeq !== audited.state.logASeq || audited.state.orphanedDecisions.size) {
      beforeWrite();
      await this.reconcilePendingDecisions(audited.state.epoch);
      audited = await this.readLedger("full");
    }
    if (this.checkpoints) {
      // A later issuance retires abandoned manifests before taking its image.
      // A retry of this issuance reuses the exact witnessed proposal below.
      const abandoned = [...audited.proposals.values()].filter(({ entry }) =>
        entry.op_type === "BASELINE_CHECKPOINT" && entry.op_id !== opId && !audited.decisionMap.has(entry.op_id));
      for (const { entry } of abandoned) {
        if (audited.superseded.has(entry.op_id)) {
          await this.checkpoints.retire(entry.op_id);
          continue;
        }
        beforeWrite();
        const result = await this.tryAbortGrant({ epoch: audited.state.epoch, op_id: entry.op_id, ref_seq: entry.seq });
        if (!result.sealed) {
          if (result.reason === "no_signing_key") throw new DecisionSigningKeyError("Decision signing key required");
          await this.checkpoints.retire(entry.op_id);
        }
      }
      if (abandoned.length) audited = await this.readLedger("full");
    }
    const cur = audited.state;
    if (cur.witnessedSeq !== cur.logASeq || cur.orphanedDecisions.size) {
      throw new UnwitnessedPrefixError("Checkpoint requires witnessed prefix");
    }
    beforeWrite();
    let snapshot = serialize(cur);
    const params = { epoch: Math.max(epoch, cur.epoch), op_id: opId, op_type: "BASELINE_CHECKPOINT" as const };
    checkIds(params);
    parseBaseline(snapshot, cur.logASeq + 1, cur.witnessedSeq);
    const stored = audited.proposals.get(opId);
    let prop;
    if (this.checkpoints && stored) {
      if (stored.entry.op_type !== params.op_type) throw new PreconditionFailedError("Conflicting checkpoint retry");
      snapshot = (await this.checkpoints.load(stored.payload, stored.entry, cur.witnessedSeq)).snapshot;
      prop = stored;
    } else {
      prop = this.checkpoints
        ? await this.storeProposal({ ...params, payload: await this.checkpoints.prepare(snapshot, audited.entries, opId, params.epoch, audited.superseded) }, audited)
        : await this.proposeGrant({ ...params, payload: snapshot });
    }
    beforeWrite();
    const committed = await this.commitGrant({
      epoch: Math.max(epoch, cur.epoch),
      op_id: opId,
      ref_seq: prop.entry.seq,
    });
    if (!committed.witnessed) {
      throw new RecoveryFailClosedError(`Baseline checkpoint ${opId} failed to witness`);
    }
    if (this.checkpoints) {
      try { await this.checkpoints.publish(prop.entry.seq, committed.entry); }
      catch { this.reader.cache.report({ kind: "write", sequence: committed.entry.seq, size: 0 }); }
    } else await this.reader.cache.save(committed.entry.seq, committed.entry.entry_hash, this.options.cipher);
    return { seq: committed.entry.seq, snapshot };
  }

  /**
   * Complete orphaned decisions and witness the tail. Signed ledgers discover
   * candidates via pending markers and open proposals after a verified prefix.
   */
  async reconcilePendingDecisions(_currentEpoch: number): Promise<{ drivenCommits: string[]; drivenAborts: string[] }> {
    // The verified Log A epoch determines supersession. Keep the caller argument for compatibility.
    return this.withReports(() => this.reconcile());
  }

  private async reconcile() {
    if (this.payloadFailure) throw this.payloadFailure;
    const drivenCommits: string[] = [];
    const drivenAborts: string[] = [];

    let failure: unknown;
    const lock = await acquireReconcileLock(this.logA, () => this.now());
    try {
      const initial = await this.readLedger("window", "discover");
      // Validate every reference before appending any orphan. The chain and
      // each witnessed proposal digest were verified by readLedger.
      for (const dec of initial.state.orphanedDecisions.values()) {
        if (!dec.ref_seq) continue; // Pre-PROPOSE intent ABORT.
        const prop = initial.proposals.get(dec.op_id)?.entry;
        if (prop?.kind !== "PROPOSE" || prop.seq !== dec.ref_seq ||
            (dec.decision === "COMMIT" && dec.ref_seq > height(initial.history))) {
          throw new RecoveryFailClosedError("Orphaned decision proposal mismatch");
        }
      }
      // A full replay already verified every proposal. Carry that prefix
      // through conditional appends without rediscovering a failed locator.
      let fullPrefix: Prefix | undefined = this.checkpoints && !initial.boundary ? initial : undefined;
      const ordered = [...initial.state.orphanedDecisions.values()].sort((a, b) =>
        initial.decisionMap.get(a.op_id)!.epoch - initial.decisionMap.get(b.op_id)!.epoch ||
        (a.ref_seq ?? Infinity) - (b.ref_seq ?? Infinity) ||
        (a.op_id < b.op_id ? -1 : a.op_id > b.op_id ? 1 : 0));
      for (const dec of ordered) {
        lock.check();
        const stored = await this.getDecision(dec.op_id);
        if (!stored) continue;
        if (stored.hash !== initial.decisionMap.get(dec.op_id)?.hash || canonicalJson(stored.record) !== canonicalJson(dec)) {
          throw new RecoveryFailClosedError("Orphaned decision changed during reconciliation");
        }
        const appended = await this.appendLogA({
          epoch: stored.epoch,
          kind: dec.decision, op_id: dec.op_id, ref_seq: dec.ref_seq,
          ref_intent_id: dec.ref_intent_id, decision_hash: stored.hash,
        }, fullPrefix).catch(error => {
          if (!(error instanceof SupersededByEpochError)) throw error;
          return null;
        });
        if (!appended) { fullPrefix = undefined; continue; }
        if (fullPrefix) fullPrefix = appended.prefix.boundary ? undefined : appended.prefix;
      }
      const prefix = initial.state.orphanedDecisions.size
        ? await this.readLedger("window", fullPrefix ? "full" : "discover") : initial;
      const pending = prefix.entries.slice(height(prefix.history) - (prefix.boundary?.seq ?? 0));
      if (pending.length) {
        lock.check();
        await this.cover(pending.at(-1)!, prefix);
      }
      for (const entry of pending) {
        await this.retire(entry);
        if (entry.kind === "COMMIT") drivenCommits.push(entry.op_id);
        if (entry.kind === "ABORT") drivenAborts.push(entry.op_id);
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await lock.release();
      } catch (cause) {
        if (failure === undefined) throw cause;
        if (failure instanceof Error && Object.isExtensible(failure)) failure.cause = cause;
      }
    }

    return { drivenCommits, drivenAborts };
  }

  /**
   * Fail-closed deterministic ledger reconstruction from Baseline Checkpoint + Log A + Witness B + decisions/*.json.
   */
  async reconstruct(): Promise<ReconstructedLedgerState> {
    try {
      return (await this.readLedger()).state;
    } catch (error) {
      if (error instanceof RecoveryFailClosedError) throw error;
      throw new RecoveryFailClosedError("Ledger reconstruction failed");
    }
  }

  /**
   * Explicit full-history verification, including mutations below the last checkpoint and the contents of every checkpoint.
   * Nothing else takes the audit fence down, because nothing else reads all of that.
   */
  async audit() {
    return (await this.readLedger("audit")).state;
  }

  private async signedPrefix(attempt: { sequence: number }, budget?: WitnessBudget) {
    const checkpoints = this.checkpoints!;
    const hint = await checkpoints.latest().catch(error => {
      // Only the locator is optional. An unavailable authority must still propagate.
      if (!(error instanceof StorageUnavailableError)) throw error;
      this.reader.cache.missing(0);
      return null; // Already reported the failed read.
    });
    if (!hint) return hint;
    attempt.sequence = hint.proposal;
    const obj = await this.logA.get(entryKey(hint.proposal));
    if (!obj) throw new RecoveryFailClosedError("Checkpoint proposal missing");
    const proposal = decode(obj.body);
    if (proposal.seq !== hint.proposal || proposal.kind !== "PROPOSE" || proposal.op_type !== "BASELINE_CHECKPOINT") {
      throw new RecoveryFailClosedError("Invalid checkpoint proposal");
    }
    const payload = await this.payload(proposal);
    const base = await checkpoints.load(payload, proposal, hint.commit);
    const seq = base.snapshot.checkpoint_seq;
    if (!seq) return; // Empty genesis has no overlap record.
    const boundary = await this.logA.get(entryKey(seq));
    if (!boundary) throw new RecoveryFailClosedError("Missing checkpoint boundary");
    const entry = decode(boundary.body);
    if (entry.seq !== seq || entry.entry_hash !== base.head) throw new RecoveryFailClosedError("Checkpoint boundary mismatch");
    const prefix = await this.reader.suffix(entry, budget);
    const commit = atSeq(prefix, hint.commit);
    if (atSeq(prefix, proposal.seq)?.entry_hash !== proposal.entry_hash ||
        commit?.kind !== "COMMIT" || commit.ref_seq !== proposal.seq || commit.op_id !== proposal.op_id ||
        commit.entry_hash !== hint.hash || commit.seq > height(prefix.history)) {
      throw new RecoveryFailClosedError("Unwitnessed checkpoint");
    }
    return { base, prefix, proposal, payload };
  }

  /** `window` starts from the last checkpoint if it can. `full` replays the whole log, and `audit` also reads superseded checkpoints. */
  private async readLedger(depth: "window" | "full" | "audit" = "window", reconciliation?: "discover" | "full") {
    return this.withReports(() => this.readPass(depth, reconciliation));
  }

  private async readPass(depth: "window" | "full" | "audit", reconciliation?: "discover" | "full") {
    if (this.checkpoints) {
      const observed = await this.fence!.read();
      if (depth !== "audit" && observed) throw new AuditFencedError(observed);
      let missingLocator = false;
      if (depth === "window" && reconciliation !== "full" && !this.checkpoints.uncovered.size) {
        const attempt = { sequence: 0 };
        let readSequence = 0;
        try {
          const window = await this.signedPrefix(attempt);
          if (window) {
            readSequence = window.proposal.seq;
            const result = await this.replay(false, window);
            if (!this.checkpoints.uncovered.size) {
              this.advance(window.prefix, result.state.witnessedSeq, window.base.operations);
              return result;
            }
          }
          // Before the first published checkpoint, repair can start at
          // the last fully verified state held by this same instance.
          const prior = this.audited;
          if (window === undefined && reconciliation && prior) {
            attempt.sequence = prior.boundary.seq;
            const prefix = await this.reader.suffix(prior.boundary);
            const result = await this.replay(false, { base: prior.base, prefix });
            if (!this.checkpoints.uncovered.size) return result;
          }
          missingLocator = window === undefined;
        } catch (error) {
          if (!canReplay(error)) throw error;
          this.reader.cache.fallback(error, attempt.sequence, readSequence);
        }
      }
      // Keep the last verified overlap available to concurrent withdrawals.
      const result = await this.replayAll(depth === "audit").catch(async error => {
        if (error instanceof LedgerIntegrityError) await this.fence!.raise(error);
        throw error;
      });
      if (missingLocator) this.reportMissingLocator(result);
      await this.fence!.clear(observed);
      this.audited = undefined;
      const boundary = result.entries.at(-1);
      if (boundary && boundary.seq === result.state.witnessedSeq && !result.state.orphanedDecisions.size) {
        const base = capture(structuredClone(serialize(result.state)), result.entries);
        this.audited = { boundary, base };
        if (!this.active || boundary.seq >= this.active.boundary.seq) {
          this.active = { boundary, operations: structuredClone(base.operations) };
        }
      }
      return result;
    }
    while (this.priming) await this.priming;
    if (!this.allowPrime) return this.replay();
    this.allowPrime = false;
    let release!: () => void;
    this.priming = new Promise<void>(resolve => { release = resolve; });
    try {
      return await this.primeAndReplay();
    } finally {
      this.priming = undefined;
      release();
    }
  }

  private async primeAndReplay() {
    const { cache } = this.reader;
    const missingCache = await cache.prime(this.options.cipher);
    try {
      const result = await this.replay(missingCache);
      // The anchor alone cannot vouch for cached decisions and payloads.
      cache.accept();
      return result;
    } catch (error) {
      if (!(error instanceof RecoveryFailClosedError) || error instanceof StorageAuthError ||
          error instanceof StorageUnavailableError || error instanceof WitnessReadError) {
        // Verification was interrupted. Discard unverified bytes quietly and
        // allow a later cold read to try the bundle again.
        this.allowPrime = this.reader.discardPrimedCache(false);
        throw error;
      }
      if (!this.reader.discardPrimedCache()) throw error;
      return this.replay();
    }
  }

  private async scopedDecisions(entries: LogAEntry[], base: Checkpoint, restricting: boolean) {
    const keys = new Set(entries.filter(e => e.kind === "COMMIT" || e.kind === "ABORT").map(e => decisionKey(e.op_id)));
    // A withdrawal needs sequenced proofs, never pending decisions.
    if (restricting) return this.reader.cache.fetchAll([...keys].map(key => ({ key })));
    const candidates = new Set<string>();
    for (const key of await this.logA.list("pending/")) {
      const id = /^pending\/(.+)\.json$/.exec(key)?.[1];
      if (!id) throw new RecoveryFailClosedError("Malformed pending decision key");
      if (!base.operations.decided.has(id)) candidates.add(decisionKey(id));
    }
    // Probe unresolved proposals on both sides of the boundary even if a
    // pending marker was lost. Intent-only ABORTs still need registration.
    for (const entry of entries) if (entry.kind === "PROPOSE") candidates.add(decisionKey(entry.op_id));
    for (const prop of base.open) candidates.add(decisionKey(prop.op_id));
    const decisions = await this.reader.cache.fetchAll([...keys].map(key => ({ key })));
    await mapReads([...candidates].filter(key => !keys.has(key)), async key => {
      const obj = await this.logA.get(key);
      if (obj) decisions.set(key, obj);
    });
    return decisions;
  }

  /**
   * B is read before Log A, so a checkpoint issued in between covers more than that look at B showed. It was proposed only after B held
   * all of it. So the next full read has to find everything that it covers, in both stores. Otherwise a record is lost. This also holds
   * if a window met the checkpoint, if a full read was interrupted since, and if another read of this process met it meanwhile.
   */
  private async replayAll(everyImage: boolean) {
    for (let looks = 0; looks < 5; looks++) {
      try {
        const result = await this.replay(false, undefined, false, everyImage);
        if (!this.checkpoints!.uncovered.size) return result;
      } catch (error) { if (!(error instanceof UncoveredCheckpointError)) throw error; }
    }
    throw new WitnessReadError("New checkpoints kept coming during the read");
  }

  private async replay(missingCache = false, window?: {
    prefix: Prefix; base: Checkpoint; proposal?: LogAEntry; payload?: Record<string, unknown>;
  }, restricting = false, everyImage = false) {
    const { cache } = this.reader;
    // Taken before B is read. A checkpoint that another read meets meanwhile may cover more than this one sees.
    const uncovered = window ? [] : [...this.checkpoints?.uncovered ?? []];
    const { entries, history, boundary } = window?.prefix ?? await this.reader.read();
    const offset = boundary?.seq ?? 0;
    if (!cache.verifyAnchor(entries, history)) throw new RecoveryFailClosedError("Invalid cache anchor");
    const logASeq = offset + entries.length;
    const witnessedSeq = height(history);
    for (const [key, covered] of uncovered) {
      if (witnessedSeq < covered.seq || entries[covered.seq - 1]?.entry_hash !== covered.head) throw new LedgerIntegrityError(covered.message);
      // Met again since this read began: that one needs a read of its own.
      if (this.checkpoints!.uncovered.get(key) === covered) this.checkpoints!.uncovered.delete(key);
    }
    const decisionMap = new Map<string, VerifiedDecision>();
    const decisions = window ? await this.scopedDecisions(entries, window.base, restricting)
      : await cache.fetchAll(await cache.inventory("decisions/"));
    let checked = 0;
    for (const [dk, obj] of decisions) {
      // Yield during large audits so a restriction can use the verified overlap.
      if (++checked % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      const decision = this.readDecision(dk, obj);
      if (decision) decisionMap.set(decision.record.op_id, decision);
      else decisions.delete(dk);
    }
    const records = window ? [...window.base.open, ...entries] : entries;
    const required = new Set(records.flatMap(e => e.payload_blob_key && e.seq !== window?.proposal?.seq ? [e.payload_blob_key] : []));
    const blobs = await cache.fetchAll(window ? [...required].map(key => ({ key })) :
      (await cache.inventory("payloads/")).filter(({ key }) => required.has(key)));

    const proposals = new Map<string, { entry: LogAEntry; payload: Record<string, unknown> }>();
    const baselines = new Map<string, SerializedBaselineSnapshot>();
    const images = new Map<string, { manifest: SignedManifest; proposal: LogAEntry }>();
    const sequencedDecisions = new Set<string>();
    const aborts = new Set<string>();
    const pendingLogACommits = new Set<string>();

    for (const e of records) {
      if (e.kind === "PROPOSE") {
        if (proposals.has(e.op_id) || (e.seq > offset && window?.base.operations.proposed.has(e.op_id))) {
          throw new LedgerIntegrityError(`Duplicate PROPOSE for op_id ${e.op_id} at seq ${e.seq}`);
        }
        const payload = e.seq === window?.proposal?.seq ? window.payload! : await this.payload(e, blobs);
        if (e.op_type === "BASELINE_CHECKPOINT") {
          if (e.seq === window?.proposal?.seq) {
            baselines.set(e.op_id, window.base.snapshot);
          } else if (this.checkpoints) {
            const manifest = this.checkpoints.verify(payload, e, witnessedSeq);
            const seq = manifest.checkpoint_seq;
            const anchor = seq === offset ? boundary : entries[seq - offset - 1];
            if (manifest.head !== (seq === 0 ? GENESIS_HASH : anchor?.entry_hash)) {
              throw new LedgerIntegrityError("Signed baseline hash mismatch");
            }
            images.set(e.op_id, { manifest, proposal: e });
          } else baselines.set(e.op_id, parseBaseline(payload, e.seq, witnessedSeq));
        }
        const key = e.payload_blob_key;
        if (key && blobs.has(key)) cache.remember(key, blobs.get(key)!);
        proposals.set(e.op_id, { entry: e, payload });
      } else if (e.kind === "COMMIT" || e.kind === "ABORT") {
        if (sequencedDecisions.has(e.op_id) || window?.base.operations.decided.has(e.op_id)) {
          throw new LedgerIntegrityError(`Duplicate sequenced decision for op_id ${e.op_id} at seq ${e.seq}`);
        }
        sequencedDecisions.add(e.op_id);
        const mutex = decisionMap.get(e.op_id);
        this.checkDecision(e, mutex, e.ref_seq ? proposals.get(e.op_id)?.entry.entry_hash : undefined);
        if (e.kind === "ABORT") {
          const prop = proposals.get(e.op_id);
          if (e.ref_seq && e.ref_seq !== prop?.entry.seq) {
            throw new LedgerIntegrityError(`ABORT ${e.op_id} ref_seq mismatch: expected ${prop?.entry.seq}`);
          }
          aborts.add(e.op_id);
        } else {
          const prop = proposals.get(e.op_id);
          if (!prop || e.ref_seq !== prop.entry.seq || prop.entry.seq >= e.seq || e.epoch < prop.entry.epoch) {
            throw new LedgerIntegrityError(`COMMIT ${e.op_id} invalid proposal association at seq ${e.seq}`);
          }
          if (e.seq > witnessedSeq) {
            pendingLogACommits.add(e.op_id);
          }
        }
      }
    }

    const orphanedDecisions = new Map<string, DecisionMutex>();
    const superseded = new Set<string>();
    const currentEpoch = entries.at(-1)?.epoch ?? boundary?.epoch ?? 0;
    for (const [opId, { record, epoch, proposalHash }] of decisionMap.entries()) {
      if (!sequencedDecisions.has(opId)) {
        const prop = proposals.get(opId)?.entry;
        if (epoch < currentEpoch || (record.ref_seq && (prop?.seq !== record.ref_seq || prop.entry_hash !== proposalHash))) {
          if (epoch < currentEpoch) superseded.add(opId);
          this.reportDecision(decisionKey(opId), record.ref_seq);
          decisionMap.delete(opId);
          continue;
        }
        orphanedDecisions.set(opId, record);
        if (record.decision === "COMMIT") {
          pendingLogACommits.add(opId);
        }
      }
    }

    const state: ReconstructedLedgerState = {
      pendingEpoch: logASeq === witnessedSeq + 1 && entries.at(-1)?.kind === "RESTRICT" && entries.at(-1)?.op_type === "EPOCH_INCREMENT",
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
      orphanedDecisions,
    };

    // Find latest witnessed BASELINE_CHECKPOINT (if any) to hydrate state cleanly before incremental replay
    let selected = window?.base.snapshot;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      if (e.kind === "COMMIT" && e.seq <= witnessedSeq && !aborts.has(e.op_id)) {
        // The state comes from the newest image alone, so it is the only one downloaded.
        const image = images.get(e.op_id);
        images.delete(e.op_id);
        const snap = image ? (await this.checkpoints!.restore(image.manifest, image.proposal, witnessedSeq)).snapshot : baselines.get(e.op_id);
        if (snap) {
          if (missingCache) cache.missing(e.seq);
          selected = snap;
          break;
        }
      }
    }
    for (const [opId, { manifest, proposal }] of images) {
      // Reconciliation witnesses a pending commit next. What B holds counts as verified, so its image has to be whole.
      if (!everyImage && !pendingLogACommits.has(opId)) continue;
      await this.checkpoints!.restore(manifest, proposal, witnessedSeq);
      images.delete(opId);
    }
    // The others are not downloaded, but none of their segments may be gone. A withdrawal depends on none of them and does not wait for it.
    if (!restricting) await this.checkpoints?.requireSegments([...images.values()].map(({ manifest }) => manifest));

    let startIndex = 0;
    if (selected) {
      const snap = selected;
      if (snap.checkpoint_seq < offset) throw new RecoveryFailClosedError("Older baseline requires full replay");
      startIndex = snap.checkpoint_seq - offset;
      state.epoch = snap.epoch;
      for (const ed of snap.withdrawnEditions) state.withdrawnEditions.add(ed);
      for (const cp of snap.withdrawnCopies) state.withdrawnCopies.add(cp);
      for (const ord of snap.deletedOrders) state.deletedOrders.add(ord);
      for (const ap of snap.consumedApprovals) state.consumedApprovals.add(ap);
      for (const ed of snap.editions) state.editions.set(ed.edition_id, ed);
      for (const [bk, bv] of snap.batches) state.batches.set(bk, bv);
      for (const [ck, cv] of snap.credentialMappings) state.credentialMappings.set(ck, cv);
    }
    const withdrawnEditionAtSeq = new Map(window?.base.editions);
    const withdrawnCopyAtSeq = new Map(window?.base.copies);

    // Seed exact withdrawal sequence numbers from entries before startIndex (with checkpoint_seq fallback if pruned)
    for (let i = 0; i < startIndex && i < entries.length; i++) {
      const e = entries[i]!;
      if (e.kind === "RESTRICT") {
        const p = e.payload ?? {};
        const opType = RestrictingOpTypeSchema.parse(e.op_type);
        if (opType === "WITHDRAW_EDITION") withdrawnEditionAtSeq.set(String(p.edition_id), e.seq);
        else if (opType === "WITHDRAW_COPY") withdrawnCopyAtSeq.set(String(p.copy_id), e.seq);
      }
    }
    for (const edId of state.withdrawnEditions) {
      if (!withdrawnEditionAtSeq.has(edId)) withdrawnEditionAtSeq.set(edId, startIndex + offset);
    }
    for (const cpId of state.withdrawnCopies) {
      if (!withdrawnCopyAtSeq.has(cpId)) withdrawnCopyAtSeq.set(cpId, startIndex + offset);
    }

    for (let i = startIndex; i < entries.length; i++) {
      const e = entries[i]!;
      if (e.epoch > state.epoch) state.epoch = e.epoch;

      if (e.kind === "RESTRICT") {
        const p = e.payload ?? {};
        const opType = RestrictingOpTypeSchema.parse(e.op_type);
        if (opType === "WITHDRAW_EDITION") {
          const edId = String(p.edition_id);
          state.withdrawnEditions.add(edId);
          withdrawnEditionAtSeq.set(edId, e.seq);
        } else if (opType === "WITHDRAW_COPY") {
          const cpId = String(p.copy_id);
          state.withdrawnCopies.add(cpId);
          withdrawnCopyAtSeq.set(cpId, e.seq);
        } else if (opType === "DELETE_ORDER") state.deletedOrders.add(String(p.order_id));
        else if (opType === "EPOCH_INCREMENT") state.epoch = Math.max(state.epoch, Number(p.new_epoch));
        continue;
      }

      if (e.kind === "COMMIT" && e.seq <= witnessedSeq && !aborts.has(e.op_id)) {
        const prop = proposals.get(e.op_id)!;
        if (prop.entry.op_type === "BASELINE_CHECKPOINT") continue;
        const p = prop.payload;
        if (prop.entry.op_type === "EDITION_POINTER_SET") {
          const editionId = String(p.edition_id);
          const wdSeq = withdrawnEditionAtSeq.get(editionId) ?? 0;
          // Withdrawal precedence: a pointer proposed BEFORE a withdrawal CANNOT revive or override it!
          if (prop.entry.seq > wdSeq) {
            state.editions.set(editionId, {
              edition_id: editionId,
              bundle_sha256: String(p.bundle_sha256),
              min_shell_version: String(p.min_shell_version),
              publication_rev: Number(p.publication_rev),
              release_epoch: Number(p.release_epoch),
              approval_id: typeof p.approval_id === "string" ? p.approval_id : undefined,
            });
          }
          if (typeof p.approval_id === "string") state.consumedApprovals.add(p.approval_id);
        } else if (prop.entry.op_type === "REINSTATE_EDITION") {
          const edId = String(p.edition_id);
          const wdSeq = withdrawnEditionAtSeq.get(edId) ?? 0;
          // Stale reinstatement proposed BEFORE a newer withdrawal MUST NOT reverse the newer withdrawal!
          if (prop.entry.seq > wdSeq) {
            state.withdrawnEditions.delete(edId);
          }
        } else if (prop.entry.op_type === "REINSTATE_COPY") {
          const cpId = String(p.copy_id);
          const wdSeq = withdrawnCopyAtSeq.get(cpId) ?? 0;
          if (prop.entry.seq > wdSeq) {
            state.withdrawnCopies.delete(cpId);
          }
        } else if (prop.entry.op_type === "BATCH_MINTED") {
          state.batches.set(String(p.batch_id), p);
        } else if (prop.entry.op_type === "CREDENTIAL_MAPPED") {
          state.credentialMappings.set(String(p.credential_hash), p);
        }
      }
    }

    for (const [key, obj] of decisions) cache.remember(key, obj);
    return { state, entries, history, decisionMap, boundary, proposals, superseded };
  }
}
