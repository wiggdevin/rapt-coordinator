/**
 * The read-only operator CLI, as a library. `run` takes its target from the
 * environment and is the way to reach a store. `inspect` takes stores the caller
 * has built, such as the in-memory fakes, and is for tests.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { AesGcmPayloadCipher, type PayloadCipher } from "../ledger/cipher.js";
import { entryKey } from "../ledger/protocol.js";
import type { ConditionalObjectStore, WitnessStore } from "../ledger/wal.js";
import type { StorageRuntime } from "../storage/index.js";
import { SPENT, type Limits, type Spent } from "./budget.js";
import { isEncodingError, record } from "./classify.js";
import { freezeExplain, leaseShow, noVerdict } from "./lease.js";
import { checkpoint, head, pending, proposals, verify, type Context, type Options } from "./ledger.js";
import { readOnlyObjects, readOnlyWitness } from "./readonly.js";
import { Collector, type Report } from "./report.js";
import { environmentName, parseAnchor, readTarget, UsageError, type Anchor, type Env } from "./settings.js";
import { SHAPES } from "./shapes.js";
import { judgeEntry } from "./walk.js";

export type { Options, Report, Env, StorageRuntime, Limits, Anchor };
export type { Issue, Rows, Status } from "./report.js";
export { LIMITS } from "./budget.js";

type OptionName = keyof Options;

/** A command may return the step that draws its conclusion, run once nothing is left to read. */
type Execute = (context: Context, options: Options, out: Collector) => Promise<void | (() => void)>;

const COMMANDS = {
  "ledger head": { execute: head, options: ["expect"] },
  "ledger verify": { execute: verify, options: ["from", "to", "replay"] },
  "ledger proposals": { execute: proposals, options: [] },
  "ledger pending": { execute: pending, options: [] },
  "ledger checkpoint": { execute: checkpoint, options: [] },
  "lease show": { execute: leaseShow, options: [] },
  "freeze explain": { execute: freezeExplain, options: ["expect", "replay"] },
} satisfies Record<string, { execute: Execute; options: OptionName[] }>;

export type CommandName = keyof typeof COMMANDS;

export const USAGE = [
  "rapt-ops ledger head [--expect SEQ:HASH]",
  "rapt-ops ledger verify [--from N] [--to M] [--replay]",
  "rapt-ops ledger proposals | pending | checkpoint",
  "rapt-ops lease show",
  "rapt-ops freeze explain [--replay] [--expect SEQ:HASH]",
  "--replay runs only against a local store.",
];

export interface Stores {
  logA: ConditionalObjectStore;
  witnessB: WitnessStore;
  /** Needed only for `replay`. */
  cipher?: PayloadCipher;
  now?: () => Date;
  /** Waited before a second look at a write that may be in progress. */
  sleep?: (ms: number) => Promise<void>;
  /** How many requests other than GET were refused under these stores. */
  refused?: () => number;
  /** Which part of the read budget ran out, if any. */
  exhausted?: () => Spent | null;
  /** Cuts off anything still being read, so that nothing runs past the report. */
  close?: () => void;
  /** A head recorded earlier that the log must still hold. Null: one is required and none is configured. */
  anchor?: Anchor | null;
}

/**
 * A wrong bucket or prefix can hold another, healthy ledger. A head recorded
 * earlier tells them apart. False when this is shown to be another one.
 */
async function checkTarget(context: Context, anchor: Anchor | null, out: Collector) {
  if (!anchor) {
    out.unknown("target_unverified");
    out.say("No RAPT_OPS_LEDGER_ANCHOR is set, so nothing shows this is the ledger you mean.");
    return true;
  }
  let body: string | null;
  try {
    const stored = await context.logA.get(entryKey(anchor.seq));
    // Nothing at all in either store is an unverified target, not proof of damage.
    if (!stored && !(await context.logA.list("log/seq-")).length &&
        (await context.witnessB.getHistory?.())?.length === 0) {
      out.unknown("no_ledger");
      out.unknown("target_unverified");
      out.say("Both stores are empty under these settings, so nothing was checked.");
      return false;
    }
    body = stored?.body ?? null;
  } catch (error) {
    if (!isEncodingError(error)) {
      record(out, error);
      out.unknown("target_unverified");
      return true;
    }
    body = null;
  }
  const entry = body === null ? undefined : judgeEntry({ body }, anchor.seq, new Collector());
  if (entry?.entry_hash === anchor.hash) return true;
  out.finding("target_anchor_mismatch");
  out.say("The log does not hold the recorded head. It may be another ledger, or it may have been rewritten.");
  out.say("The command did not run. Check the target settings, then witness-fork-or-gap.md.");
  out.unchecked.add("everything else");
  return false;
}

/**
 * PR 9 leaves this object when a check has failed, and refuses to publish until a
 * full audit passes. Before PR 9 it never exists.
 */
const AUDIT_FENCE_KEY = "audit/fence.json";

async function checkFence(context: Context, out: Collector) {
  try {
    if (!await context.logA.get(AUDIT_FENCE_KEY)) return;
  } catch (error) {
    if (!isEncodingError(error)) {
      record(out, error);
      return;
    }
  }
  out.finding("audit_fence_present");
  out.say("The ledger is fenced: a check failed, and nothing is published until a full audit passes.");
  out.say("See witness-fork-or-gap.md. This tool does not run the audit.");
}

const ENVIRONMENTS: ReadonlySet<unknown> = new Set(["staging", "production", "local", null]);

