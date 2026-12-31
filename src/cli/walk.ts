/**
 * The whole-ledger check. It applies the same rules as LogReader and
 * TwoPhaseLedger.reconstruct(), except that it lists every bad entry instead of
 * stopping at the first, and needs no payload key.
 */
import {
  DecisionMutexSchema, LogAEntrySchema, RestrictingOpTypeSchema, WitnessHeadSchema,
  type DecisionMutex, type LogAEntry, type WitnessHead,
} from "../contract/jan-v1-contract.js";
import { mapReads } from "../ledger/parallel.js";
import { checkEpoch, checkIds, entryKey, GENESIS_HASH, RestrictPayloadSchemas } from "../ledger/protocol.js";
import { canonicalJson, decisionKey, sha256Hex, type ConditionalObjectStore, type WitnessStore } from "../ledger/wal.js";
import { isEncodingError, record } from "./classify.js";
import { Reads, type ReadObject } from "./reads.js";
import { Collector } from "./report.js";

/** A write is a decision, then the log, then the witness. This is long enough for one to finish. */
export const SETTLE_MS = 5000;

/** How far past what was counted a sequence number from a key or a decision object is still believed. */
export const SEQ_SLACK = 1000;

export interface LedgerStores {
  logA: ConditionalObjectStore;
  witnessB: WitnessStore;
  sleep: (ms: number) => Promise<void>;
  /** False against a live store, where payloads are never decrypted. */
  replayAvailable: boolean;
}

export function notReplayed(stores: LedgerStores) {
  return `payload contents and baselines (${stores.replayAvailable ? "use --replay" : "replay is off here"})`;
}

/** Findings that are work left half done, not a ledger that reconstruct() would refuse. */
export const NOT_DAMAGE: ReadonlySet<string> = new Set(["unwitnessed", "orphaned_decision", "commit_pending"]);

/**
 * What a look saw that is only ever added: entries, decision objects and witness
 * records. A later look has to see each one again. The key says what it was; the
 * code and the sequence are what is reported when it is gone or different.
 */
export type Facts = Map<string, { code: string; seq?: number }>;

export interface Seen {
  facts?: Facts;
}

export function witnessFacts(witness: WitnessHead[] | null, facts: Facts = new Map()) {
  for (const { seq, epoch, head_hash, updated_at } of witness ?? []) {
    facts.set(JSON.stringify(["witness", seq, epoch, head_hash, updated_at]), { code: "witness_record_changed", seq });
  }
  return facts;
}

/** One finding for each kind of thing that was seen before and is not now, at the first place. */
export function reportLost(before: Facts = new Map(), after: Facts = new Map(), out: Collector) {
  const lost = new Map<string, number | undefined>();
  for (const [key, { code, seq }] of before) {
    if (after.has(key)) continue;
    const first = lost.get(code);
    lost.set(code, first === undefined ? seq : Math.min(first, seq ?? first));
  }
  for (const [code, seq] of lost) out.finding(code, seq);
  return lost.size > 0;
}

/**
 * A write can land during a run, and two listings are not one snapshot. When the
 * second look differs from the first, checks once more. A second look that read
 * everything replaces the first, except that a read that failed, damage that was
 * seen and anything seen then and gone now still stand: only work in progress can
 * go away. One that did not read everything cannot take back what the first one
 * found, and the lists of the first are then out of date. If the records still
 * move, the result is not to be relied on.
 */
export async function steady<T extends { changed: boolean } & Seen>(
  stores: LedgerStores, out: Collector, check: (attempt: Collector) => Promise<T>,
): Promise<T> {
  const first = new Collector();
  let kept = first;
  try {
    const result = await check(first);
    if (!result.changed) return result;
    await stores.sleep(SETTLE_MS);
    const second = new Collector();
    let again: T | undefined;
    try {
      again = await check(second);
    } catch (error) {
      record(second, error);
    }
    if (again && !second.unknowns.length) {
      if (again.changed) second.unknown("changed_during_check");
      const lost = reportLost(result.facts, again.facts, second);
      // A failed witness read is not turned into a pass by a later one that worked.
      if (first.unknowns.length || first.findings.some(({ code }) => !NOT_DAMAGE.has(code))) {
        second.add(first, (code) => !NOT_DAMAGE.has(code));
      }
      kept = second;
      // With something gone, no list of the second look is the whole story.
      return { ...again, ...(lost && { complete: false, unwitnessedKnown: false }) };
    }
    second.unknown("changed_during_check");
    first.add(second);
    return { ...result, complete: false, unwitnessedKnown: false };
  } finally {
    // Also when the check stops early: what it found stands.
    out.merge(kept);
  }
}

