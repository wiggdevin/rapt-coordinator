/** `lease show` and `freeze explain`. */
import type { DecisionValue, LogAEntry } from "../contract/jan-v1-contract.js";
import { VERCEL_STALE_JOB_MS } from "../coordinator/vercel.js";
import { entryKey } from "../ledger/protocol.js";
import { record } from "./classify.js";
import { checkExpect, NOT_REPLAYED, replay, type Context, type Options } from "./ledger.js";
import { readLocks, reportLocks, type ShellLock } from "./locks.js";
import { Reads } from "./reads.js";
import type { Collector } from "./report.js";
import { timestamp } from "./safe.js";
import { isDecision, NOT_DAMAGE, notReplayed, readDecision, steady, walkLedger, type Walk } from "./walk.js";

export async function leaseShow(ctx: Context, _options: Options, out: Collector) {
  const locks = await readLocks(ctx.logA, out);
  // A wrong bucket or prefix would read as "no lease".
  if ((await new Reads(ctx.logA, out).get(entryKey(1), 1)) === null) out.unknown("no_ledger");
  reportLocks(locks, ctx.now(), out);
  out.unchecked.add("the ledger (use ledger verify)");
  out.unchecked.add("whether the holder process is alive, and whether its token is revoked");
}

const SAYS = {
  ledger_fail_closed: "Go to witness-fork-or-gap.md. Do not reconcile, take over, roll back or release.",
  unclear: "The lease or a decision changed during the run, or the records disagree. " +
    "Do not roll back or release. Run again, then escalate.",
  commit_pending_witness: "A COMMIT is waiting to be sequenced or witnessed. Do not roll back or release a lease " +
    "until it is reconciled. See \"Before you reconcile\" in witness-fork-or-gap.md.",
  commit_requires_primary_confirmation: "The COMMIT is witnessed. Do not roll back or release the lease until the " +
    "primary pointer and the approval are confirmed. Go to stuck-shell-lease.md.",
  malformed_lease: "Do not edit the lease. Escalate.",
  no_lease: "No shell lease is held. That alone never shows that a publication is safe to undo.",
  wait: "The publisher may still be working. Run again.",
  check_console: "No COMMIT is recorded for this operation. Find the alias request in the Vercel console, " +
    "then take the matching row.",
} as const;

type Verdict = keyof typeof SAYS;

/** The runbooks have no protected workflow that acts on a row, and allow nothing by hand. */
const FROZEN = "No protected workflow acts on these rows yet: keep production and publishing frozen, " +
  "escalate, and change nothing by hand.";

const CONSOLE_ROWS = {
  PROMOTE: [
    "Matching promote still pending: wait and run again.",
    "Matching promote succeeded: check that production points to the intended deployment, " +
      "then emergency-rollback.md.",
    "Matching promote failed or was skipped, production unchanged: stuck-shell-lease.md. The ABORT is " +
      "sealed and verified before any release.",
    "No matching request: stuck-shell-lease.md. No code clears this. Keep the locks.",
  ],
  ROLLBACK: [
    "Matching rollback still pending: wait and run again.",
    "Matching rollback succeeded: check that production points to the intended deployment, then " +
      "stuck-shell-lease.md, manual release. Do not run the takeover again.",
    "Matching rollback failed or was skipped: emergency-rollback.md, once production is confirmed unchanged.",
    "No matching request: stuck-shell-lease.md. No code clears this. Keep the locks.",
  ],
};

// A publication that seals an ABORT then rolls the shell back itself, and keeps
// its PROMOTE lease if that fails. Once that rollback has reached Vercel it is the
// last alias request, so nothing can settle the lease any more.
const REVERSION_ROWS = [
  "Rollback still pending: wait and run again.",
  "Rollback succeeded, failed or was skipped: no code can settle the lease now. Keep the locks for human " +
    "verification (stuck-shell-lease.md). No takeover and no release.",
  "No such rollback: take the matching promote row.",
];

/** A COMMIT decision object with no decision entry among those that were read. */
function unsequencedCommit(walk: Walk) {
  const sequenced = new Set([...walk.entries.values()].filter(isDecision).map((entry) => entry.op_id));
  return [...walk.decisions.values()].some(({ record: { decision, op_id } }) =>
    decision === "COMMIT" && !sequenced.has(op_id));
}

