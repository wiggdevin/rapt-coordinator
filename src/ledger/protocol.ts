import type { LogAEntry, WitnessHead } from "../contract/jan-v1-contract.js";
import { z } from "zod";
import { LogAEntrySchema, RestrictingOpTypeSchema, type RestrictingOpType } from "../contract/jan-v1-contract.js";
import { canonicalJson, sha256Hex, type ConditionalObjectStore, type StoredObject, type WitnessStore } from "./wal.js";
import { LedgerCache, type CacheEvent } from "./cache.js";
import { LedgerIntegrityError, WitnessRegressionError, WitnessReadError, RecoveryFailClosedError, StorageUnavailableError } from "./errors.js";
import { mapReads } from "./parallel.js";

export const GENESIS_HASH = "0".repeat(64);
export function entryKey(seq: number) {
  return `log/seq-${String(seq).padStart(12, "0")}.json`;
}

export function toWitness(entry: LogAEntry): WitnessHead {
  return { seq: entry.seq, epoch: entry.epoch, head_hash: entry.entry_hash, updated_at: entry.ts };
}

export function checkWitness(entry: LogAEntry | undefined, record: WitnessHead, source?: WitnessStore) {
  if (!entry || entry.seq !== record.seq || entry.epoch !== record.epoch ||
      entry.entry_hash !== record.head_hash || entry.ts !== record.updated_at) {
    throw new LedgerIntegrityError(`Witness B head_hash mismatch at seq ${record.seq}`);
  }
  source?.acceptVersion?.(record);
}

export function checkIds(data: Record<string, unknown>) {
  for (const [name, id] of Object.entries(data)) {
    if (name.endsWith("_id") && typeof id === "string" && (!id.trim() || /[\u0000-\u001f\ud800-\udfff\ufffe\uffff]/u.test(id))) {
      throw new LedgerIntegrityError("Invalid ledger identifier");
    }
  }
}

export const RestrictPayloadSchemas: Record<RestrictingOpType, z.ZodTypeAny> = {
  WITHDRAW_EDITION: z.object({ edition_id: z.string().min(1) }).passthrough(),
  WITHDRAW_COPY: z.object({ copy_id: z.string().min(1) }).passthrough(),
  DELETE_ORDER: z.object({ order_id: z.string().min(1) }).passthrough(),
  EPOCH_INCREMENT: z.object({ new_epoch: z.number().int().positive() }).passthrough(),
};

export function checkEpoch(entry: Pick<LogAEntry, "op_type" | "epoch" | "payload">) {
  if (entry.op_type !== "EPOCH_INCREMENT") return;
  const next = entry.payload?.new_epoch;
  if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 1 || next > entry.epoch) {
    throw new LedgerIntegrityError("Invalid epoch increment");
  }
}

export function decode(body: string) {
  try {
    const entry = LogAEntrySchema.parse(JSON.parse(body));
    checkIds(entry);
    checkEpoch(entry);
    if (entry.kind === "RESTRICT") {
      const type = RestrictingOpTypeSchema.parse(entry.op_type);
      RestrictPayloadSchemas[type].parse(entry.payload);
    }
    if (entry.payload) checkIds(entry.payload);
    const { entry_hash, ...rest } = entry;
    if (sha256Hex(canonicalJson(rest)) !== entry_hash) throw new LedgerIntegrityError("Corrupt entry_hash");
    return entry;
  } catch (error) {
    if (error instanceof RecoveryFailClosedError) throw error;
    throw new LedgerIntegrityError("Invalid Log A entry or digest");
  }
}

export interface Prefix {
  entries: LogAEntry[];
  history: WitnessHead[];
  unavailable?: boolean;
  boundary?: LogAEntry;
  related?: LogAEntry[];
}

export function height(history: WitnessHead[]) {
  return history.at(-1)?.seq ?? 0;
}

export function atSeq(prefix: Prefix, seq: number) {
  if (prefix.boundary && seq <= prefix.boundary.seq) return prefix.related?.find(e => e.seq === seq);
  return prefix.entries[seq - (prefix.boundary?.seq ?? 0) - 1];
}