export interface Decision {
  record: DecisionMutex;
  hash: string;
}

export interface Range {
  from?: number;
  to?: number;
}

export interface Walk {
  /** Entries that passed their own checks, by sequence. */
  entries: Map<number, LogAEntry>;
  /** Highest sequence listed in Log A. */
  length: number;
  /** Null when the witness could not be read or verified. */
  witness: WitnessHead[] | null;
  /** By operation ID. Holds every object in decisions/ on a full run. */
  decisions: Map<string, Decision>;
  orphans: Decision[];
  unwitnessed: LogAEntry[];
  /** False when an entry or object is lost, unusable or unread, so lists built from all of them may be wrong. */
  complete: boolean;
  /** False when `unwitnessed` is not the whole story: entries are missing from it, or the witness was not read. */
  unwitnessedKnown: boolean;
  /** True when a second look differed from the first. */
  changed: boolean;
  /** False for a range, which looks for no orphaned decision. */
  full: boolean;
  /** The highest sequence number that is believed, and so printed. */
  ceiling: number;
  facts: Facts;
  /** Operations a COMMIT was read for, as a decision object or a log entry, by any look that shared the set. */
  commits: Set<string>;
  /** Whether the witness holds this sequence. Null when that could not be read. */
  witnessed(seq: number): boolean | null;
}

const LOG_KEY = /^log\/seq-(\d{12})\.json$/;

export function isDecision(entry: LogAEntry) {
  return entry.kind === "COMMIT" || entry.kind === "ABORT";
}

export function bySequence(entries: Map<number, LogAEntry>) {
  return [...entries.values()].sort((a, b) => a.seq - b.seq);
}

export function matchesWitness(entry: LogAEntry, head: WitnessHead) {
  return entry.seq === head.seq && entry.epoch === head.epoch &&
    entry.entry_hash === head.head_hash && entry.ts === head.updated_at;
}

/**
 * Lists Log A. Returns the sequences in order and the number of keys that are not
 * entries. A number far past both the count of entries and the witness was chosen,
 * not counted up to: its key is stray, and the number is not printed.
 */
export async function listLog(logA: ConditionalObjectStore, witnessed = 0) {
  const numbers: number[] = [];
  let stray = 0;
  for (const key of await logA.list("log/seq-")) {
    const seq = Number(LOG_KEY.exec(key)?.[1]);
    if (seq >= 1) numbers.push(seq);
    else stray++;
  }
  const ceiling = Math.max(numbers.length, witnessed) + SEQ_SLACK;
  const sequences = numbers.filter((seq) => seq <= ceiling).sort((a, b) => a - b);
  stray += numbers.length - sequences.length;
  return { sequences, stray, length: sequences.at(-1) ?? 0, ceiling };
}

export async function readWitness(witnessB: WitnessStore, out: Collector): Promise<WitnessHead[] | null> {
  try {
    if (!witnessB.getHistory) throw new Error("Witness store has no history");
    const history = await witnessB.getHistory();
    // The stores built here check this. One a caller built might not.
    if (history.every((head, i) => WitnessHeadSchema.safeParse(head).success && head.seq === i + 1)) return history;
    out.finding("witness_invalid_record");
    return null;
  } catch (error) {
    if (isEncodingError(error)) out.finding("witness_invalid_record");
    else record(out, error);
    return null;
  }
}

/** Reports why an entry is not usable and returns undefined for it. */
export function judgeEntry({ body }: ReadObject, seq: number, out: Collector) {
  let entry: LogAEntry;
  try {
    if (body === null) throw new Error();
    entry = LogAEntrySchema.parse(JSON.parse(body));
    checkIds(entry);
    checkEpoch(entry);
    if (entry.kind === "RESTRICT") {
      RestrictPayloadSchemas[RestrictingOpTypeSchema.parse(entry.op_type)].parse(entry.payload);
    }
    if (entry.payload) checkIds(entry.payload);
  } catch {
    out.finding("log_invalid_entry", seq);
    return undefined;
  }
  const { entry_hash, ...rest } = entry;
  if (sha256Hex(canonicalJson(rest)) !== entry_hash) {
    out.finding("log_bad_hash", seq);
    return undefined;
  }
  if (entry.seq !== seq) {
    out.finding("log_key_mismatch", seq);
    return undefined;
  }
  return entry;
}