/** What one operation's records say about its decision. Nothing is set aside because of its time. */
async function decisionGate(ctx: Context, out: Collector, walk: Walk | undefined, opId: string) {
  // Read again after the walk: a decision can be sealed while it runs.
  const fresh = await readDecision(new Reads(ctx.logA, out), opId);
  const own = [...(walk?.entries.values() ?? [])].filter((entry) => entry.op_id === opId)
    .sort((a, b) => a.seq - b.seq);
  const sequenced: LogAEntry[] = own.filter(isDecision);
  const object = fresh?.found ? fresh.decision : undefined;
  const walked = walk?.decisions.get(opId);
  const commit = sequenced.find((entry) => entry.kind === "COMMIT");
  const values = [
    object?.record.decision, walked?.record.decision, ...sequenced.map((entry) => entry.kind as DecisionValue),
  ].filter((value): value is DecisionValue => value !== undefined);
  return {
    proposal_seq: own.find((entry) => entry.kind === "PROPOSE")?.seq ?? null,
    decision: (commit ?? sequenced[0])?.kind ?? null,
    decision_seq: (commit ?? sequenced[0])?.seq ?? null,
    decision_object: object?.record.decision ?? null,
    commit_recorded: values.includes("COMMIT"),
    commit_witnessed: commit !== undefined && walk?.witnessed(commit.seq) === true,
    // An object that does not parse, two sequenced decisions, or records that disagree.
    conflict: (fresh?.found === true && !object) || sequenced.length > 1 || new Set(values).size > 1,
    // Sealed, or replaced, since the walk listed the decisions.
    changed: fresh !== undefined && walk?.complete === true && object?.hash !== walked?.hash,
    /** True when every place a COMMIT could be was read. */
    checked: fresh !== undefined && walk !== undefined && walk.complete && walk.witness !== null,
    made: object?.record.decided_at ?? sequenced[0]?.ts,
  };
}

type Gate = Awaited<ReturnType<typeof decisionGate>>;

/** Null when nothing about the decision could be established. */
function shown({ proposal_seq, decision, decision_seq, decision_object, commit_recorded, checked }: Gate) {
  if (!checked && !commit_recorded) return null;
  return { proposal_seq, decision, decision_seq, decision_object, commit_recorded, checked };
}

/** The request the operator must find in the console. Deployment IDs stay in the lease. */
function describeRequest(shell: Extract<ShellLock, { state: "held" }>, aborted: boolean, out: Collector) {
  const { intent } = shell.lease;
  const since = timestamp(intent.started_at);
  const type = intent.action === "PROMOTE" ? "promote" : "rollback";
  out.data.look_for = { type, started_at: since, previous_request_exists: Boolean(intent.prev_last_alias_request) };
  if (aborted) {
    out.data.look_first = { type: "rollback", started_at: since };
    out.say("An ABORT is recorded, so the publisher may have sent its own rollback. Look for that first.");
    out.say("look first for: a rollback from the target back to the previous deployment");
  }
  out.say(`look for: a ${type} from the previous to the target deployment; the lease's intent started at ${since}`);
  out.say("Compare the deployment IDs with the lease privately. This output never carries them.");
  if (intent.prev_last_alias_request) {
    out.say("The lease records an earlier alias request. A match is newer than that one: compare its time privately.");
  }
}

