/** The `ledger` commands. */
import type { LogAEntry, WitnessHead } from "../contract/jan-v1-contract.js";
import type { PayloadCipher } from "../ledger/cipher.js";
import { entryKey } from "../ledger/protocol.js";
import { TwoPhaseLedger } from "../ledger/wal.js";
import { classify, record } from "./classify.js";
import { Reads } from "./reads.js";
import { Collector, rows } from "./report.js";
import { timestamp } from "./safe.js";
import {
  bySequence, isDecision, judgeEntry, listLog, matchesWitness, notReplayed, readEntry, readWitness, reportGaps,
  SETTLE_MS, steady, walkLedger, type LedgerStores, type Walk,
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

/**
 * Check 1 of "Before you reconcile": the log still holds a head recorded
 * earlier. True when it was shown to. Nothing supplied is printed back.
 */
export async function checkExpect(ctx: Context, { seq, hash }: Expectation, witnessed: number | null, out: Collector) {
  const stored = await new Reads(ctx.logA, out).get(entryKey(seq));
  if (stored === undefined) out.unknown("expect_unchecked");
  else {
    // Judged quietly: a finding about the entry would name its sequence number.
    const entry = stored ? judgeEntry(stored, seq, new Collector()) : undefined;
    if (entry?.entry_hash !== hash || (witnessed !== null && witnessed < seq)) out.finding("expect_failed");
    else if (witnessed === null) out.unknown("expect_witness_unchecked");
    else {
      out.say("the recorded head still matches");
      return true;
    }
  }
  return false;
}

/** Said where a pass could be taken for more than it is. */
export const NOT_REPLAYED =
  "Payloads and baselines were not checked: a pass does not show the runtime can rebuild from this ledger.";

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
    out.unchecked.delete(notReplayed(ctx));
    out.say(again ? "replay: passed on a second try" : "replay: passed");
  } catch (error) {
    out.data.replay = null;
    if (classify(error).code === "checkpoint_invalid") {
      try {
        // PR 9 writes these before it commits a signed checkpoint.
        if ((await ctx.logA.list("checkpoint-segments/")).length) {
          out.unknown("replay_signed_checkpoint");
          out.say("replay: not possible here, the ledger has signed checkpoints and this tool takes no key for them");
          return;
        }
      } catch (unlisted) {
        // Damage or a signed ledger: without the listing it cannot be told which.
        record(out, unlisted, "replay_");
        out.say("replay: failed");
        return;
      }
    }
    record(out, error, "replay_");
    out.say("replay: failed");
  }
}

/** Both heads, read once, with a second witness read when the log is ahead. */
async function compareHeads(ctx: Context, out: Collector) {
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
  // Entry 1 too: without it there is no ledger to report on.
  const first = length > 1 && sequences[0] === 1 ? await readEntry(reads, 1, out) : undefined;
  const newest: WitnessHead | undefined = witness?.at(-1);
  /** The entry at the witness head, when it could be used. */
  let at: LogAEntry | undefined;
  let agreement = "unknown";
  // How many entries the witness is behind. Null when that was not established.
  let behind: number | null = null;
  let changed = false;
  if (truncated) {
    agreement = "witness_ahead";
  } else if (witness) {
    if (newest) {
      at = newest.seq === length ? last : newest.seq === 1 && first ? first : await readEntry(reads, newest.seq, out);
    }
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
        changed = later.length !== witness.length;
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

  // Printed for the operator to keep, so only when the log was shown to hold it.
  const saved = newest && at && matchesWitness(at, newest) ? `${newest.seq}:${at.entry_hash}` : null;
  out.data.witness = newest
    ? { seq: newest.seq, epoch: newest.epoch, updated_at: timestamp(newest.updated_at) } : null;
  out.data.log = last
    ? { seq: last.seq, epoch: last.epoch, kind: last.kind, op_type: last.op_type ?? null, ts: timestamp(last.ts) }
    : { seq: length };
  out.data.agreement = agreement;
  out.data.behind = behind;
  out.data.record = saved;
  out.say(`witness: ${newest ? `seq ${newest.seq}, epoch ${newest.epoch}` : witness ? "empty" : "not read"}`);
  out.say(`log: seq ${length}${last ? `, epoch ${last.epoch}` : ""} (${agreement})`);
  if (saved) out.say(`record ${saved}`);
  return { witness, changed };
}

export async function head(ctx: Context, { expect }: Options, out: Collector) {
  const { witness } = await steady(ctx, out, (attempt) => compareHeads(ctx, attempt));
  if (expect) await checkExpect(ctx, expect, witness ? witness.length : null, out);
  out.unchecked.add("entries and witness records below the head, entry 1 aside (use ledger verify)");
}

export async function verify(ctx: Context, options: Options, out: Collector) {
  const { from, to } = options;
  const walk = await steady(ctx, out, (attempt) => walkLedger(ctx, attempt, { from, to }));
  const low = from ?? 1;
  const high = Math.min(to ?? walk.length, walk.length);
  const checked = [...walk.entries.keys()].filter((seq) => seq >= low && seq <= high).length;
  // An empty range would print back the arguments and nothing else.
  const range = low <= high ? { from: low, to: high } : null;
  out.data.range = range;
  out.data.length = walk.length;
  out.data.witnessed = walk.witness?.length ?? null;
  out.data.checked = checked;
  out.say(`checked ${checked} entries${range ? `, seq ${low} to ${high}` : ""}; log ${walk.length}, ` +
    `witness ${walk.witness?.length ?? "not read"}`);
  if (options.replay) await replay(ctx, out);
  else out.say(NOT_REPLAYED);
}

function decidedOperations(walk: Walk) {
  return new Set(bySequence(walk.entries).filter(isDecision).map((entry) => entry.op_id));
}

export async function proposals(ctx: Context, _options: Options, out: Collector) {
  const walk = await steady(ctx, out, (attempt) => walkLedger(ctx, attempt));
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
      ts: timestamp(entry.ts),
      witnessed: walk.witnessed(entry.seq),
      decision_object: walk.decisions.get(entry.op_id)?.record.decision ?? null,
    }));
  out.data.open_proposals = rows(open);
  out.say(`open proposals: ${open.length}`);
}

