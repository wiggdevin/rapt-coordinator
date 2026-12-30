import {
  DecisionMutex,
  DecisionMutexSchema,
  LogAEntry,
  LogAEntrySchema,
  WitnessHead,
} from "../../../src/contract/jan-v1-contract.js";
import { ReconstructedLedgerState, canonicalJson, sha256Hex } from "../../../src/ledger/wal.js";

/** Minimal read surface, so the audit works on any store and bypasses fault injection. */
export interface AuditableStore {
  keys(prefix?: string): string[];
  peek(key: string): { body: string } | null;
}

export function readLog(store: AuditableStore): LogAEntry[] {
  return store.keys("log/seq-").map((k) => LogAEntrySchema.parse(JSON.parse(store.peek(k)!.body)));
}

export function readDecisions(store: AuditableStore): Map<string, { record: DecisionMutex; hash: string }> {
  const out = new Map<string, { record: DecisionMutex; hash: string }>();
  for (const k of store.keys("decisions/")) {
    const body = store.peek(k)!.body;
    const record = DecisionMutexSchema.parse(JSON.parse(body));
    out.set(record.op_id, { record, hash: sha256Hex(body) });
  }
  return out;
}

export interface LedgerAudit {
  entries: number;
  proposals: number;
  commits: number;
  aborts: number;
  restrictions: number;
  decisions: number;
  /** op_ids with more than one sequenced COMMIT entry. Must be empty. */
  duplicateCommits: string[];
  /** op_ids with more than one sequenced decision of any kind (COMMIT+ABORT, ABORT+ABORT, ...). */
  duplicateDecisions: string[];
  /** op_ids with more than one PROPOSE. */
  duplicateProposals: string[];
  /** Atomic decisions with no sequenced COMMIT/ABORT entry in Log A. */
  orphanedDecisions: string[];
  /** Sequenced COMMIT/ABORT entries whose mutex is missing or disagrees. */
  mutexMismatches: string[];
  /** COMMIT/ABORT entries sequenced after the witness head (not yet dual-durable). */
  unwitnessedDecisions: string[];
  /** Structural breaks: sequence gaps, hash-chain forks, bad entry hashes, witness mismatch. */
  chainViolations: string[];
}

/**
 * Independent audit of the raw Log A bucket and Witness B head. It deliberately does not call
 * TwoPhaseLedger.reconstruct(), so it cross-checks the implementation rather than trusting it.
 */
export function auditLedger(store: AuditableStore, witnessHead: WitnessHead | null): LedgerAudit {
  const entries = readLog(store);
  const decisions = readDecisions(store);
  const chainViolations: string[] = [];
  const flag = (list: string[], item: string) => {
    list[list.length] = item;
  };

  let prevHash = "0".repeat(64);
  let expectedSeq = 1;
  let prevEpoch = 0;
  for (const e of entries) {
    if (e.seq !== expectedSeq) flag(chainViolations, `sequence gap: expected ${expectedSeq}, found ${e.seq}`);
    if (e.prev_hash !== prevHash) flag(chainViolations, `hash-chain fork at seq ${e.seq}`);
    if (e.epoch < prevEpoch) flag(chainViolations, `epoch regression at seq ${e.seq}`);
    const { entry_hash, ...rest } = e;
    if (sha256Hex(canonicalJson(rest)) !== entry_hash) flag(chainViolations, `corrupt entry_hash at seq ${e.seq}`);
    prevHash = entry_hash;
    expectedSeq = e.seq + 1;
    prevEpoch = e.epoch;
  }

  const witnessedSeq = witnessHead?.seq ?? 0;
  if (witnessedSeq > entries.length) {
    flag(chainViolations, `witness seq ${witnessedSeq} ahead of Log A seq ${entries.length}`);
  } else if (witnessHead && witnessedSeq > 0 && entries[witnessedSeq - 1]?.entry_hash !== witnessHead.head_hash) {
    flag(chainViolations, `witness head_hash mismatch at seq ${witnessedSeq}`);
  }

  const count = (kind: LogAEntry["kind"]) => entries.filter((e) => e.kind === kind).length;
  const tally = (kinds: Array<LogAEntry["kind"]>) => {
    const m = new Map<string, number>();
    for (const e of entries) if (kinds.includes(e.kind)) m.set(e.op_id, (m.get(e.op_id) ?? 0) + 1);
    return m;
  };
  const dupes = (m: Map<string, number>) => [...m].filter(([, n]) => n > 1).map(([id]) => id);

  const sequenced = tally(["COMMIT", "ABORT"]);
  const mutexMismatches: string[] = [];
  const unwitnessedDecisions: string[] = [];
  for (const e of entries) {
    if (e.kind !== "COMMIT" && e.kind !== "ABORT") continue;
    const mutex = decisions.get(e.op_id);
    if (!mutex || mutex.record.decision !== e.kind || (e.decision_hash && e.decision_hash !== mutex.hash)) {
      flag(mutexMismatches, e.op_id);
    }
    if (e.seq > witnessedSeq) flag(unwitnessedDecisions, e.op_id);
  }

  return {
    entries: entries.length,
    proposals: count("PROPOSE"),
    commits: count("COMMIT"),
    aborts: count("ABORT"),
    restrictions: count("RESTRICT"),
    decisions: decisions.size,
    duplicateCommits: dupes(tally(["COMMIT"])),
    duplicateDecisions: dupes(sequenced),
    duplicateProposals: dupes(tally(["PROPOSE"])),
    orphanedDecisions: [...decisions.keys()].filter((id) => !sequenced.has(id)),
    mutexMismatches,
    unwitnessedDecisions,
    chainViolations,
  };
}

