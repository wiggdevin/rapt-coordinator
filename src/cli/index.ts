/**
 * The read-only operator CLI, as a library. `inspect` runs a command against
 * stores the caller supplies; `run` takes its target from the environment.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { AesGcmPayloadCipher, type PayloadCipher } from "../ledger/cipher.js";
import type { ConditionalObjectStore, WitnessStore } from "../ledger/wal.js";
import type { StorageRuntime } from "../storage/index.js";
import { record } from "./classify.js";
import { freezeExplain, leaseShow } from "./lease.js";
import { checkpoint, head, pending, proposals, verify, type Context, type Options } from "./ledger.js";
import { readOnlyObjects, readOnlyWitness } from "./readonly.js";
import { Collector, type Report } from "./report.js";
import { environmentName, readTarget, UsageError, type Env } from "./settings.js";

export type { Options, Report, Env, StorageRuntime };
export type { Issue, Rows, Status } from "./report.js";

type OptionName = keyof Options;

const COMMANDS = {
  "ledger head": { execute: head, options: ["expect"] },
  "ledger verify": { execute: verify, options: ["from", "to", "replay"] },
  "ledger proposals": { execute: proposals, options: [] },
  "ledger pending": { execute: pending, options: [] },
  "ledger checkpoint": { execute: checkpoint, options: [] },
  "lease show": { execute: leaseShow, options: [] },
  "freeze explain": { execute: freezeExplain, options: ["expect", "replay"] },
} satisfies Record<string, { execute: typeof head; options: OptionName[] }>;

export type CommandName = keyof typeof COMMANDS;

export const USAGE = [
  "rapt-ops ledger head [--expect SEQ:HASH]",
  "rapt-ops ledger verify [--from N] [--to M] [--replay]",
  "rapt-ops ledger proposals | pending | checkpoint",
  "rapt-ops lease show",
  "rapt-ops freeze explain [--replay] [--expect SEQ:HASH]",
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
}

export async function inspect(
  name: CommandName, stores: Stores, options: Options = {}, environment: string | null = null,
): Promise<Report> {
  const out = new Collector();
  // Commands only ever see views that refuse to write.
  const context: Context = {
    logA: readOnlyObjects(stores.logA),
    witnessB: readOnlyWitness(stores.witnessB),
    cipher: stores.cipher ?? new AesGcmPayloadCipher(randomBytes(32), "staging"),
    now: stores.now ?? (() => new Date()),
    sleep: stores.sleep ?? ((ms) => delay(ms)),
  };
  try {
    await COMMANDS[name].execute(context, options, out);
  } catch (error) {
    record(out, error);
    out.unchecked.add("the command stopped early: what comes after the failure was not checked");
  }
  // A request other than GET was attempted. That is a bug: the run is not ok.
  if (stores.refused?.()) out.unknown("write_refused");
  return out.report(name, environment);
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
      options: {
        from: { type: "string" }, to: { type: "string" }, expect: { type: "string" }, replay: { type: "boolean" },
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
  const { from, to, expect, replay } = parsed.values;
  const options: Options = {};
  if (from !== undefined) options.from = integer(from);
  if (to !== undefined) options.to = integer(to);
  if (options.from !== undefined && options.to !== undefined && options.from > options.to) {
    throw new UsageError("--from is after --to");
  }
  if (expect !== undefined) {
    const match = /^([1-9]\d{0,14}):([a-f0-9]{64})$/.exec(expect);
    if (!match) throw new UsageError("--expect takes SEQ:HASH, as `ledger head` prints it");
    options.expect = { seq: Number(match[1]), hash: match[2]! };
  }
  if (replay) options.replay = true;
  return { command, options };
}

/** Runs one command against the target named by `env`. Never throws. */
export async function run(argv: string[], env: Env, runtime?: StorageRuntime): Promise<Report> {
  const environment = environmentName(env);
  try {
    const { command, options } = parse(argv);
    const target = readTarget(env, { replay: options.replay === true }, runtime);
    return await inspect(command, { ...target, now: runtime?.now, sleep: runtime?.sleep }, options, environment);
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
