/** `lease show` and `freeze explain`. */
import type { LogAEntry } from "../contract/jan-v1-contract.js";
import { VERCEL_STALE_JOB_MS } from "../coordinator/vercel.js";
import { entryKey } from "../ledger/protocol.js";
import { record } from "./classify.js";
import { checkExpect, replay, type Context, type Options } from "./ledger.js";
import { deploymentId, readLocks, reportLocks } from "./locks.js";
import { Reads } from "./reads.js";
import type { Collector } from "./report.js";
import { bySequence, isDecision, readDecision, walkLedger, type Walk } from "./walk.js";

export async function leaseShow(ctx: Context, _options: Options, out: Collector) {
  const locks = await readLocks(ctx.logA, out);
  // A wrong bucket or prefix would read as "no lease".
  if ((await new Reads(ctx.logA, out).get(entryKey(1), 1)) === null) out.unknown("no_ledger");
  reportLocks(locks, ctx.now(), out);
  out.unchecked.add("the ledger (use ledger verify)");
  out.unchecked.add("whether the holder process is alive, and whether its token is revoked");
}

/** Findings that are work left half done, not a ledger that reconstruct() would refuse. */
const NOT_DAMAGE = new Set(["unwitnessed", "orphaned_decision"]);

const SAYS = {
  ledger_fail_closed: "Go to witness-fork-or-gap.md. Do not reconcile, take over or release.",
  unclear: "The lease or its operation's decision changed during the run. Run again.",
  malformed_lease: "Do not edit the lease. Escalate.",
  no_lease: "No shell lease is held.",
  wait: "The publisher may still be working. Run again.",
  committed: "A COMMIT is recorded. Go to stuck-shell-lease.md. Do not run a takeover only to free the lease.",
  check_console: "Find the alias request below in the Vercel console, then take the matching row.",
} as const;

type Verdict = keyof typeof SAYS;

const CONSOLE_ROWS = {
  PROMOTE: [
    "Matching promote still pending: wait and run again.",
    "Matching promote succeeded: emergency-rollback.md.",
    "Matching promote failed or was skipped, production unchanged: stuck-shell-lease.md, manual release.",
    "No matching request: stuck-shell-lease.md. No code clears this.",
  ],
  ROLLBACK: [
    "Matching rollback still pending: wait and run again.",
    "Matching rollback succeeded: stuck-shell-lease.md, manual release. Do not run the takeover again.",
    "Matching rollback failed or was skipped: emergency-rollback.md.",
    "No matching request: stuck-shell-lease.md. No code clears this.",
  ],
};

// A publication that seals an ABORT then rolls the shell back itself, and keeps
// its PROMOTE lease if that fails. A takeover cannot settle such a lease.
const REVERSION_ROWS = [
  "Rollback still pending: wait and run again.",
  "Rollback succeeded: stuck-shell-lease.md, manual release. Do not run a takeover.",
  "Rollback failed or was skipped: freeze. Revert the primary pointers, then the shell, by hand. " +
    "Then stuck-shell-lease.md, manual release.",
  "No such rollback: take the matching promote row.",
];

function operation(walk: Walk, entries: LogAEntry[], opId: string) {
  const own = entries.filter((entry) => entry.op_id === opId);
  const sequenced = own.find(isDecision);
  const object = walk.decisions.get(opId)?.record;
  return {
    // The object says when the decision was made. Its entry can be appended later.
    made: object ? { kind: object.decision, at: object.decided_at }
      : sequenced && { kind: sequenced.kind, at: sequenced.ts },
    shown: {
      proposal_seq: own.find((entry) => entry.kind === "PROPOSE")?.seq ?? null,
      decision: sequenced?.kind ?? object?.decision ?? null,
      decision_seq: sequenced?.seq ?? null,
    },
  };
}

