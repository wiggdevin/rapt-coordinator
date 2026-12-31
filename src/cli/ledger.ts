/** The `ledger` commands. */
import type { PayloadCipher } from "../ledger/cipher.js";
import { entryKey } from "../ledger/protocol.js";
import { TwoPhaseLedger } from "../ledger/wal.js";
import { record } from "./classify.js";
import { Reads } from "./reads.js";
import { rows, type Collector } from "./report.js";
import {
  bySequence, isDecision, judgeEntry, listLog, matchesWitness, readEntry, readWitness, reportGaps, SETTLE_MS,
  walkLedger, type LedgerStores, type Walk,
} from "./walk.js";

export interface Context extends LedgerStores {
  cipher: PayloadCipher;
  now: () => Date;
}

export interface Expectation {
  seq: number;
  hash: string;
}

export interface Options {
  from?: number;
  to?: number;
  expect?: Expectation;
  replay?: boolean;
}

/** Check 1 of "Before you reconcile": the log still holds a head recorded earlier. True when it was shown to. */
export async function checkExpect(ctx: Context, { seq, hash }: Expectation, witnessed: number | null, out: Collector) {
  const stored = await new Reads(ctx.logA, out).get(entryKey(seq), seq);
  if (stored === undefined) out.unknown("expect_unchecked", seq);
  else {
    const entry = stored ? judgeEntry(stored, seq, out) : undefined;
    if (entry?.entry_hash !== hash || (witnessed !== null && witnessed < seq)) out.finding("expect_failed", seq);
    else if (witnessed === null) out.unknown("expect_witness_unchecked");
    else {
      out.say(`the recorded head at seq ${seq} still matches`);
      return true;
    }
  }
  return false;
}

export async function replay(ctx: Context, out: Collector) {
  const reconstruct = () =>
    new TwoPhaseLedger(ctx.logA, ctx.witnessB, { cipher: ctx.cipher, now: ctx.now }).reconstruct();
  try {
    let again = false;
    // A write that lands between the replay's own reads can fail it on a healthy
    // ledger, so a failure counts only if a second try fails too.
    const state = await reconstruct().catch(async () => {
      again = true;
      await ctx.sleep(SETTLE_MS);
      return reconstruct();
    });
    out.data.replay = {
      epoch: state.epoch,
      witnessed_seq: state.witnessedSeq,
      log_seq: state.logASeq,
      editions: state.editions.size,
      withdrawn_editions: state.withdrawnEditions.size,
      withdrawn_copies: state.withdrawnCopies.size,
      deleted_orders: state.deletedOrders.size,
      consumed_approvals: state.consumedApprovals.size,
      pending_commits: state.pendingLogACommits.size,
      orphaned_decisions: state.orphanedDecisions.size,
    };
    out.unchecked.delete("payload contents and baselines (use --replay)");
    out.say(again ? "replay: passed on a second try" : "replay: passed");
  } catch (error) {
    record(out, error, "replay_");
    out.data.replay = null;
    out.say("replay: failed");
  }
}

