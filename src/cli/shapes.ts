/**
 * The closed set of what a report's `data` can hold, command by command. A report
 * is checked against it before it is returned, so a value that slipped past the
 * code that read it is withheld instead of published. A command that stopped
 * early leaves keys out. None may be added.
 */
import { z } from "zod";
import {
  DecisionValueSchema, GrantingOpTypeSchema, LogEntryKindSchema, RestrictingOpTypeSchema,
} from "../contract/jan-v1-contract.js";
import { NEXT_ROWS, VERDICTS } from "./lease.js";
import { ROW_LIMIT } from "./report.js";
import { MAX_COUNTER } from "./safe.js";

const object = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const number = z.number().int().nonnegative().max(MAX_COUNTER);
const maybe = number.nullable();
const flag = z.boolean();
/** The one form `timestamp` returns. */
const time = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/).nullable();
const list = <T extends z.ZodTypeAny>(row: T) => object({ total: number, rows: z.array(row).max(ROW_LIMIT) });
const kind = LogEntryKindSchema;
const opType = z.union([RestrictingOpTypeSchema, GrantingOpTypeSchema]).nullable();
const decision = DecisionValueSchema.nullable();
/** The age of a lease written in any year `timestamp` takes, early or late. */
const age = z.number().int().min(-4e9).max(4e9).nullable();

const replay = object({
  epoch: maybe, witnessed_seq: maybe, log_seq: maybe, editions: number, withdrawn_editions: number,
  withdrawn_copies: number, deleted_orders: number, consumed_approvals: number, pending_commits: number,
  orphaned_decisions: number,
}).nullable();

const shellLease = z.union([
  object({ state: z.enum(["absent", "unread", "malformed"]) }),
  object({ state: z.literal("released"), generation: maybe }),
  object({
    state: z.literal("held"), generation: maybe, acquired_at: time, age_seconds: age, expires_at: time,
    action: z.enum(["PROMOTE", "ROLLBACK"]), takeover: flag, expected_epoch: maybe, started_at: time,
    previous_request_exists: flag,
  }),
]);
const reconcileLock = z.union([
  object({ state: z.enum(["absent", "unread", "malformed"]) }),
  object({ state: z.literal("released"), generation: maybe }),
  object({ state: z.literal("held"), generation: maybe, expires_at: time, expired: flag }),
]);

const operation = object({
  proposal_seq: maybe, decision, decision_seq: maybe, decision_object: decision, commit_recorded: flag,
  checked: flag,
}).nullable();
const request = object({ type: z.enum(["promote", "rollback"]), started_at: time });

const shape = <T extends z.ZodRawShape>(keys: T) => object(keys).partial().strict();

export const SHAPES = {
  "ledger head": shape({
    witness: object({ seq: number, epoch: maybe, updated_at: time }).nullable(),
    log: object({ seq: number, epoch: maybe, kind, op_type: opType, ts: time }).partial().strict(),
    agreement: z.enum(["unknown", "witness_ahead", "mismatch", "log_ahead", "level"]),
    behind: maybe,
    record: z.string().regex(/^[1-9]\d{0,11}:[a-f0-9]{64}$/).nullable(),
  }),
  "ledger verify": shape({
    range: object({ from: number, to: number }).nullable(), length: number, witnessed: maybe, checked: number, replay,
  }),
  "ledger proposals": shape({
    open_proposals: list(object({
      seq: number, epoch: maybe, op_type: opType, ts: time, witnessed: flag.nullable(), decision_object: decision,
    })).nullable(),
  }),
  "ledger pending": shape({
    orphaned_decisions: list(object({ decision: DecisionValueSchema, ref_seq: maybe, decided_at: time })).nullable(),
    unwitnessed: list(object({ seq: number, kind, op_type: opType, ts: time })).nullable(),
    markers: object({ total: number, with_sequenced_decision: maybe }).nullable(),
  }),
  "ledger checkpoint": shape({
    latest_baseline: object({ proposal_seq: number, commit_seq: number, committed_at: time, entries_since: number })
      .nullable(),
    baselines: object({ committed: number, open: number }).nullable(),
    bundles: object({ total: number, latest_seq: maybe, inconsistent: maybe, invalid: number }).nullable(),
  }),
  "lease show": shape({ shell_lease: shellLease, reconcile_lock: reconcileLock }),
  "freeze explain": shape({
    shell_lease: shellLease,
    reconcile_lock: reconcileLock,
    verdict: z.enum(VERDICTS),
    operation,
    original_operation: operation,
    earlier_takeovers: list(operation),
    ledger_epoch: maybe,
    look_for: request.extend({ previous_request_exists: flag }).strict(),
    look_first: request,
    next: z.array(z.string().refine((row) => NEXT_ROWS.has(row))),
    waiting: object({ orphaned_decisions: maybe, unwitnessed: maybe, commits: maybe }),
    replay,
  }),
};
