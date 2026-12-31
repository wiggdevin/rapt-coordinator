import type { LogAEntry, WitnessHead } from "../contract/jan-v1-contract.js";
import { z } from "zod";
import { LogAEntrySchema, RestrictingOpTypeSchema, type RestrictingOpType } from "../contract/jan-v1-contract.js";
import { canonicalJson, sha256Hex, type ConditionalObjectStore, type WitnessStore } from "./wal.js";
import { LedgerCache, type CacheEvent } from "./cache.js";
import { RecoveryFailClosedError, StorageUnavailableError } from "./errors.js";
import { mapReads } from "./parallel.js";

export const GENESIS_HASH = "0".repeat(64);
export function entryKey(seq: number) {
  return `log/seq-${String(seq).padStart(12, "0")}.json`;
}

export function toWitness(entry: LogAEntry): WitnessHead {
  return { seq: entry.seq, epoch: entry.epoch, head_hash: entry.entry_hash, updated_at: entry.ts };
}

export function checkWitness(entry: LogAEntry | undefined, record: WitnessHead) {
  if (!entry || entry.seq !== record.seq || entry.epoch !== record.epoch ||
      entry.entry_hash !== record.head_hash || entry.ts !== record.updated_at) {
    throw new RecoveryFailClosedError(`Witness B head_hash mismatch at seq ${record.seq}`);
  }
}

export function checkIds(data: Record<string, unknown>) {
  for (const [name, id] of Object.entries(data)) {
    if (name.endsWith("_id") && typeof id === "string" && !id.trim()) {
      throw new RecoveryFailClosedError("Invalid ledger identifier");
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
    throw new RecoveryFailClosedError("Invalid epoch increment");
  }
}

function decode(body: string) {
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
    if (sha256Hex(canonicalJson(rest)) !== entry_hash) throw new RecoveryFailClosedError("Corrupt entry_hash");
    return entry;
  } catch (error) {
    if (error instanceof RecoveryFailClosedError) throw error;
    throw new RecoveryFailClosedError("Invalid Log A entry or digest");
  }
}

export interface Prefix {
  entries: LogAEntry[];
  history: WitnessHead[];
  unavailable?: boolean;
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
    onCacheEvent?: (event: CacheEvent) => void) {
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

  async read(incremental = false, restricting = false, verifyFrom = Infinity): Promise<Prefix> {
    // Legacy head-only witnesses authenticate the full previous-hash chain.
    let unavailable = false;
    let history: WitnessHead[];
    let head: WitnessHead | null | undefined;
    try {
      history = this.witness.getHistory ? await this.witness.getHistory() : [];
      head = this.witness.getHistory ? history.at(-1) : await this.witness.getHead();
    } catch (error) {
      if (!restricting || !(error instanceof StorageUnavailableError)) {
        if (error instanceof RecoveryFailClosedError) throw error;
        throw new RecoveryFailClosedError("Witness B unreachable");
      }
      // Only Class 1 may proceed. Force a complete Log A inventory.
      unavailable = true;
      history = [];
      incremental = false;
      head = this.knownHead;
    }
    const cached = this.prefix;
    const prior = incremental ? cached : [];
    const skip = Math.max(0, Math.min(prior.length, verifyFrom) - 1);
    const startAfter = this.log.listObjects && skip ? entryKey(skip) : undefined;
    const listing = await this.cache.inventory("log/seq-", startAfter);
    if (!startAfter) {
      for (let i = 0; i < skip; i++) {
        if (listing[i]?.key !== entryKey(i + 1)) throw new RecoveryFailClosedError("Missing Log A prefix");
      }
    }
    const tail = startAfter ? listing : listing.slice(skip);
    if (prior.length && !tail.length) throw new RecoveryFailClosedError("Log A tail truncated");
    const entries = prior.slice(0, skip);
    const decoded = await mapReads(tail, async (item) => decode((await this.cache.read(item)).body));
    for (const [i, entry] of decoded.entries()) {
      const prev = entries.at(-1);
      if (entry.seq !== entries.length + 1 || tail[i]!.key !== entryKey(entry.seq)) {
        throw new RecoveryFailClosedError("Sequence gap in Log A");
      }
      if (entry.prev_hash !== (prev?.entry_hash ?? GENESIS_HASH)) {
        throw new RecoveryFailClosedError(`Hash-chain fork at seq ${entry.seq}`);
      }
      if (entry.epoch < (prev?.epoch ?? 0)) throw new RecoveryFailClosedError(`Epoch regression at seq ${entry.seq}`);
      entries.push(entry);
    }
    if ((head && head.seq > entries.length) || (unavailable && this.truncated)) {
      this.truncated = true;
      throw new RecoveryFailClosedError("Log A truncated behind Witness B");
    }
    if (unavailable) {
      if (head) checkWitness(entries[head.seq - 1], head);
    } else if (this.witness.getHistory) {
      for (const [index, record] of history.entries()) checkWitness(entries[index], record);
    } else if (head) {
      checkWitness(entries[head.seq - 1], head);
      history.push(...entries.slice(0, head.seq).map(toWitness));
    }
    if (!unavailable) this.truncated = false;
    if (head) this.witnessed(head);
    // A full read may discover that an unwitnessed COMMIT was lost. Drop
    // its cached slot only after checking B, without racing a fresher reader.
    if (!incremental && this.prefix === cached) this.prefix = entries;
    else this.remember(entries);
    return { entries, history, unavailable };
  }
}
