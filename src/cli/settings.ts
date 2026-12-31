/**
 * The target comes from the environment. Every message here is built from fixed
 * words and setting names, never from a value or from an exception's own text.
 */
import { randomBytes } from "node:crypto";
import {
  createStoresFromEnv, readStorageConfig, requiredStorageVariables, type StorageEnvironment,
} from "../config/index.js";
import type { CheckpointKeys } from "../ledger/checkpoint.js";
import { R2ObjectStore, B2WitnessStore, type S3Options, type StorageRuntime } from "../storage/index.js";
import { validatePath } from "../storage/s3.js";
import type { ConditionalObjectStore, WitnessStore } from "../ledger/wal.js";
import { budgeted, LIMITS, type Limits, type Spent } from "./budget.js";
import { guardTransport } from "./readonly.js";

export type Env = Record<string, string | undefined>;
export type EnvironmentName = "staging" | "production" | "local";

export class UsageError extends Error {
  override name = "UsageError";
}

/** A ledger head recorded earlier: a sequence number and its entry hash. */
export interface Anchor {
  seq: number;
  hash: string;
}

export interface Target {
  logA: ConditionalObjectStore;
  witnessB: WitnessStore;
  /** The ledger's ID and public key: what a decision proof and a checkpoint are verified with. */
  checkpoints: CheckpointKeys;
  refused: () => number;
  exhausted: () => Spent | null;
  /** A wait that counts against the run's deadline. */
  sleep: (ms: number) => Promise<void>;
  /** Cuts off what is still running. False if something had not ended in time. */
  close: () => Promise<boolean>;
  /** The head a live ledger must still hold. A local target has none. */
  anchor?: Anchor;
}

const TARGETS = [
  "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL", "WITNESS_B_ENDPOINT", "WITNESS_B_BUCKET", "WITNESS_B_REGION",
] as const;
// The CLI's own names, so it never picks up the runtime's read-write keys.
const CREDENTIALS = [
  "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY",
] as const;
const PAYLOAD_KEYS = ["WAL_AES_GCM_KEY_HEX", "WAL_AES_GCM_KEY_ID", "WAL_AES_GCM_HISTORICAL_KEYS_JSON"] as const;
// Public values that the runtime requires outside local, to know which ledger and whose checkpoints.
const CHECKPOINT = ["WAL_CHECKPOINT_LEDGER_ID", "WAL_CHECKPOINT_PUBLIC_KEY_PEM"] as const;
const SIGNING_KEY = "WAL_CHECKPOINT_PRIVATE_KEY_PEM";
/** Local mode refuses all of these, so a live setting is never half used. */
const LIVE_SETTINGS = [
  ...TARGETS, ...CREDENTIALS, ...CREDENTIALS.map((name) => `RAPT_OPS_${name}`), ...PAYLOAD_KEYS,
  "RAPT_STORE_PREFIX", "RAPT_OPS_PREFIX_IS_ROOT", "RAPT_OPS_LEDGER_ANCHOR", ...CHECKPOINT, SIGNING_KEY,
];
// Literal addresses only, in one spelling: a host name can be pointed anywhere, and other spellings of a
// number are rewritten before the request is sent.
const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|\[::1\])(:\d{1,5})?\/?$/;
// An S3 bucket name, so that nothing in it can reach outside the bucket's own path.
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const KNOWN = new Set<string>([...requiredStorageVariables, "RAPT_STORE_PREFIX", ...PAYLOAD_KEYS, ...CHECKPOINT]);

export function environmentName(env: Env): EnvironmentName | null {
  const name = env.RAPT_ENVIRONMENT;
  return name === "staging" || name === "production" || name === "local" ? name : null;
}

/** At most 12 digits: a longer sequence has no key in Log A. */
export function parseAnchor(value: string): Anchor | null {
  const match = /^([1-9]\d{0,11}):([a-f0-9]{64})$/.exec(value);
  return match ? { seq: Number(match[1]), hash: match[2]! } : null;
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value?.trim()) throw new UsageError(`Missing ${name}`);
  return value;
}

/** The runtime's message, rebuilt from its fixed words and a setting name this file knows. */
function settingsError(error: unknown, rename: (name: string) => string) {
  const match = error instanceof Error
    // A bucket mismatch ends with the word the runtime found in the name. That part is not repeated.
    ? /^(Missing|Invalid|Environment mismatch for) ([A-Z0-9_]+(?: and [A-Z0-9_]+)?)(?: contains [a-z]+)?$/
      .exec(error.message) : null;
  const names = match?.[2]!.split(" and ") ?? [];
  return new UsageError(match && names.every((name) => KNOWN.has(name))
    ? `${match[1]} ${names.map(rename).join(" and ")}` : "Invalid storage settings");
}