/** What Reads.get returned for an entry. */
function judgeRead(stored: ReadObject | null | undefined, seq: number, out: Collector) {
  if (stored === null) out.finding("log_missing", seq);
  return stored ? judgeEntry(stored, seq, out) : undefined;
}

export async function readEntry(reads: Reads, seq: number, out: Collector) {
  return judgeRead(await reads.get(entryKey(seq), seq), seq, out);
}

function parseDecision({ body }: ReadObject): Decision | undefined {
  try {
    if (body === null) return undefined;
    const parsed = DecisionMutexSchema.parse(JSON.parse(body));
    checkIds(parsed);
    return { record: parsed, hash: sha256Hex(body) };
  } catch {
    return undefined;
  }
}

/** Undefined when the object was not read. */
export async function readDecision(reads: Reads, opId: string) {
  const stored = await reads.get(decisionKey(opId));
  if (stored === undefined) return undefined;
  if (!stored) return { found: false as const };
  const decision = parseDecision(stored);
  return { found: true as const, decision: decision?.record.op_id === opId ? decision : undefined };
}

async function readDecisions(
  reads: Reads, logA: ConditionalObjectStore, out: Collector, saw: (decision: Decision) => void,
) {
  const decisions = new Map<string, Decision>();
  let invalid = 0;
  await mapReads(await logA.list("decisions/"), async (key) => {
    const stored = await reads.get(key);
    if (stored === undefined) return;
    const decision = stored ? parseDecision(stored) : undefined;
    if (decision && decisionKey(decision.record.op_id) === key) {
      decisions.set(decision.record.op_id, decision);
      saw(decision);
    } else invalid++;
  });
  if (invalid) out.finding("decision_invalid", undefined, invalid);
  return { decisions, invalid };
}

export function reportGaps(sequences: number[], low: number, high: number, out: Collector) {
  let next = low;
  for (const seq of sequences) {
    if (seq < low) continue;
    if (seq > high) break;
    if (seq > next) out.finding("log_gap", next, seq - next);
    next = seq + 1;
  }
  if (next <= high) out.finding("log_gap", next, high - next + 1);
}

function hasPayload(entry: LogAEntry) {
  return Boolean(entry.payload_blob_key?.startsWith("payloads/") && entry.payload_sha256 && entry.op_type);
}