export async function pending(ctx: Context, _options: Options, out: Collector) {
  const walk = await steady(ctx, out, (attempt) => walkLedger(ctx, attempt));
  const orphaned = !walk.complete ? null : walk.orphans
    .map(({ record: { decision, ref_seq, decided_at } }) =>
      ({ decision, ref_seq: ref_seq ?? null, decided_at: timestamp(decided_at) }))
    .sort((a, b) => String(a.decided_at).localeCompare(String(b.decided_at)));
  // "None" must not be said when the witness was not read.
  const unwitnessed = !walk.unwitnessedKnown ? null : walk.unwitnessed
    .map(({ seq, kind, op_type, ts }) => ({ seq, kind, op_type: op_type ?? null, ts: timestamp(ts) }));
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
  const walk = await steady(ctx, out, (attempt) => walkLedger(ctx, attempt));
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
      proposal_seq: proposal.seq, commit_seq: commit.seq, committed_at: timestamp(commit.ts),
      entries_since: walk.length - commit.seq,
    }] : [];
  }).sort((a, b) => a.commit_seq - b.commit_seq);

  // The runtime starts from the newest bundle. Its name pins an entry, so no key is needed to check it.
  let invalid = 0;
  let inconsistent = 0;
  let uncompared = 0;
  let latestBundle: number | null = null;
  for (const name of names ?? []) {
    const match = BUNDLE_KEY.exec(name);
    const seq = Number(match?.[1]);
    if (!match || !Number.isSafeInteger(seq) || seq < 1) {
      invalid++;
      continue;
    }
    latestBundle = Math.max(latestBundle ?? 0, seq);
    const entry = walk.entries.get(seq);
    if (seq > walk.length) {
      inconsistent++;
      out.finding("checkpoint_bundle_beyond_log", seq);
    } else if (entry) {
      // A proposal that was not loaded is already reported, and says nothing about the bundle.
      const proposal = walk.entries.get(entry.ref_seq ?? 0);
      const baseline = !proposal || (proposal.op_id === entry.op_id && proposal.op_type === "BASELINE_CHECKPOINT");
      if (entry.kind !== "COMMIT" || entry.entry_hash !== match[2] || !baseline) {
        inconsistent++;
        out.finding("checkpoint_bundle_mismatch", seq);
      }
    } else uncompared++;
  }
  if (invalid) out.finding("checkpoint_bundle_invalid", undefined, invalid);

  const latest = known ? committed.at(-1) ?? null : null;
  out.data.latest_baseline = latest;
  out.data.baselines = !known ? null : {
    committed: committed.length,
    open: baselines.filter((entry) => !decisions.has(entry.op_id)).length,
  };
  // With a bundle whose entry was not read, "none inconsistent" is not known.
  out.data.bundles = names && {
    total: names.length, latest_seq: latestBundle, inconsistent: uncompared ? null : inconsistent, invalid,
  };
  // What a baseline covers is inside its encrypted payload.
  out.unchecked.add("what each baseline covers, and what the cache bundles contain");
  out.say(!known ? "latest baseline: not checked, not everything could be read" : latest
    ? `latest baseline: seq ${latest.commit_seq} at ${latest.committed_at}, ${latest.entries_since} entries since`
    : "no witnessed baseline checkpoint yet");
  out.say(`cache bundles: ${names?.length ?? "not listed"}`);
}