export async function freezeExplain(ctx: Context, options: Options, out: Collector) {
  // Stays unless a replay passes, also when the walk stops early.
  out.unchecked.add("payload contents and baselines (use --replay)");
  out.unchecked.add("whether the holder process is alive, and whether its token is revoked");
  out.unchecked.add("whether the primary database activated the pointer");
  out.unchecked.add("what Vercel did");
  const before = await readLocks(ctx.logA, out);
  let walk: Walk | undefined;
  try {
    walk = await walkLedger(ctx, out);
    if (options.replay) await replay(ctx, out);
  } catch (error) {
    record(out, error);
  }
  const matched = options.expect
    ? await checkExpect(ctx, options.expect, walk?.witness?.length ?? null, out) : false;
  const damaged = out.findings.some((finding) => !NOT_DAMAGE.has(finding.code));

  // Read the lease again: it, or its decision, may have moved during the walk.
  const after = await readLocks(ctx.logA, out);
  const shell = after.shell.state === "unread" ? before.shell : after.shell;
  const reconcile = after.reconcile.state === "unread" ? before.reconcile : after.reconcile;
  // A read that failed also shows here, but it is unknown and gives no verdict first.
  let changed = before.shell.body !== after.shell.body;
  if (walk && shell.state === "held") {
    const { op_id } = shell.lease.intent;
    const fresh = await readDecision(new Reads(ctx.logA, out), op_id);
    if (fresh?.found && fresh.decision?.hash !== walk.decisions.get(op_id)?.hash) changed = true;
  }
  reportLocks({ shell, reconcile }, ctx.now(), out);

  let committed = false;
  let aborted = false;
  if (walk && shell.state === "held" && !walk.complete) {
    out.data.operation = null;
    out.data.ledger_epoch = null;
    out.say("operation: not checked, not every entry could be used");
  } else if (walk && shell.state === "held") {
    const { intent } = shell.lease;
    const entries = bySequence(walk.entries);
    const own = operation(walk, entries, intent.op_id);
    // A decision older than the intent belongs to an earlier use of the same ID.
    const current = own.made !== undefined && Date.parse(own.made.at) >= Date.parse(intent.started_at);
    const publishing = intent.action === "PROMOTE" && current;
    committed = publishing && own.made?.kind === "COMMIT";
    aborted = publishing && own.made?.kind === "ABORT";
    const reused = own.made?.kind === "COMMIT" && !current;
    const ledgerEpoch = entries.reduce((max, entry) => Math.max(max, entry.epoch), 0);
    out.data.operation = { ...own.shown, reused_id: reused };
    out.data.ledger_epoch = ledgerEpoch;
    if (intent.op_id.startsWith("rb-op-")) {
      out.data.original_operation = operation(walk, entries, intent.op_id.replace(/^(rb-op-)+/, "")).shown;
    }
    if (reused) {
      out.say("The operation ID was reused, so its old COMMIT does not count.");
      out.say("A takeover looks a COMMIT up by operation ID alone and would still count it.");
    }
  }
  if (shell.state === "held" && (!out.data.replay || !matched)) {
    out.unchecked.add("before any write, run again with --replay and --expect");
    out.say("Before any write, run again with --replay and --expect.");
  }

  let verdict: Verdict | null;
  if (damaged) verdict = "ledger_fail_closed";
  else if (out.unknowns.length) verdict = null;
  else if (changed) verdict = "unclear";
  else if (shell.state === "malformed") verdict = "malformed_lease";
  else if (shell.state !== "held") verdict = "no_lease";
  else if (ctx.now().getTime() - Date.parse(shell.lease.acquired_at) < VERCEL_STALE_JOB_MS) verdict = "wait";
  else verdict = committed ? "committed" : "check_console";

  out.data.verdict = verdict;
  if (verdict === "unclear") out.unknown("lease_changed");
  out.say(verdict ? `verdict ${verdict}: ${SAYS[verdict]}` : "no verdict: not everything could be read");

  if (verdict === "check_console" && shell.state === "held") {
    const { intent } = shell.lease;
    const newerThan = intent.prev_last_alias_request?.requestedAt ?? 0;
    const lookFor = {
      type: intent.action === "PROMOTE" ? "promote" : "rollback",
      from: deploymentId(intent.prev_deployment_id),
      to: deploymentId(intent.target_deployment_id),
      newer_than_ms: newerThan,
    };
    const newer = newerThan ? `, newer than ${new Date(newerThan).toISOString()}` : "";
    const next = [...CONSOLE_ROWS[intent.action]];
    if (intent.action === "PROMOTE" && intent.expected_epoch < Number(out.data.ledger_epoch)) {
      next.push("The lease's epoch is below the ledger's: if the promote succeeded, roll back by hand " +
        "and use the manual release, not a takeover.");
    }
    out.data.look_for = lookFor;
    if (aborted) {
      out.data.look_first = { type: "rollback", from: lookFor.to, to: lookFor.from, newer_than_ms: newerThan };
      next.unshift(...REVERSION_ROWS);
      out.say("An ABORT is recorded, so the publisher may have sent its own rollback. Look for that first.");
      out.say(`look first for: rollback from ${lookFor.to} to ${lookFor.from}${newer}`);
    }
    out.data.next = next;
    out.say(`look for: ${lookFor.type} from ${lookFor.from} to ${lookFor.to}${newer}`);
    for (const row of next) out.say(row);
  }
  if (reconcile.state === "malformed" || reconcile.state === "held") {
    out.say(`See "The reconcile lock" in stuck-shell-lease.md.`);
  }
  if (walk && (walk.orphans.length || walk.unwitnessed.length)) {
    out.data.waiting = {
      orphaned_decisions: walk.complete ? walk.orphans.length : null,
      unwitnessed: walk.unwitnessedKnown ? walk.unwitnessed.length : null,
    };
    out.say('Before reconciling, see "Before you reconcile" in witness-fork-or-gap.md.');
  }
}