// One budget follows the restriction across retries. Only witness reads
// debit it, including their pagination, sleeps and in-flight requests.
export class WitnessBudget {
  constructor(public remaining: number) {}
  get expired() { return this.remaining <= 0; }
}

async function observe<T>(budget: WitnessBudget | undefined, read: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (!budget) return read();
  const expired = new StorageUnavailableError("Witness preflight deadline");
  if (budget.expired) throw expired;
  const controller = new AbortController();
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(expired); // Custom stores may ignore cancellation.
      controller.abort();
    }, Math.ceil(budget.remaining));
  });
  try { return await Promise.race([read(controller.signal), timeout]); }
  finally {
    clearTimeout(timer!);
    budget.remaining -= performance.now() - started;
  }
}

/** Snapshot B before A. A may legally advance between the two observations. */
export class LogReader {
  readonly cache: LedgerCache;
  private prefix: LogAEntry[] = [];

  private knownHead?: WitnessHead;
  // A truncated log is evidence of loss even though its missing entry
  // prevents us from accepting the witness hash as a verified head.
  private truncated = false;

  constructor(private readonly log: ConditionalObjectStore, private readonly witness: WitnessStore,
    onCacheEvent?: (event: CacheEvent) => void, private readonly enforceHighWater = false) {
    this.cache = new LedgerCache(log, witness, onCacheEvent);
  }

  discardPrimedCache(report = true) {
    if (!this.cache.discard(report)) return false;
    this.knownHead = undefined;
    this.prefix = [];
    return true;
  }

  remember(entries: LogAEntry[]) {
    if (entries.length >= this.prefix.length) this.prefix = entries;
  }

  witnessed(head: WitnessHead) {
    if (!this.knownHead || head.seq > this.knownHead.seq) this.knownHead = { ...head };
  }

  private checkProgress(previous: WitnessHead | undefined, history: WitnessHead[]) {
    if (!this.enforceHighWater || !previous) return;
    const first = history[0]?.seq ?? 1;
    if (previous.seq < first) return; // A newer signed boundary supersedes this record.
    const observed = history[previous.seq - first];
    if (observed?.seq !== previous.seq || observed.head_hash !== previous.head_hash) {
      throw new WitnessRegressionError("Witness B regressed behind verified head");
    }
  }

  private async readEntries(items: { key: string; etag?: string }[]) {
    const objects: StoredObject[] = [];
    const entries = await mapReads(items, async (item, i) => {
      const object = await this.cache.read(item);
      objects[i] = object;
      return decode(object.body);
    });
    const accept = (through: number) => {
      for (const [i, entry] of entries.entries()) {
        if (entry.seq > through) break;
        this.cache.remember(items[i]!.key, objects[i]!);
      }
    };
    return { entries, accept };
  }

  // Inclusive overlap proves that neither store lost the verified boundary.
  async suffix(boundary: LogAEntry, budget?: WitnessBudget): Promise<Prefix> {
    if (!this.witness.getHistoryFrom || !this.log.listObjects) throw new LedgerIntegrityError("Range reads unavailable");
    const previous = this.knownHead;
    const history = await observe(budget, signal => this.witness.getHistoryFrom!(boundary.seq, signal));
    this.checkProgress(previous, history);
    if (!history.length) throw new LedgerIntegrityError("Witness B checkpoint missing");
    checkWitness(boundary, history[0]!, this.witness);
    return this.readSuffix(boundary, history);
  }

  // Only Class 1 can use the overlap without a live witness inventory.
  async readSuffix(boundary: LogAEntry, history?: WitnessHead[]): Promise<Prefix> {
    const items = await this.log.listObjects!("log/seq-", boundary.seq > 1 ? entryKey(boundary.seq - 1) : undefined);
    if (items[0]?.key !== entryKey(boundary.seq)) throw new LedgerIntegrityError("Log A checkpoint missing");
    const { entries: records, accept } = await this.readEntries(items);
    let prev = boundary;
    for (const [i, entry] of records.entries()) {
      if (entry.seq !== boundary.seq + i || items[i]!.key !== entryKey(entry.seq) ||
          (i === 0 ? entry.entry_hash !== boundary.entry_hash : entry.prev_hash !== prev.entry_hash) ||
          entry.epoch < prev.epoch) throw new LedgerIntegrityError("Invalid Log A checkpoint suffix");
      prev = entry;
    }
    if (!history) return { boundary, entries: records.slice(1), history: [], unavailable: true };
    for (const [i, head] of history.entries()) checkWitness(records[i], head, this.witness);
    this.witnessed(history.at(-1)!);
    accept(height(history));
    return { boundary, entries: records.slice(1), history };
  }