/**
 * A local ledger's ID and public key, read as the runtime reads them. The other
 * values only satisfy its parser. No signing key is ever passed.
 */
function localCheckpoints(env: Env): CheckpointKeys {
  const unused = "unused-local";
  const settings: StorageEnvironment & Record<string, string> = {
    RAPT_ENVIRONMENT: "local", CLOUDFLARE_ACCOUNT_ID: unused, R2_BUCKET_WAL: unused, WITNESS_B_BUCKET: unused,
    WITNESS_B_ENDPOINT: "https://unused.invalid", WITNESS_B_REGION: unused,
    R2_ACCESS_KEY_ID: unused, R2_SECRET_ACCESS_KEY: unused,
    WITNESS_B_ACCESS_KEY_ID: unused, WITNESS_B_SECRET_ACCESS_KEY: unused,
    WAL_AES_GCM_KEY_HEX: randomBytes(32).toString("hex"),
  };
  for (const name of CHECKPOINT) settings[name] = required(env, `RAPT_OPS_LOCAL_${name}`);
  try {
    return readStorageConfig(settings).checkpoints!;
  } catch (error) {
    throw settingsError(error, (name) => `RAPT_OPS_LOCAL_${name}`);
  }
}

/** A required setting with no space or line break in it, as the runtime requires of its own. */
function unspaced(env: Env, name: string): string {
  const value = required(env, name);
  if (/\s/.test(value)) throw new UsageError(`Invalid ${name}`);
  return value;
}

function localBucket(env: Env, name: string): string {
  const value = unspaced(env, name);
  if (!BUCKET.test(value)) throw new UsageError(`Invalid ${name}`);
  if (value.split(/[.-]/).some((part) => /prod|prd|live|staging|stg/.test(part))) {
    throw new UsageError(`${name} names a live environment`);
  }
  return value;
}

/** The runtime's rule for a store prefix. */
function localPrefix(env: Env): string {
  const prefix = env.RAPT_OPS_LOCAL_PREFIX ?? "";
  try {
    if (/^\/|\/\/|\s/.test(prefix)) throw new Error();
    validatePath(prefix);
  } catch {
    throw new UsageError("Invalid RAPT_OPS_LOCAL_PREFIX");
  }
  return prefix;
}