export async function head(ctx: Context, { expect }: Options, out: Collector) {
  const witness = await readWitness(ctx.witnessB, out);
  const { sequences, stray, length } = await listLog(ctx.logA);
  if (stray) out.finding("log_stray_object", undefined, stray);
  reportGaps(sequences, 1, length, out);
  if (!length && !witness?.length) out.unknown("no_ledger");
  // Before any entry is read, so that a failed read cannot hide it.
  const truncated = Boolean(witness && witness.length > length);
  if (witness && truncated) out.finding("log_truncated", length + 1, witness.length - length);

  const reads = new Reads(ctx.logA, out);
  const last = length ? await readEntry(reads, length, out) : undefined;
  let agreement = "unknown";
  // How many entries the witness is behind. Null when that was not established.
  let behind: number | null = null;
  if (truncated) {
    agreement = "witness_ahead";
  } else if (witness) {
    const newest = witness.at(-1);
    const at = !newest ? undefined : newest.seq === length ? last : await readEntry(reads, newest.seq, out);
    // The entry at the witness head was read, or there is no head to compare.
    const compared = !newest || Boolean(at);
    if (newest && at && !matchesWitness(at, newest)) {
      agreement = "mismatch";
      out.finding("witness_mismatch", newest.seq);
    } else if (length > witness.length) {
      // A writer may be between its two writes. Give it time, then read once more.
      await ctx.sleep(SETTLE_MS);
      const later = await readWitness(ctx.witnessB, out);
      if (later) {
        behind = Math.max(0, length - later.length);
        if (compared) agreement = behind ? "log_ahead" : "level";
        const current = later[length - 1];
        if (current && last && !matchesWitness(last, current)) out.finding("witness_mismatch", length);
        if (!later.length) out.finding("witness_empty", undefined, length);
        else if (behind) out.finding("unwitnessed", later.length + 1, behind);
        if (behind) out.say("A write still in progress can look like this. Run again before reconciling.");
      }
    } else if (length && compared) {
      agreement = "level";
      behind = 0;
    }
  }

  const recorded = witness?.at(-1);
  out.data.witness = recorded ? { seq: recorded.seq, epoch: recorded.epoch, updated_at: recorded.updated_at } : null;
  out.data.log = last
    ? { seq: last.seq, epoch: last.epoch, kind: last.kind, op_type: last.op_type ?? null, ts: last.ts }
    : { seq: length };
  out.data.agreement = agreement;
  out.data.behind = behind;
  out.data.record = recorded ? `${recorded.seq}:${recorded.head_hash}` : null;
  out.say(`witness: ${recorded ? `seq ${recorded.seq}, epoch ${recorded.epoch}` : witness ? "empty" : "not read"}`);
  out.say(`log: seq ${length}${last ? `, epoch ${last.epoch}` : ""} (${agreement})`);
  if (recorded) out.say(`record ${recorded.seq}:${recorded.head_hash}`);
  if (expect) await checkExpect(ctx, expect, witness ? witness.length : null, out);
  out.unchecked.add("entries and witness records below the head (use ledger verify)");
}

export async function verify(ctx: Context, options: Options, out: Collector) {
  const { from, to } = options;
  const walk = await walkLedger(ctx, out, { from, to });
  const low = from ?? 1;
  const high = Math.min(to ?? walk.length, walk.length);
  const checked = [...walk.entries.keys()].filter((seq) => seq >= low && seq <= high).length;
  out.data.range = { from: low, to: high };
  out.data.length = walk.length;
  out.data.witnessed = walk.witness?.length ?? null;
  out.data.checked = checked;
  out.say(`checked ${checked} entries, seq ${low} to ${high}; log ${walk.length}, ` +
    `witness ${walk.witness?.length ?? "not read"}`);
  if (options.replay) await replay(ctx, out);
}

function decidedOperations(walk: Walk) {
  return new Set(bySequence(walk.entries).filter(isDecision).map((entry) => entry.op_id));
}

export async function proposals(ctx: Context, _options: Options, out: Collector) {
  const walk = await walkLedger(ctx, out);
  if (!walk.complete) {
    out.data.open_proposals = null;
    out.say("open proposals: not checked, some objects could not be read");
    return;
  }
  const decided = decidedOperations(walk);
  const open = bySequence(walk.entries)
    .filter((entry) => entry.kind === "PROPOSE" && !decided.has(entry.op_id))
    .map((entry) => ({
      seq: entry.seq,
      epoch: entry.epoch,
      op_type: entry.op_type ?? null,
      ts: entry.ts,
      witnessed: walk.witnessed(entry.seq),
      decision_object: walk.decisions.get(entry.op_id)?.record.decision ?? null,
    }));
  out.data.open_proposals = rows(open);
  out.say(`open proposals: ${open.length}`);
}