  async read(incremental = false, restricting = false, verifyFrom = Infinity, budget?: WitnessBudget): Promise<Prefix> {
    // Legacy head-only witnesses authenticate the full previous-hash chain.
    const previous = this.knownHead;
    let unavailable = false;
    let history: WitnessHead[];
    let head: WitnessHead | null | undefined;
    try {
      const first = Math.min(this.knownHead?.seq ?? 1, this.prefix.length, verifyFrom);
      history = await observe(budget, async signal => incremental && first > 1 && this.witness.getHistoryFrom
        ? this.witness.getHistoryFrom(first, signal)
        : this.witness.getHistory ? this.witness.getHistory(signal) : []);
      head = this.witness.getHistory ? history.at(-1) : await observe(budget, signal => this.witness.getHead(signal));
    } catch (error) {
      if (!restricting || !(error instanceof StorageUnavailableError)) {
        if (error instanceof RecoveryFailClosedError) throw error;
        throw new WitnessReadError("Witness B unreachable");
      }
      // Only Class 1 may proceed. Force a complete Log A inventory.
      unavailable = true;
      history = [];
      incremental = false;
      head = this.knownHead;
    }
    if (!unavailable) this.checkProgress(previous, history);
    const cached = this.prefix;
    const prior = incremental ? cached : [];
    const skip = Math.max(0, Math.min(prior.length, previous?.seq ?? 0, verifyFrom) - 1);
    const startAfter = this.log.listObjects && skip ? entryKey(skip) : undefined;
    const listing = await this.cache.inventory("log/seq-", startAfter);
    if (!startAfter) {
      for (let i = 0; i < skip; i++) {
        if (listing[i]?.key !== entryKey(i + 1)) throw new LedgerIntegrityError("Missing Log A prefix");
      }
    }
    const tail = startAfter ? listing : listing.slice(skip);
    if (prior.length && !tail.length) throw new LedgerIntegrityError("Log A tail truncated");
    const entries = prior.slice(0, skip);
    const { entries: decoded, accept } = await this.readEntries(tail);
    for (const [i, entry] of decoded.entries()) {
      const prev = entries.at(-1);
      if (entry.seq !== entries.length + 1 || tail[i]!.key !== entryKey(entry.seq)) {
        throw new LedgerIntegrityError("Sequence gap in Log A");
      }
      if (entry.prev_hash !== (prev?.entry_hash ?? GENESIS_HASH)) {
        throw new LedgerIntegrityError(`Hash-chain fork at seq ${entry.seq}`);
      }
      if (entry.epoch < (prev?.epoch ?? 0)) throw new LedgerIntegrityError(`Epoch regression at seq ${entry.seq}`);
      entries.push(entry);
    }
    if (incremental && entries.length < prior.length) throw new LedgerIntegrityError("Log A tail truncated");
    if ((head && head.seq > entries.length) || (unavailable && this.truncated)) {
      this.truncated = true;
      throw new LedgerIntegrityError("Log A truncated behind Witness B");
    }
    if (unavailable) {
      if (head) checkWitness(entries[head.seq - 1], head, this.witness);
    } else if (this.witness.getHistory) {
      for (const record of history) checkWitness(entries[record.seq - 1], record, this.witness);
    } else if (head) {
      checkWitness(entries[head.seq - 1], head, this.witness);
      history.push(...entries.slice(0, head.seq).map(toWitness));
    }
    if (!unavailable) this.truncated = false;
    if (head) {
      this.witnessed(head);
      accept(head.seq);
    }
    // A full read may discover that an unwitnessed COMMIT was lost. Drop
    // its cached slot only after checking B, without racing a fresher reader.
    if (!incremental && this.prefix === cached) this.prefix = entries;
    else this.remember(entries);
    return { entries, history, unavailable };
  }
}