/** `commits` gets each operation a COMMIT is read for, at once, so that a walk that fails keeps them. */
export async function walkLedger(
  stores: LedgerStores, out: Collector, range: Range = {}, commits = new Set<string>(),
): Promise<Walk> {
  const { logA, witnessB, sleep } = stores;
  const full = range.from === undefined && range.to === undefined;
  const reads = new Reads(logA, out);
  const sawEntry = ({ kind, op_id }: LogAEntry) => void (kind === "COMMIT" && commits.add(op_id));
  const sawDecision = ({ record: { decision, op_id } }: Decision) =>
    void (decision === "COMMIT" && commits.add(op_id));
  // Order matters. The witness first: Log A only moves forward, so a witness
  // longer than the listing is a real loss. Then decisions, then the log, so a
  // decision seen here was written before the log was listed.
  const witness = await readWitness(witnessB, out);
  const { decisions, invalid } = full ? await readDecisions(reads, logA, out, sawDecision)
    : { decisions: new Map<string, Decision>(), invalid: 0 };
  const { sequences, stray, length, ceiling } = await listLog(logA, witness?.length ?? 0);
  if (stray) out.finding("log_stray_object", undefined, stray);

  const low = range.from ?? 1;
  const high = Math.min(range.to ?? length, length);
  // A range also needs entry 1, and the entry below it to check the first link.
  const first = low <= high ? Math.max(1, low - 1) : low;
  if (low <= high && first > 1) reportGaps(sequences, 1, 1, out);
  reportGaps(sequences, first, high, out);
  // Before any entry is read, so that a failed read cannot hide it.
  if (witness && witness.length > length) out.finding("log_truncated", length + 1, witness.length - length);

  const entries = new Map<number, LogAEntry>();
  // Read several at a time, then judged in order, so that findings come out in order.
  const load = async (wanted: number[]) => {
    const stored = await mapReads(wanted, (seq) => reads.get(entryKey(seq), seq));
    wanted.forEach((seq, i) => {
      const entry = judgeRead(stored[i], seq, out);
      if (!entry) return;
      entries.set(seq, entry);
      sawEntry(entry);
    });
  };
  // Entry 1 is read for every range: it shows that this is a ledger's own beginning.
  await load(sequences.filter((seq) => (seq >= first && seq <= high) || (seq === 1 && low <= high)));
  const checked = sequences.filter((seq) => seq >= low && seq <= high)
    .flatMap((seq) => entries.get(seq) ?? []);

  const start = low > 1 ? entries.get(1) : undefined;
  for (const entry of start ? [start, ...checked] : checked) {
    const previous = entries.get(entry.seq - 1);
    if (entry.seq === 1 ? entry.prev_hash !== GENESIS_HASH : previous && entry.prev_hash !== previous.entry_hash) {
      out.finding("log_chain_break", entry.seq);
    }
    if (previous && entry.epoch < previous.epoch) out.finding("log_epoch_regression", entry.seq);
    const head = witness?.[entry.seq - 1];
    if (head && !matchesWitness(entry, head)) out.finding("witness_mismatch", entry.seq);
  }

  let changed = false;
  /** True when something listed earlier in this look was gone later. */
  let lost = false;
  const unwitnessed: LogAEntry[] = [];
  // Undefined: not needed. Null: the witness could not be read a second time.
  let later: WitnessHead[] | null | undefined;
  if (witness && length > witness.length) {
    // A writer may be between its two writes. Give it time, then read once more.
    await sleep(SETTLE_MS);
    later = await readWitness(witnessB, out);
    if (later) {
      lost = reportLost(witnessFacts(witness), witnessFacts(later), out);
      changed = lost || later.length !== witness.length;
      for (const entry of checked) {
        if (entry.seq <= witness.length) continue;
        const head = later[entry.seq - 1];
        if (!head) unwitnessed.push(entry);
        else if (!matchesWitness(entry, head)) out.finding("witness_mismatch", entry.seq);
      }
      if (!later.length) out.finding("witness_empty", undefined, length);
      else for (const entry of unwitnessed) out.finding("unwitnessed", entry.seq);
    }
  }

  // The rest is read several at a time and judged in sequence order.
  const payloads = new Map<number, ReadObject | null | undefined>();
  await mapReads(checked.filter((entry) => entry.kind === "PROPOSE" && hasPayload(entry)), async (entry) => {
    payloads.set(entry.seq, await reads.get(entry.payload_blob_key!, entry.seq));
  });
  const decisionEntries = checked.filter(isDecision);
  // Proposals below the range have not been read yet.
  const below = decisionEntries.flatMap(({ ref_seq }) => (ref_seq && ref_seq < first ? [ref_seq] : []));
  await load([...new Set(below)]);
  const unread = new Set<string>();
  const missing = [...new Set(decisionEntries.map((entry) => entry.op_id))].filter((id) => !decisions.has(id));
  await mapReads(missing, async (id) => {
    const found = await readDecision(reads, id);
    if (!found) unread.add(id);
    else if (found.found && found.decision) {
      decisions.set(id, found.decision);
      sawDecision(found.decision);
    }
  });

  for (const entry of checked) {
    if (entry.kind === "PROPOSE") {
      const blob = payloads.get(entry.seq);
      if (!hasPayload(entry) || blob === null) out.finding("payload_missing", entry.seq);
      else if (blob && (blob.body === null || sha256Hex(blob.body) !== entry.payload_sha256)) {
        out.finding("payload_corrupt", entry.seq);
      }
    }
    if (!isDecision(entry)) continue;
    // The schema has checked the reference itself. A proposal that could not be used is already reported.
    const proposal = entry.ref_seq ? entries.get(entry.ref_seq) : undefined;
    if (proposal && (proposal.kind !== "PROPOSE" || proposal.op_id !== entry.op_id ||
        (entry.kind === "COMMIT" && entry.epoch < proposal.epoch))) {
      out.finding("decision_bad_proposal", entry.seq);
    }
    if (unread.has(entry.op_id)) continue;
    const decision = decisions.get(entry.op_id);
    if (!decision || decision.hash !== entry.decision_hash || decision.record.decision !== entry.kind ||
        decision.record.ref_seq !== entry.ref_seq || decision.record.ref_intent_id !== entry.ref_intent_id) {
      out.finding("decision_mismatch", entry.seq);
    }
  }

  // Every listed entry was usable and none is missing from the end.
  const intact = entries.size === length && !(witness && witness.length > length);
  const orphans: Decision[] = [];
  /** Entries that arrived while a decision waited for its own. Seen like any other. */
  const arrived: LogAEntry[] = [];
  if (full) {
    const proposed = new Set<string>();
    const decided = new Set<string>();
    for (const entry of checked) {
      const seen = entry.kind === "PROPOSE" ? proposed : isDecision(entry) ? decided : undefined;
      if (!seen) continue;
      if (seen.has(entry.op_id)) {
        out.finding(entry.kind === "PROPOSE" ? "duplicate_proposal" : "duplicate_decision", entry.seq);
      }
      seen.add(entry.op_id);
    }
    // With an entry unread, its decision would look orphaned. Do not guess.
    let candidates = reads.missed ? []
      : [...decisions.values()].filter(({ record: { op_id } }) => !decided.has(op_id));
    let end = length;
    if (candidates.length) {
      // Its entry may be about to be appended. Give the writer time and list again.
      await sleep(SETTLE_MS);
      const again = await listLog(logA, witness?.length ?? 0);
      const still = new Set(again.sequences);
      const gone = sequences.find((seq) => !still.has(seq));
      if (gone !== undefined) {
        out.finding("log_entry_changed", gone);
        lost = true;
      }
      if (lost || again.length > length) changed = true;
      for (const seq of again.sequences.filter((s) => s > length)) {
        const entry = await readEntry(reads, seq, out);
        if (!entry) continue;
        arrived.push(entry);
        sawEntry(entry);
        if (isDecision(entry)) candidates = candidates.filter((c) => c.record.op_id !== entry.op_id);
      }
      end = Math.max(length, again.length);
    }
    for (const candidate of reads.missed ? [] : candidates) {
      const { ref_seq: seq, op_id } = candidate.record;
      const proposal = seq ? entries.get(seq) : undefined;
      // A number from an object is printed only when this ledger could have reached it.
      const at = seq !== undefined && seq <= ceiling ? seq : undefined;
      if (seq && seq > end) out.finding("decision_beyond_log", at);
      else if (proposal && (proposal.kind !== "PROPOSE" || proposal.op_id !== op_id)) {
        out.finding("decision_bad_proposal", at);
      // With an entry lost or unusable, this may be its decision. That entry is already reported.
      } else if (intact) out.finding("orphaned_decision", at);
      else continue;
      // Reconcile refuses a COMMIT whose proposal the witness does not hold.
      const held = later === undefined ? witness : later;
      if (candidate.record.decision === "COMMIT" && proposal && held && seq! > held.length) {
        out.finding("decision_unwitnessed_proposal", at);
      }
      orphans.push(candidate);
    }
  }
  if (unwitnessed.length || orphans.length) {
    out.say("A write still in progress can look like this. Run again before reconciling.");
  }

  // A wrong bucket or prefix reads as empty, which must never look healthy.
  if (!length && !witness?.length) out.unknown("no_ledger");
  if (!full && low > high) out.unknown("empty_range");

  out.unchecked.add(notReplayed(stores));
  out.unchecked.add("who wrote each entry");
  if (!full) {
    out.unchecked.add("duplicate operations and orphaned decisions (range run)");
    out.unchecked.add("entries outside the range");
  }
  if (!witness || later === null) out.unchecked.add("entries against the witness");
  if (reads.missed) out.unchecked.add("objects that could not be read, and what depends on them");
  else if (full && !intact) out.unchecked.add("orphaned decisions and open proposals, with entries lost or unusable");
  else if (invalid) out.unchecked.add("orphaned decisions and open proposals, with a decision object unusable");

  const facts = witnessFacts(later ?? null, witnessFacts(witness));
  for (const { seq, entry_hash } of [...entries.values(), ...arrived]) {
    facts.set(JSON.stringify(["entry", seq, entry_hash]), { code: "log_entry_changed", seq });
  }
  for (const { record: { op_id, ref_seq }, hash } of decisions.values()) {
    facts.set(JSON.stringify(["decision", op_id, hash]),
      { code: "decision_changed", ...(ref_seq !== undefined && ref_seq <= ceiling && { seq: ref_seq }) });
  }

  const complete = !reads.missed && !invalid && !lost && (!full || intact);
  return {
    entries, length, witness, decisions, orphans, unwitnessed, full, ceiling, facts, commits,
    complete,
    changed,
    unwitnessedKnown: complete && witness !== null && later !== null,
    witnessed(seq) {
      if (!witness) return null;
      if (seq <= witness.length) return true;
      return later ? Boolean(later[seq - 1]) : null;
    },
  };
}

/** COMMITs this look shows as still on their way: a decision with no entry, or an entry not witnessed. */
export function waitingCommits({ orphans, unwitnessed }: Pick<Walk, "orphans" | "unwitnessed">) {
  return orphans.filter(({ record: { decision } }) => decision === "COMMIT").length +
    unwitnessed.filter(({ kind }) => kind === "COMMIT").length;
}
