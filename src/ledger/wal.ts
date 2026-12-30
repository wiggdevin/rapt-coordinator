import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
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

export interface ConditionalObjectStore {
  get(key: string): Promise<StoredObject | null>;
  list(prefix: string): Promise<string[]>;
  putIfAbsent(key: string, body: string): Promise<StoredObject>;
  putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject>;
  deleteIfMatch(key: string, expectedEtag: string): Promise<void>;
}

export interface WitnessStore {
  getHead(): Promise<WitnessHead | null>;
  commitHead(head: WitnessHead): Promise<WitnessHead>;
}

export interface PayloadCipher {
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

/** Authenticated AES-256-GCM payload cipher for encrypted replayable non-PII Log A blobs. */
export class AesGcmPayloadCipher implements PayloadCipher {
  private readonly key: Buffer;
  constructor(secretKey32Bytes: Buffer) {
    if (secretKey32Bytes.length !== 32) {
      throw new Error("AesGcmPayloadCipher requires a 32-byte key");
    }
    this.key = secretKey32Bytes;
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ct: enc.toString("base64"),
    });
  }

  decrypt(ciphertext: string): string {
    const parsed = JSON.parse(ciphertext) as { alg?: string; iv?: string; tag?: string; ct?: string };
    if (parsed.alg !== "aes-256-gcm" || !parsed.iv || !parsed.tag || !parsed.ct) {
      throw new RecoveryFailClosedError("Invalid encrypted payload envelope");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(parsed.iv, "base64"));
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    const dec = Buffer.concat([decipher.update(Buffer.from(parsed.ct, "base64")), decipher.final()]);
    return dec.toString("utf8");
  }
}

export class PlaintextTestCipher implements PayloadCipher {
  encrypt(plaintext: string): string {
    return plaintext;
  }
  decrypt(ciphertext: string): string {
    return ciphertext;
  }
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

const RestrictPayloadSchemas: Record<RestrictingOpType, z.ZodTypeAny> = {
  WITHDRAW_EDITION: z.object({ edition_id: z.string().min(1) }).passthrough(),
  WITHDRAW_COPY: z.object({ copy_id: z.string().min(1) }).passthrough(),
  DELETE_ORDER: z.object({ order_id: z.string().min(1) }).passthrough(),
  EPOCH_INCREMENT: z.object({ new_epoch: z.number().int().positive() }).passthrough(),
};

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

export interface SerializedBaselineSnapshot {
  checkpoint_seq: number;
  epoch: number;
  withdrawnEditions: string[];
  withdrawnCopies: string[];
  deletedOrders: string[];
  consumedApprovals: string[];
  editions: ReconstructedEdition[];
  batches: Array<[string, Record<string, unknown>]>;
  credentialMappings: Array<[string, Record<string, unknown>]>;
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
  orphanedDecisions: Map<string, DecisionMutex>;
}

const GENESIS_HASH = "0".repeat(64);

/**
 * Asymmetric Two-Phase Write-Ahead Ledger (Target Architecture v2.7 — Astra 6.3 Verified).
 */
export class TwoPhaseLedger {
  constructor(
    private readonly logA: ConditionalObjectStore,
    private readonly witnessB: WitnessStore,
    private readonly options: {
      now?: () => Date;
      cipher?: PayloadCipher;
      primaryHook?: PrimaryDurableHook;
      maxAppendRetries?: number;
    } = {},
  ) {}

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  private cipher(): PayloadCipher {
    return this.options.cipher ?? new PlaintextTestCipher();
  }

  private async getLatestLogAEntry(): Promise<LogAEntry | null> {
    const keys = await this.logA.list("log/seq-");
    if (keys.length === 0) return null;
    const obj = await this.logA.get(keys[keys.length - 1]!);
    if (!obj) return null;
    return LogAEntrySchema.parse(JSON.parse(obj.body));
  }

  private computeEntryHash(fields: Omit<LogAEntry, "entry_hash">): string {
    return sha256Hex(canonicalJson(fields));
  }

  /** Appends sequentially with bounded CAS retry on concurrent 412 sequence contention. */
  private async appendLogA(
    partial: Omit<LogAEntry, "seq" | "prev_hash" | "entry_hash" | "ts">,
  ): Promise<LogAEntry> {
    const maxRetries = this.options.maxAppendRetries ?? 8;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const prev = await this.getLatestLogAEntry();
      if (prev && partial.epoch < prev.epoch) {
        throw new PreconditionFailedError(`Stale epoch ${partial.epoch} < current Log A epoch ${prev.epoch}`);
      }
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
      try {
        await this.logA.putIfAbsent(entryKey(seq), JSON.stringify(entry));
        return entry;
      } catch (err) {
        if (err instanceof PreconditionFailedError && attempt + 1 < maxRetries) {
          continue;
        }
        throw err;
      }
    }
    throw new PreconditionFailedError("Exceeded max concurrent Log A append retries");
  }