export async function freezeExplain(ctx: Context, options: Options, out: Collector) {
  // Stays unless a replay passes, also when the walk stops early.
  out.unchecked.add(notReplayed(ctx));
  out.unchecked.add("whether the holder process is alive, and whether its token is revoked");
  out.unchecked.add("whether the primary database activated the pointer");
  out.unchecked.add("what Vercel did");
  const before = await readLocks(ctx.logA, out);
  let walk: Walk | undefined;
  try {
    walk = await steady(ctx, out, (attempt) => walkLedger(ctx, attempt));
    if (options.replay) await replay(ctx, out);
  } catch (error) {
    record(out, error);
    out.unchecked.add("the ledger: the walk stopped early");
    out.say("The ledger walk did not finish.");
  }
  const matched = options.expect
    ? await checkExpect(ctx, options.expect, walk?.witness?.length ?? null, out) : false;
  const damaged = out.findings.some((finding) => !NOT_DAMAGE.has(finding.code));

  // Read the lease again: it, or a decision, may have moved during the walk.
  const after = await readLocks(ctx.logA, out);
  const shell = after.shell.state === "unread" ? before.shell : after.shell;
  const reconcile = after.reconcile.state === "unread" ? before.reconcile : after.reconcile;

  // The operation the lease names and, for a takeover, the one it took over.
  const gates: Gate[] = [];
  if (shell.state === "held") {
    const { op_id } = shell.lease.intent;
    const ids = [op_id, ...(op_id.startsWith("rb-op-") ? [op_id.replace(/^(rb-op-)+/, "")] : [])];
    for (const id of ids) gates.push(await decisionGate(ctx, out, walk, id));
  }
  reportLocks({ shell, reconcile }, ctx.now(), out);

  // A read that failed is unknown, which is not a change.
  const leaseChanged = before.shell.state !== "unread" && after.shell.state !== "unread" &&
    before.shell.body !== after.shell.body;
  const changed = leaseChanged || walk?.changed === true || gates.some((gate) => gate.changed);
  let conflict = gates.some((gate) => gate.conflict);
  const committed = gates.some((gate) => gate.commit_recorded);
  const checked = gates.length > 0 && gates.every((gate) => gate.checked);
  // A COMMIT of any operation that is still on its way is reconciled before anything is rolled back.
  const commits = !walk ? 0 : walk.orphans.filter(({ record: { decision } }) => decision === "COMMIT").length +
    walk.unwitnessed.filter(({ kind }) => kind === "COMMIT").length;
  // A COMMIT entry the witness is not known to hold, or with the walk incomplete a COMMIT with no
  // entry among those read, may be waiting.
  const unmatched = walk !== undefined && (!walk.complete && unsequencedCommit(walk) ||
    [...walk.entries.values()].some(({ kind, seq }) => kind === "COMMIT" && walk.witnessed(seq) !== true));

  if (shell.state === "held") {
    const [own, original] = gates as [Gate, Gate | undefined];
    // A decision older than the lease means the operation ID was used before. It is not set aside.
    if (own.made !== undefined && Date.parse(own.made) < Date.parse(shell.lease.intent.started_at)) {
      conflict = true;
      out.say("A decision of this operation is older than the lease, so its ID may have been used before. Escalate.");
    }
    out.data.operation = shown(own);
    if (original) out.data.original_operation = shown(original);
    out.data.ledger_epoch = walk?.complete
      ? [...walk.entries.values()].reduce((max, entry) => Math.max(max, entry.epoch), 0) : null;
    if (!checked) out.say("decisions: not checked, not everything could be read");
  }

  let verdict: Verdict | null;
  if (damaged) verdict = "ledger_fail_closed";
  else if (changed || conflict) verdict = "unclear";
  else if (commits > 0) verdict = "commit_pending_witness";
  else if (committed) {
    const open = gates.filter((gate) => gate.commit_recorded && !gate.commit_witnessed);
    // "Pending" is only said when everywhere the entry and its witness could be was read.
    verdict = !open.length ? "commit_requires_primary_confirmation"
      : open.every((gate) => gate.checked) ? "commit_pending_witness" : null;
  } else if (out.unknowns.length) verdict = null;
  else if (shell.state === "malformed") verdict = "malformed_lease";
  else if (shell.state !== "held") verdict = "no_lease";
  else if (ctx.now().getTime() - Date.parse(shell.lease.acquired_at) < VERCEL_STALE_JOB_MS) verdict = "wait";
  // The recovery rows need every place a COMMIT could be to have been read.
  else verdict = checked ? "check_console" : null;

  out.data.verdict = verdict;
  if (verdict === "unclear") out.unknown("records_changed_or_disagree");
  out.say(verdict ? `verdict ${verdict}: ${SAYS[verdict]}`
    : "no verdict: not everything could be read. Do not roll back or release on this result.");
  // Said whatever the verdict and the lease are.
  if (!verdict?.startsWith("commit_")) {
    if (committed) out.say("A COMMIT is recorded for this operation. Do not roll back or release the lease.");
    else if (commits > 0 || unmatched) {
      out.say("A COMMIT may be waiting to be sequenced or witnessed. Do not roll back or release a lease.");
    }
  }
  if (shell.state === "held") {
    out.say("This tool cannot see whether the primary database activated the pointer, or what Vercel did.");
  }

  if (verdict === "check_console" && shell.state === "held") {
    const { intent } = shell.lease;
    const aborted = intent.action === "PROMOTE" &&
      (gates[0]!.decision === "ABORT" || gates[0]!.decision_object === "ABORT");
    describeRequest(shell, aborted, out);
    const next = [...CONSOLE_ROWS[intent.action]];
    if (intent.action === "PROMOTE" && intent.expected_epoch < Number(out.data.ledger_epoch)) {
      next.push("The lease's epoch is below the ledger's: if the promote succeeded, do not run the takeover. " +
        "Keep production and publishing frozen and escalate.");
    }
    if (aborted) next.unshift(...REVERSION_ROWS);
    next.unshift(FROZEN);
    out.data.next = next;
    for (const row of next) out.say(row);
  }

  if (verdict === "no_lease" && !out.data.replay) out.say(NOT_REPLAYED);
  if (shell.state === "held" && (!out.data.replay || !matched)) {
    const how = ctx.replayAvailable ? "run again with --replay and --expect"
      : `${matched ? "a full inspection is still needed" : "run again with --expect"}. ` +
        'Replay is off here, so this is not the inspection that "Before you reconcile" asks for';
    out.unchecked.add(`before any write, ${how}`);
    out.say(`Before any write, ${how}.`);
  }
  if (reconcile.state === "malformed" || reconcile.state === "held") {
    out.say(`See "The reconcile lock" in stuck-shell-lease.md.`);
  }
  if (walk && (walk.orphans.length || walk.unwitnessed.length)) {
    out.data.waiting = {
      orphaned_decisions: walk.complete ? walk.orphans.length : null,
      unwitnessed: walk.unwitnessedKnown ? walk.unwitnessed.length : null,
      // A count from an incomplete list could read as "none".
      commits: walk.complete && walk.unwitnessedKnown ? commits : null,
    };
    out.say('Before reconciling, see "Before you reconcile" in witness-fork-or-gap.md.');
  }
}