/** Node's options as Node reads them: it takes quotes out of NODE_OPTIONS, and _ for - in a name. */
function nodeOptions(env: Env): string {
  return [env.NODE_OPTIONS, process.env.NODE_OPTIONS, ...process.execArgv].join(" ")
    .replace(/["\\]/g, "").replaceAll("_", "-");
}

/** Node writes what these ask for past this tool, or takes further options from a file. */
const UNSAFE_OPTION = /--(trace-tls|tls-keylog|inspect|(experimental-)?(default-)?config-file)/;

/**
 * Node writes these to stderr itself, past anything this tool prints: request
 * details with NODE_DEBUG, handshakes with --trace-tls, and unchecked
 * certificates with the TLS setting.
 */
function refuseUnsafeNode(env: Env) {
  for (const name of ["NODE_DEBUG", "NODE_DEBUG_NATIVE"]) {
    if (env[name]?.trim() || process.env[name]?.trim()) {
      throw new UsageError(`Unset ${name}: debug output is not redacted`);
    }
  }
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new UsageError("Unset NODE_TLS_REJECT_UNAUTHORIZED: certificates are checked");
  }
  if (UNSAFE_OPTION.test(nodeOptions(env))) {
    throw new UsageError(
      "Unset --trace-tls, --tls-keylog, --inspect and Node config files: Node would write past this tool");
  }
}

function localTarget(env: Env, runtime: StorageRuntime, limits: Limits): Target {
  for (const name of LIVE_SETTINGS) {
    // Present is enough, empty or not: nothing of a live target belongs here.
    if (env[name] !== undefined) throw new UsageError(`Unset ${name}: local mode takes no live setting`);
  }
  // Node can send fetch through a proxy, which would take loopback requests off this machine.
  if (env.NODE_USE_ENV_PROXY?.trim() || process.env.NODE_USE_ENV_PROXY?.trim() ||
      nodeOptions(env).includes("--use-env-proxy")) {
    throw new UsageError("Unset NODE_USE_ENV_PROXY and --use-env-proxy: local mode sends nothing through a proxy");
  }
  const address = required(env, "RAPT_OPS_LOCAL_ENDPOINT");
  let url: URL | undefined;
  try {
    if (LOOPBACK.test(address)) url = new URL(address);
  } catch {
    // A port past 65535.
  }
  if (!url) throw new UsageError("RAPT_OPS_LOCAL_ENDPOINT must be a literal loopback address");
  // The client signs for https, where 443 is left out of the host, so plain HTTP would reach port 80.
  if (url.protocol === "http:" && url.port === "443") {
    throw new UsageError("RAPT_OPS_LOCAL_ENDPOINT cannot use port 443 over plain HTTP");
  }
  const region = env.RAPT_OPS_LOCAL_REGION || "us-east-1";
  if (/\s/.test(region)) throw new UsageError("Invalid RAPT_OPS_LOCAL_REGION");
  const shared = { endpoint: `https://${url.host}`, region, prefix: localPrefix(env) };
  const log: S3Options = {
    ...shared, bucket: localBucket(env, "RAPT_OPS_LOCAL_LOG_BUCKET"),
    accessKeyId: unspaced(env, "RAPT_OPS_LOCAL_LOG_ACCESS_KEY_ID"),
    secretAccessKey: unspaced(env, "RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY"),
  };
  const witness: S3Options = {
    ...shared, bucket: localBucket(env, "RAPT_OPS_LOCAL_WITNESS_BUCKET"),
    accessKeyId: unspaced(env, "RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID"),
    secretAccessKey: unspaced(env, "RAPT_OPS_LOCAL_WITNESS_SECRET_ACCESS_KEY"),
  };
  const checkpoints = localCheckpoints(env);
  const guard = guardTransport(runtime, url.protocol === "http:");
  const budget = budgeted(guard.runtime, limits);
  try {
    return {
      logA: new R2ObjectStore(log, budget.runtime),
      witnessB: new B2WitnessStore(witness, budget.runtime),
      checkpoints,
      refused: guard.refused,
      exhausted: budget.spent,
      sleep: budget.sleep,
      close: budget.close,
    };
  } catch {
    void budget.close();
    throw new UsageError("Invalid local store settings");
  }
}

function liveTarget(env: Env, environment: "staging" | "production", runtime: StorageRuntime, limits: Limits): Target {
  // Stops a mistake. It shows nothing about where this runs: the keys are the boundary.
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
    throw new UsageError("staging and production run only inside the workflow_dispatch workflow");
  }
  for (const name of PAYLOAD_KEYS) {
    if (env[name]?.trim()) throw new UsageError(`Unset ${name}: the CLI takes no payload key in staging or production`);
  }
  if (env[SIGNING_KEY]?.trim()) throw new UsageError(`Unset ${SIGNING_KEY}: the CLI takes no signing key`);
  // A workflow turns an unset variable into an empty string, so an empty prefix has to be said twice.
  const prefix = env.RAPT_STORE_PREFIX;
  if (prefix === undefined || (prefix === "") !== (env.RAPT_OPS_PREFIX_IS_ROOT === "true")) {
    throw new UsageError(
      "Set RAPT_STORE_PREFIX to the runtime's prefix, or leave it empty and set RAPT_OPS_PREFIX_IS_ROOT to true");
  }
  // Without a recorded head nothing shows which ledger was reached, so a live run takes no other course.
  const anchor = parseAnchor(required(env, "RAPT_OPS_LEDGER_ANCHOR"));
  if (!anchor) throw new UsageError("RAPT_OPS_LEDGER_ANCHOR takes SEQ:HASH");
  // Built from named settings only. Nothing else in the environment reaches the parser.
  const mapped: StorageEnvironment & Record<string, string> = {
    RAPT_ENVIRONMENT: environment, RAPT_STORE_PREFIX: prefix,
  };
  for (const name of TARGETS) mapped[name] = required(env, name);
  for (const name of CHECKPOINT) if (env[name]?.trim()) mapped[name] = env[name];
  for (const name of CREDENTIALS) mapped[name] = required(env, `RAPT_OPS_${name}`);
  // readStorageConfig requires a payload key. A random one can decrypt nothing.
  mapped.WAL_AES_GCM_KEY_HEX = randomBytes(32).toString("hex");
  const guard = guardTransport(runtime);
  const budget = budgeted(guard.runtime, limits);
  try {
    const { logA, witnessB, checkpoints } = createStoresFromEnv(mapped, budget.runtime);
    const { spent: exhausted, sleep, close } = budget;
    // The runtime's parser requires both checkpoint settings, so they are there once it has returned.
    return { logA, witnessB, checkpoints: checkpoints!, refused: guard.refused, exhausted, sleep, close, anchor };
  } catch (error) {
    void budget.close();
    throw settingsError(error, (name) => (CREDENTIALS as readonly string[]).includes(name) ? `RAPT_OPS_${name}` : name);
  }
}

export function readTarget(env: Env, runtime: StorageRuntime = {}, limits: Limits = LIMITS): Target {
  const environment = environmentName(env);
  if (!environment) throw new UsageError("RAPT_ENVIRONMENT must be staging, production or local");
  refuseUnsafeNode(env);
  if (environment === "local") return localTarget(env, runtime, limits);
  return liveTarget(env, environment, runtime, limits);
}