/** Options from a caller that does not type-check are held to the same forms as arguments. */
function usable(options: Options) {
  const whole = (value: unknown) => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 1);
  const { from, to, expect, replay } = options;
  return whole(from) && whole(to) && (replay === undefined || typeof replay === "boolean") &&
    (expect === undefined || (whole(expect.seq) && typeof expect.hash === "string" &&
      parseAnchor(`${expect.seq}:${expect.hash}`) !== null));
}

async function examine(
  name: CommandName, stores: Stores, options: Options, environment: string | null,
): Promise<Report> {
  const out = new Collector();
  if (!Object.hasOwn(COMMANDS, name) || !ENVIRONMENTS.has(environment) || !usable(options)) {
    out.say("Invalid command, environment or options");
    return out.report(null, null, "usage");
  }
  const live = environment === "staging" || environment === "production";
  if (live && options.replay) {
    out.say("--replay runs only against a local store: live replay is off");
    return out.report(name, environment, "usage");
  }
  let writes = 0;
  const attempted = () => void writes++;
  // Commands only ever see views that refuse to write.
  const context: Context = {
    logA: readOnlyObjects(stores.logA, attempted),
    witnessB: readOnlyWitness(stores.witnessB, attempted),
    cipher: stores.cipher ?? new AesGcmPayloadCipher(randomBytes(32), "staging"),
    now: stores.now ?? (() => new Date()),
    sleep: stores.sleep ?? ((ms) => delay(ms)),
    replayAvailable: !live,
  };
  let conclude: (() => void) | void = undefined;
  try {
    if (stores.anchor === undefined || await checkTarget(context, stores.anchor, out)) {
      await checkFence(context, out);
      conclude = await COMMANDS[name].execute(context, options, out);
    }
  } catch (error) {
    record(out, error);
    out.unchecked.add("the command stopped early: what comes after the failure was not checked");
  }
  // A write was attempted. That is a bug: the run is not ok, even if the refusal was caught on the way.
  if (writes || stores.refused?.()) out.unknown("write_refused");
  const spent = stores.exhausted?.();
  if (spent) out.unknown(`read_budget_${SPENT.includes(spent) ? spent : "limit"}`);
  stores.close?.();
  try {
    conclude?.();
  } catch (error) {
    record(out, error);
  }
  if (name === "freeze explain" && out.data.verdict === undefined) noVerdict(out);
  if (!SHAPES[name].safeParse(out.data).success) out.withhold();
  return out.report(name, environment);
}

/**
 * Runs one command against stores the caller built: for tests. A production run
 * takes its target from the environment, through `run`, which holds it to the
 * workflow's settings.
 */
export async function inspect(
  name: CommandName, stores: Stores, options: Options = {}, environment: string | null = null,
): Promise<Report> {
  if (environment === "production") {
    const out = new Collector();
    out.say("inspect() with stores built by the caller is for tests: production runs go through run()");
    return out.report(null, null, "usage");
  }
  return examine(name, stores, options, environment);
}

function integer(value: string) {
  const parsed = /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) throw new UsageError("--from and --to take a sequence number from 1");
  return parsed;
}

function parse(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      // All of them are collected, so that one given twice is seen rather than quietly replaced.
      options: {
        from: { type: "string", multiple: true }, to: { type: "string", multiple: true },
        expect: { type: "string", multiple: true }, replay: { type: "boolean", multiple: true },
      },
    });
  } catch {
    // parseArgs quotes the argument. Do not echo it.
    throw new UsageError("Invalid arguments");
  }
  const name = parsed.positionals.join(" ");
  if (!Object.hasOwn(COMMANDS, name)) throw new UsageError("Unknown command");
  const command = name as CommandName;
  const allowed: readonly string[] = COMMANDS[command].options;
  if (Object.keys(parsed.values).some((option) => !allowed.includes(option))) {
    throw new UsageError(`That option does not apply to ${command}`);
  }
  if (Object.values(parsed.values).some((given) => (given as unknown[]).length > 1)) {
    throw new UsageError("An option was given twice");
  }
  const [from] = parsed.values.from ?? [];
  const [to] = parsed.values.to ?? [];
  const [expect] = parsed.values.expect ?? [];
  const [replay] = parsed.values.replay ?? [];
  const options: Options = {};
  if (from !== undefined) options.from = integer(from);
  if (to !== undefined) options.to = integer(to);
  if (options.from !== undefined && options.to !== undefined && options.from > options.to) {
    throw new UsageError("--from is after --to");
  }
  if (expect !== undefined) {
    const anchor = parseAnchor(expect);
    if (!anchor) throw new UsageError("--expect takes SEQ:HASH, as `ledger head` prints it");
    options.expect = anchor;
  }
  if (replay) options.replay = true;
  return { command, options };
}

/** Runs one command against the target named by `env`. Never throws. */
export async function run(argv: string[], env: Env, runtime?: StorageRuntime, limits?: Limits): Promise<Report> {
  const environment = environmentName(env);
  try {
    const { command, options } = parse(argv);
    // Fresh stores for every run: nothing read before is reused.
    const target = readTarget(env, { replay: options.replay === true }, runtime, limits);
    return await examine(command, { ...target, now: runtime?.now }, options, environment);
  } catch (error) {
    const out = new Collector();
    if (error instanceof UsageError) {
      out.say(error.message);
      for (const line of USAGE) out.say(line);
      return out.report(null, environment, "usage");
    }
    record(out, error);
    return out.report(null, environment);
  }
}