/** Every integrity violation in an audit as a flat list. Empty means the ledger is clean. */
export function auditViolations(a: LedgerAudit): string[] {
  return [
    ...a.chainViolations,
    ...a.duplicateCommits.map((id) => `duplicate COMMIT for ${id}`),
    ...a.duplicateDecisions.map((id) => `duplicate sequenced decision for ${id}`),
    ...a.duplicateProposals.map((id) => `duplicate PROPOSE for ${id}`),
    ...a.orphanedDecisions.map((id) => `orphaned decision ${id}`),
    ...a.mutexMismatches.map((id) => `decision mutex mismatch for ${id}`),
  ];
}

export type PlayReason = "active" | "withdrawn_edition" | "withdrawn_copy" | "deleted_order" | "unavailable";

export interface CardScan {
  editionId: string;
  copyId?: string;
  orderId?: string;
}

/**
 * Reference play/entitlement decision over a reconstructed ledger state. Restrictions always
 * win; anything unknown is "unavailable" (fail closed), never "active".
 */
export function resolvePlay(
  state: ReconstructedLedgerState,
  scan: CardScan,
): { allowed: boolean; reason: PlayReason } {
  if (state.withdrawnEditions.has(scan.editionId)) return { allowed: false, reason: "withdrawn_edition" };
  if (scan.copyId && state.withdrawnCopies.has(scan.copyId)) return { allowed: false, reason: "withdrawn_copy" };
  if (scan.orderId && state.deletedOrders.has(scan.orderId)) return { allowed: false, reason: "deleted_order" };
  if (!state.editions.has(scan.editionId)) return { allowed: false, reason: "unavailable" };
  return { allowed: true, reason: "active" };
}

/** Stable, comparable digest of the access-relevant parts of a reconstructed state. */
export function stateDigest(state: ReconstructedLedgerState): string {
  return sha256Hex(
    canonicalJson({
      epoch: state.epoch,
      withdrawnEditions: [...state.withdrawnEditions].sort(),
      withdrawnCopies: [...state.withdrawnCopies].sort(),
      deletedOrders: [...state.deletedOrders].sort(),
      consumedApprovals: [...state.consumedApprovals].sort(),
      editions: [...state.editions.values()].sort((a, b) => a.edition_id.localeCompare(b.edition_id)),
      batches: [...state.batches.entries()].sort(([a], [b]) => a.localeCompare(b)),
      credentialMappings: [...state.credentialMappings.entries()].sort(([a], [b]) => a.localeCompare(b)),
    }),
  );
}