  async witnessEntry(entry: LogAEntry): Promise<WitnessHead> {
    return this.witnessB.commitHead({
      epoch: entry.epoch,
      seq: entry.seq,
      head_hash: entry.entry_hash,
      updated_at: this.now().toISOString(),
    });
  }

  async getDecision(opId: string): Promise<{ record: DecisionMutex; hash: string } | null> {
    const obj = await this.logA.get(decisionKey(opId));
    if (!obj) return null;
    const record = DecisionMutexSchema.parse(JSON.parse(obj.body));
    return { record, hash: sha256Hex(obj.body) };
  }

  async findProposalForOp(opId: string): Promise<LogAEntry | null> {
    const keys = await this.logA.list("log/seq-");
    for (const k of keys) {
      const obj = await this.logA.get(k);
      if (!obj) continue;
      const entry = LogAEntrySchema.parse(JSON.parse(obj.body));
      if (entry.kind === "PROPOSE" && entry.op_id === opId) {
        return entry;
      }
    }
    return null;
  }

  /** Decrypts and verifies the replayable payload blob for a given PROPOSE op_id. */
  async getProposalPayload(opId: string): Promise<Record<string, unknown> | null> {
    const prop = await this.findProposalForOp(opId);
    if (!prop || !prop.payload_blob_key || !prop.payload_sha256) return null;
    const blob = await this.logA.get(prop.payload_blob_key);
    if (!blob) {
      throw new RecoveryFailClosedError(`Missing replayable payload blob: ${prop.payload_blob_key}`);
    }
    if (sha256Hex(blob.body) !== prop.payload_sha256) {
      throw new RecoveryFailClosedError(`Corrupt payload blob digest for ${opId}`);
    }
    return JSON.parse(this.cipher().decrypt(blob.body)) as Record<string, unknown>;
  }

