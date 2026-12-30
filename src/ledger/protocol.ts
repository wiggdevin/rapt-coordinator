import type { LogAEntry, WitnessHead } from "../contract/jan-v1-contract.js";
import { LogAEntrySchema } from "../contract/jan-v1-contract.js";
import { canonicalJson, sha256Hex, type ConditionalObjectStore, type WitnessStore } from "./wal.js";
import { LedgerCache } from "./cache.js";
import { RecoveryFailClosedError } from "./errors.js";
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

function decode(body: string) {
  try {
    const entry = LogAEntrySchema.parse(JSON.parse(body));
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
}

/** Snapshot B before A. A may legally advance between the two observations. */
export class LogReader {
  readonly cache: LedgerCache;
  private prefix: LogAEntry[] = [];

  constructor(private readonly log: ConditionalObjectStore, private readonly witness: WitnessStore) {
    this.cache = new LedgerCache(log, witness);
  }

  remember(entries: LogAEntry[]) {
    if (entries.length >= this.prefix.length) this.prefix = entries;
  }

  proposal(id: string) {
    return this.prefix.find((e) => e.kind === "PROPOSE" && e.op_id === id);
  }

  async read(incremental = false): Promise<Prefix> {
    // Legacy head-only witnesses authenticate the full previous-hash chain.
    let history: WitnessHead[];
    let head: WitnessHead | null | undefined;
    try {
      history = this.witness.getHistory ? await this.witness.getHistory() : [];
      head = this.witness.getHistory ? history.at(-1) : await this.witness.getHead();
    } catch (error) {
      if (error instanceof RecoveryFailClosedError) throw error;
      throw new RecoveryFailClosedError("Witness B unreachable");
    }
    const cached = this.prefix;
    const prior = incremental ? cached : [];
    const skip = Math.max(0, prior.length - 1);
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
    if (head && head.seq > entries.length) throw new RecoveryFailClosedError("Log A truncated behind Witness B");
    if (this.witness.getHistory) {
      for (const [index, record] of history.entries()) checkWitness(entries[index], record);
    } else if (head) {
      checkWitness(entries[head.seq - 1], head);
      history.push(...entries.slice(0, head.seq).map(toWitness));
    }
    // A full read may discover that an unwitnessed COMMIT was lost. Drop
    // its cached slot only after checking B, without racing a fresher reader.
    if (!incremental && this.prefix === cached) this.prefix = entries;
    else this.remember(entries);
    return { entries, history };
  }
}