export async function pending(ctx: Context, _options: Options, out: Collector) {
  const walk = await walkLedger(ctx, out);
  const orphaned = !walk.complete ? null : walk.orphans
    .map(({ record: { decision, ref_seq, decided_at } }) => ({ decision, ref_seq: ref_seq ?? null, decided_at }))
    .sort((a, b) => a.decided_at.localeCompare(b.decided_at));
  // "None" must not be said when the witness was not read.
  const unwitnessed = !walk.unwitnessedKnown ? null
    : walk.unwitnessed.map(({ seq, kind, op_type, ts }) => ({ seq, kind, op_type: op_type ?? null, ts }));
  out.data.orphaned_decisions = orphaned && rows(orphaned);
  out.data.unwitnessed = unwitnessed && rows(unwitnessed);
  // PR 9 writes these before a decision. Their names carry operation IDs.
  const markers = await ctx.logA.list("pending/");
  const decided = decidedOperations(walk);
  out.data.markers = {
    total: markers.length,
    with_sequenced_decision: !walk.complete ? null
      : markers.filter((key) => decided.has(key.slice("pending/".length, -".json".length))).length,
  };
  out.say(`orphaned decisions: ${orphaned?.length ?? "not checked"}; ` +
    `entries not witnessed: ${unwitnessed?.length ?? "not checked"}; markers: ${markers.length}`);
}

const BUNDLE_KEY = /^checkpoints\/(\d{16})-([0-9a-f]{64})\.json$/;

export async function checkpoint(ctx: Context, _options: Options, out: Collector) {
  // Listed before the walk: a bundle is saved only after its COMMIT is in the log,
  // so one written while the walk runs is not mistaken for one the log has lost.
  const names = await ctx.logA.list("checkpoints/").catch((error: unknown) => {
    record(out, error);
    return null;
  });
  const walk = await walkLedger(ctx, out);
  const entries = bySequence(walk.entries);
  const decisions = new Map(entries.filter(isDecision).map((entry) => [entry.op_id, entry]));
  const baselines = entries.filter((entry) => entry.kind === "PROPOSE" && entry.op_type === "BASELINE_CHECKPOINT");
  let known = walk.complete && walk.witness !== null;
  const committed = baselines.flatMap((proposal) => {
    const commit = decisions.get(proposal.op_id);
    if (commit?.kind !== "COMMIT") return [];
    const witnessed = walk.witnessed(commit.seq);
    if (witnessed === null) known = false;
    return witnessed ? [{
      proposal_seq: proposal.seq, commit_seq: commit.seq, committed_at: commit.ts,
      entries_since: walk.length - commit.seq,
    }] : [];
  }).sort((a, b) => a.commit_seq - b.commit_seq);

  // The runtime starts from the newest bundle. Its name pins an entry, so no key is needed to check it.
  let invalid = 0;
  let latestBundle: number | null = null;
  for (const name of names ?? []) {
    const match = BUNDLE_KEY.exec(name);
    if (!match) {
      invalid++;
      continue;
    }
    const seq = Number(match[1]);
    latestBundle = Math.max(latestBundle ?? 0, seq);
    const entry = walk.entries.get(seq);
    if (seq > walk.length) out.finding("checkpoint_bundle_beyond_log", seq);
    else if (entry) {
      // A proposal that was not loaded is already reported, and says nothing about the bundle.
      const proposal = walk.entries.get(entry.ref_seq ?? 0);
      const baseline = !proposal || (proposal.op_id === entry.op_id && proposal.op_type === "BASELINE_CHECKPOINT");
      if (entry.kind !== "COMMIT" || entry.entry_hash !== match[2] || !baseline) {
        out.finding("checkpoint_bundle_mismatch", seq);
      }
    }
  }
  if (invalid) out.finding("checkpoint_bundle_invalid", undefined, invalid);

  const latest = known ? committed.at(-1) ?? null : null;
  out.data.latest_baseline = latest;
  out.data.baselines = !known ? null : {
    committed: committed.length,
    open: baselines.filter((entry) => !decisions.has(entry.op_id)).length,
  };
  out.data.bundles = names && { total: names.length, latest_seq: latestBundle };
  out.say(!known ? "latest baseline: not checked, not everything could be read" : latest
    ? `latest baseline: seq ${latest.commit_seq} at ${latest.committed_at}, ${latest.entries_since} entries since`
    : "no witnessed baseline checkpoint yet");
  out.say(`cache bundles: ${names?.length ?? "not listed"}`);
}