  async findSequencedDecisionForOp(opId: string): Promise<LogAEntry | null> {
    const keys = await this.logA.list("log/seq-");
    for (const k of keys) {
      const obj = await this.logA.get(k);
      if (!obj) continue;
      const entry = LogAEntrySchema.parse(JSON.parse(obj.body));
      if ((entry.kind === "COMMIT" || entry.kind === "ABORT") && entry.op_id === opId) {
        return entry;
      }
    }
    return null;
  }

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
    const serialized = canonicalJson(record);
    await this.logA.putIfAbsent(decisionKey(params.op_id), serialized);
    return { record, hash: sha256Hex(serialized) };
  }

  /** Class 1: Single-phase restricting op. Strictly validates payload & invokes PENDING_DURABLE hook first. */
  async recordRestriction(params: {
    epoch: number;
    op_id: string;
    op_type: RestrictingOpType;
    payload: Record<string, unknown>;
  }): Promise<{ entry: LogAEntry; witnessed: boolean; witnessHead?: WitnessHead }> {
    RestrictPayloadSchemas[params.op_type].parse(params.payload);

    if (this.options.primaryHook) {
      await this.options.primaryHook.markPendingDurable(params.op_type, params.payload);
    }

    const entry = await this.appendLogA({
      epoch: params.epoch,
      kind: "RESTRICT",
      op_id: params.op_id,
      op_type: params.op_type,
      payload: params.payload,
    });
    try {
      const witnessHead = await this.witnessEntry(entry);
      if (this.options.primaryHook) {
        await this.options.primaryHook.finalizeRestriction(params.op_type, params.payload, entry.seq);
      }
      return { entry, witnessed: true, witnessHead };
    } catch {
      return { entry, witnessed: false };
    }
  }

  /** Class 2 Phase 1: Propose granting op with encrypted replayable non-PII payload uploaded & verified first. */
  async proposeGrant(params: {
    epoch: number;
    op_id: string;
    op_type: GrantingOpType;
    payload: Record<string, unknown>;
  }): Promise<{ entry: LogAEntry; witnessHead: WitnessHead }> {
    const existingProp = await this.findProposalForOp(params.op_id);
    if (existingProp) {
      throw new PreconditionFailedError(`Duplicate PROPOSE for op_id ${params.op_id}`);
    }
    const encryptedPayload = this.cipher().encrypt(canonicalJson(params.payload));
    const payload_sha256 = sha256Hex(encryptedPayload);
    const payload_blob_key = payloadKey(params.op_id, payload_sha256);
    await this.logA.putIfAbsent(payload_blob_key, encryptedPayload);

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

  /** Class 2 Phase 2a: Irrevocable COMMIT via atomic decision mutex + sequenced entry + Witness B. */
  async commitGrant(params: {
    epoch: number;
    op_id: string;
    ref_seq: number;
  }): Promise<{ entry: LogAEntry; witnessed: boolean; witnessHead?: WitnessHead }> {
    const prop = await this.findProposalForOp(params.op_id);
    if (!prop || prop.seq !== params.ref_seq) {
      throw new PreconditionFailedError(`PROPOSE mismatch for op_id ${params.op_id} at ref_seq ${params.ref_seq}`);
    }
    if (params.epoch < prop.epoch) {
      throw new PreconditionFailedError(`COMMIT epoch ${params.epoch} < PROPOSE epoch ${prop.epoch}`);
    }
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
      return { entry, witnessed: false };
    }
  }

  /** Class 2 Phase 2b: Permanent ABORT via atomic decision mutex + dual-witnessed ABORT (post-PROPOSE or pre-PROPOSE). */
  async abortGrant(params: {
    epoch: number;
    op_id: string;
    ref_seq?: number;
    ref_intent_id?: string;
  }): Promise<{ entry: LogAEntry; witnessHead: WitnessHead }> {
    const existingProp = await this.findProposalForOp(params.op_id);
    if (existingProp && params.ref_seq !== existingProp.seq) {
      throw new PreconditionFailedError(
        `PROPOSE exists at seq ${existingProp.seq} for ${params.op_id}; ABORT must reference ref_seq=${existingProp.seq}`,
      );
    }
    if (!existingProp && !params.ref_intent_id) {
      throw new Error("Pre-PROPOSE abortGrant requires ref_intent_id");
    }

    const { hash } = await this.writeAtomicDecision({
      op_id: params.op_id,
      decision: "ABORT",
      ref_seq: existingProp ? existingProp.seq : undefined,
      ref_intent_id: existingProp ? undefined : params.ref_intent_id,
    });
    const entry = await this.appendLogA({
      epoch: params.epoch,
      kind: "ABORT",
      op_id: params.op_id,
      ref_seq: existingProp ? existingProp.seq : undefined,
      ref_intent_id: existingProp ? undefined : params.ref_intent_id,
      decision_hash: hash,
    });
    const witnessHead = await this.witnessEntry(entry);
    return { entry, witnessHead };
  }

  /** Writes a full signed/encrypted Baseline Checkpoint anchored via witnessed two-phase COMMIT. */
  async writeBaselineCheckpoint(epoch: number, opId: string): Promise<{ seq: number; snapshot: SerializedBaselineSnapshot }> {
    const cur = await this.reconstruct();
    const snapshot: SerializedBaselineSnapshot = {
      checkpoint_seq: cur.witnessedSeq,
      epoch: cur.epoch,
      withdrawnEditions: [...cur.withdrawnEditions].sort(),
      withdrawnCopies: [...cur.withdrawnCopies].sort(),
      deletedOrders: [...cur.deletedOrders].sort(),
      consumedApprovals: [...cur.consumedApprovals].sort(),
      editions: [...cur.editions.values()],
      batches: [...cur.batches.entries()],
      credentialMappings: [...cur.credentialMappings.entries()],
    };
    const prop = await this.proposeGrant({
      epoch: Math.max(epoch, cur.epoch),
      op_id: opId,
      op_type: "BASELINE_CHECKPOINT",
      payload: snapshot as unknown as Record<string, unknown>,
    });
    const committed = await this.commitGrant({
      epoch: Math.max(epoch, cur.epoch),
      op_id: opId,
      ref_seq: prop.entry.seq,
    });
    if (!committed.witnessed) {
      throw new RecoveryFailClosedError(`Baseline checkpoint ${opId} failed to witness`);
    }
    return { seq: committed.entry.seq, snapshot };
  }

  /**
   * Scans BOTH `decisions/*.json` (for orphaned decisions whose sequenced entry never appended)
   * AND `log/seq-*` (for unwitnessed COMMIT/ABORT entries), driving them forward to Log A + Witness B.
   */
  async reconcilePendingDecisions(currentEpoch: number): Promise<{ drivenCommits: string[]; drivenAborts: string[] }> {
    const drivenCommits: string[] = [];
    const drivenAborts: string[] = [];

    // 1. Repair orphaned atomic decisions in decisions/*.json missing a sequenced entry in Log A
    // Acquire conditional reconciliation lock to prevent concurrent reconcilers from appending duplicate COMMITs!
    const reconLockKey = "locks/wal-reconcile.json";
    let reconLockEtag: string | null = null;
    try {
      const locked = await this.logA.putIfAbsent(
        reconLockKey,
        JSON.stringify({ acquired_at: this.now().toISOString() }),
      );
      reconLockEtag = locked.etag;
    } catch (err) {
      if (err instanceof PreconditionFailedError) {
        return { drivenCommits, drivenAborts }; // Another reconciler holds the lock
      }
      throw err;
    }

    try {
      const decKeys = await this.logA.list("decisions/");
      for (const dk of decKeys) {
        const obj = await this.logA.get(dk);
        if (!obj) continue;
        const dec = DecisionMutexSchema.parse(JSON.parse(obj.body));
        const decHash = sha256Hex(obj.body);
        const existingSeq = await this.findSequencedDecisionForOp(dec.op_id);
        if (!existingSeq) {
          const latest = await this.getLatestLogAEntry();
          const epoch = Math.max(currentEpoch, latest?.epoch ?? 0);
          const appended = await this.appendLogA({
            epoch,
            kind: dec.decision,
            op_id: dec.op_id,
            ref_seq: dec.ref_seq,
            ref_intent_id: dec.ref_intent_id,
            decision_hash: decHash,
          });
          await this.witnessEntry(appended);
          if (dec.decision === "COMMIT") drivenCommits.push(dec.op_id);
          else drivenAborts.push(dec.op_id);
        }
      }

      // 2. Drive any sequenced COMMIT or ABORT beyond Witness B head forward to Witness B
      const witness = await this.witnessB.getHead();
      const witnessedSeq = witness?.seq ?? 0;
      const logKeys = await this.logA.list("log/seq-");
      for (const lk of logKeys) {
        const obj = await this.logA.get(lk);
        if (!obj) continue;
        const entry = LogAEntrySchema.parse(JSON.parse(obj.body));
        if (entry.seq > witnessedSeq && (entry.kind === "COMMIT" || entry.kind === "ABORT")) {
          await this.witnessEntry(entry);
          if (entry.kind === "COMMIT" && !drivenCommits.includes(entry.op_id)) drivenCommits.push(entry.op_id);
          if (entry.kind === "ABORT" && !drivenAborts.includes(entry.op_id)) drivenAborts.push(entry.op_id);
        }
      }
    } finally {
      if (reconLockEtag) {
        await this.logA.deleteIfMatch(reconLockKey, reconLockEtag).catch(() => undefined);
      }
    }

    return { drivenCommits, drivenAborts };
  }

  /**
   * Fail-closed deterministic ledger reconstruction from Baseline Checkpoint + Log A + Witness B + decisions/*.json.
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
    let prevEpoch = 0;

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
      if (entry.epoch < prevEpoch) {
        throw new RecoveryFailClosedError(`Epoch regression at seq ${entry.seq}: ${entry.epoch} < ${prevEpoch}`);
      }
      const { entry_hash, ...rest } = entry;
      if (this.computeEntryHash(rest) !== entry_hash) {
        throw new RecoveryFailClosedError(`Corrupt entry_hash at seq ${entry.seq}`);
      }
      entries.push(entry);
      expectedPrevHash = entry_hash;
      expectedSeq += 1;
      prevEpoch = entry.epoch;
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
        throw new RecoveryFailClosedError(`Witness B head_hash mismatch at seq ${witnessedSeq}`);
      }
    }

    // Load all atomic decisions and detect any orphaned decision without a sequenced Log A entry
    const decisionMap = new Map<string, { record: DecisionMutex; hash: string }>();
    const decKeys = await this.logA.list("decisions/");
    for (const dk of decKeys) {
      const obj = await this.logA.get(dk);
      if (!obj) continue;
      const record = DecisionMutexSchema.parse(JSON.parse(obj.body));
      decisionMap.set(record.op_id, { record, hash: sha256Hex(obj.body) });
    }

    const proposals = new Map<string, { entry: LogAEntry; payload: Record<string, unknown> }>();
    const sequencedDecisions = new Set<string>();
    const aborts = new Set<string>();
    const pendingLogACommits = new Set<string>();

    for (const e of entries) {
      if (e.kind === "PROPOSE") {
        if (proposals.has(e.op_id)) {
          throw new RecoveryFailClosedError(`Duplicate PROPOSE for op_id ${e.op_id} at seq ${e.seq}`);
        }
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
        const plaintext = this.cipher().decrypt(blob.body);
        proposals.set(e.op_id, {
          entry: e,
          payload: JSON.parse(plaintext) as Record<string, unknown>,
        });
      } else if (e.kind === "COMMIT" || e.kind === "ABORT") {
        if (sequencedDecisions.has(e.op_id)) {
          throw new RecoveryFailClosedError(`Duplicate sequenced decision for op_id ${e.op_id} at seq ${e.seq}`);
        }
        sequencedDecisions.add(e.op_id);
        const mutex = decisionMap.get(e.op_id);
        if (!mutex || mutex.record.decision !== e.kind || (e.decision_hash && mutex.hash !== e.decision_hash)) {
          throw new RecoveryFailClosedError(`Atomic decision mutex mismatch for ${e.op_id} at seq ${e.seq}`);
        }
        if (e.kind === "ABORT") {
          const prop = proposals.get(e.op_id);
          if (prop && e.ref_seq !== prop.entry.seq) {
            throw new RecoveryFailClosedError(`ABORT ${e.op_id} ref_seq mismatch: expected ${prop.entry.seq}`);
          }
          aborts.add(e.op_id);
        } else {
          const prop = proposals.get(e.op_id);
          if (!prop || e.ref_seq !== prop.entry.seq || prop.entry.seq >= e.seq || e.epoch < prop.entry.epoch) {
            throw new RecoveryFailClosedError(`COMMIT ${e.op_id} invalid proposal association at seq ${e.seq}`);
          }
          if (e.seq > witnessedSeq) {
            pendingLogACommits.add(e.op_id);
          }
        }
      }
    }

    const orphanedDecisions = new Map<string, DecisionMutex>();
    for (const [opId, { record }] of decisionMap.entries()) {
      if (!sequencedDecisions.has(opId)) {
        orphanedDecisions.set(opId, record);
        if (record.decision === "COMMIT") {
          pendingLogACommits.add(opId);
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
      orphanedDecisions,
    };

    // Find latest witnessed BASELINE_CHECKPOINT (if any) to hydrate state cleanly before incremental replay
    let startIndex = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      if (e.kind === "COMMIT" && e.seq <= witnessedSeq && !aborts.has(e.op_id)) {
        const prop = proposals.get(e.op_id);
        if (prop && prop.entry.op_type === "BASELINE_CHECKPOINT") {
          const snap = prop.payload as unknown as SerializedBaselineSnapshot;
          state.epoch = snap.epoch;
          for (const ed of snap.withdrawnEditions) state.withdrawnEditions.add(ed);
          for (const cp of snap.withdrawnCopies) state.withdrawnCopies.add(cp);
          for (const ord of snap.deletedOrders) state.deletedOrders.add(ord);
          for (const ap of snap.consumedApprovals) state.consumedApprovals.add(ap);
          for (const ed of snap.editions) state.editions.set(ed.edition_id, ed);
          for (const [bk, bv] of snap.batches) state.batches.set(bk, bv);
          for (const [ck, cv] of snap.credentialMappings) state.credentialMappings.set(ck, cv);
          // Replay strictly after the checkpoint's covered sequence (skipping already-applied ops <= checkpoint_seq)
          startIndex = snap.checkpoint_seq;
          break;
        }
      }
    }

    const withdrawnEditionAtSeq = new Map<string, number>();
    const withdrawnCopyAtSeq = new Map<string, number>();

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
      if (!withdrawnEditionAtSeq.has(edId)) withdrawnEditionAtSeq.set(edId, startIndex);
    }
    for (const cpId of state.withdrawnCopies) {
      if (!withdrawnCopyAtSeq.has(cpId)) withdrawnCopyAtSeq.set(cpId, startIndex);
    }

    for (let i = startIndex; i < entries.length; i++) {
      const e = entries[i]!;
      if (e.epoch > state.epoch) state.epoch = e.epoch;

      if (e.kind === "RESTRICT") {
        const p = e.payload ?? {};
        const opType = RestrictingOpTypeSchema.parse(e.op_type);
        RestrictPayloadSchemas[opType].parse(p);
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

    return state;
  }
}
