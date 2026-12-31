/**
 * The target comes from the environment. Every message here is built from fixed
 * words and setting names, never from a value or from an exception's own text.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  createStoresFromEnv, readStorageConfig, requiredStorageVariables, type StorageEnvironment,
} from "../config/index.js";
import { R2ObjectStore, B2WitnessStore, type S3Options, type StorageRuntime } from "../storage/index.js";
import { AesGcmPayloadCipher, type PayloadCipher } from "../ledger/cipher.js";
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
  cipher: PayloadCipher;
  refused: () => number;
  exhausted: () => Spent | null;
  /** Null: a live target with no anchor, so nothing shows it is the intended ledger. Absent: a local one. */
  anchor?: Anchor | null;
}

const TARGETS = [
  "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL", "WITNESS_B_ENDPOINT", "WITNESS_B_BUCKET", "WITNESS_B_REGION",
] as const;
// The CLI's own names, so it never picks up the runtime's read-write keys.
const CREDENTIALS = [
  "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY",
] as const;
const PAYLOAD_KEYS = ["WAL_AES_GCM_KEY_HEX", "WAL_AES_GCM_KEY_ID", "WAL_AES_GCM_HISTORICAL_KEYS_JSON"] as const;
// Public values that the runtime requires outside local once PR 9 is merged. Before that they are ignored.
const CHECKPOINT = ["WAL_CHECKPOINT_LEDGER_ID", "WAL_CHECKPOINT_PUBLIC_KEY_PEM"] as const;
const SIGNING_KEY = "WAL_CHECKPOINT_PRIVATE_KEY_PEM";
/** Local mode refuses all of these, so a live setting is never half used. */
const LIVE_SETTINGS = [
  ...TARGETS, ...CREDENTIALS, ...CREDENTIALS.map((name) => `RAPT_OPS_${name}`), ...PAYLOAD_KEYS,
  "RAPT_STORE_PREFIX", "RAPT_OPS_PREFIX_IS_ROOT", "RAPT_OPS_LEDGER_ANCHOR", ...CHECKPOINT, SIGNING_KEY,
];
// Literal addresses only: a host name can be pointed anywhere.
const LOOPBACK = new Set(["127.0.0.1", "[::1]"]);
const KNOWN = new Set<string>([...requiredStorageVariables, "RAPT_STORE_PREFIX", ...PAYLOAD_KEYS, ...CHECKPOINT]);

export function environmentName(env: Env): EnvironmentName | null {
  const name = env.RAPT_ENVIRONMENT;
  return name === "staging" || name === "production" || name === "local" ? name : null;
}

export function parseAnchor(value: string): Anchor | null {
  const match = /^([1-9]\d{0,14}):([a-f0-9]{64})$/.exec(value);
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
    // PR 9 ends a bucket mismatch with the word it found in the name. That part is not repeated.
    ? /^(Missing|Invalid|Environment mismatch for) ([A-Z0-9_]+(?: and [A-Z0-9_]+)?)(?: contains [a-z]+)?$/
      .exec(error.message) : null;
  const names = match?.[2]!.split(" and ") ?? [];
  return new UsageError(match && names.every((name) => KNOWN.has(name))
    ? `${match[1]} ${names.map(rename).join(" and ")}` : "Invalid storage settings");
}

/**
 * A local store is written with the staging cipher context. The keys are read as
 * the runtime reads them; the other values only satisfy its parser.
 */
function localCipher(env: Env): PayloadCipher {
  const unused = "unused-staging";
  const settings: StorageEnvironment & Record<string, string> = {
    RAPT_ENVIRONMENT: "staging", CLOUDFLARE_ACCOUNT_ID: unused, R2_BUCKET_WAL: unused, WITNESS_B_BUCKET: unused,
    WITNESS_B_ENDPOINT: "https://unused.invalid", WITNESS_B_REGION: unused,
    R2_ACCESS_KEY_ID: unused, R2_SECRET_ACCESS_KEY: unused,
    WITNESS_B_ACCESS_KEY_ID: unused, WITNESS_B_SECRET_ACCESS_KEY: unused,
    WAL_CHECKPOINT_LEDGER_ID: unused,
    WAL_CHECKPOINT_PUBLIC_KEY_PEM: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" })
      .toString(),
    WAL_AES_GCM_KEY_HEX: required(env, "RAPT_OPS_LOCAL_WAL_KEY_HEX"),
    WAL_AES_GCM_KEY_ID: env.RAPT_OPS_LOCAL_WAL_KEY_ID ?? "",
    WAL_AES_GCM_HISTORICAL_KEYS_JSON: env.RAPT_OPS_LOCAL_WAL_HISTORICAL_KEYS_JSON ?? "",
  };
  try {
    return readStorageConfig(settings).cipher;
  } catch (error) {
    throw settingsError(error, (name) => `RAPT_OPS_LOCAL_${name.replace("WAL_AES_GCM_", "WAL_")}`);
  }
}

function localTarget(env: Env, replay: boolean, runtime: StorageRuntime, limits: Limits): Target {
  for (const name of LIVE_SETTINGS) {
    if (env[name]?.trim()) throw new UsageError(`Unset ${name}: local mode takes no live setting`);
  }
  // Node can send fetch through a proxy, which would take loopback requests off this machine.
  // Node takes _ for - in an option name.
  const nodeOptions = [env.NODE_OPTIONS, process.env.NODE_OPTIONS, ...process.execArgv].join(" ").replaceAll("_", "-");
  if (env.NODE_USE_ENV_PROXY?.trim() || process.env.NODE_USE_ENV_PROXY?.trim() ||
      nodeOptions.includes("--use-env-proxy")) {
    throw new UsageError("Unset NODE_USE_ENV_PROXY and --use-env-proxy: local mode sends nothing through a proxy");
  }
  let url: URL;
  try {
    url = new URL(required(env, "RAPT_OPS_LOCAL_ENDPOINT"));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError("Invalid RAPT_OPS_LOCAL_ENDPOINT");
  }
  if (!["http:", "https:"].includes(url.protocol) || !LOOPBACK.has(url.hostname) || url.pathname !== "/" ||
      url.username || url.password || url.search || url.hash) {
    throw new UsageError("RAPT_OPS_LOCAL_ENDPOINT must be a literal loopback address");
  }
  const shared = {
    endpoint: `https://${url.host}`,
    region: env.RAPT_OPS_LOCAL_REGION || "us-east-1",
    prefix: env.RAPT_OPS_LOCAL_PREFIX ?? "",
  };
  const log: S3Options = {
    ...shared, bucket: required(env, "RAPT_OPS_LOCAL_LOG_BUCKET"),
    accessKeyId: required(env, "RAPT_OPS_LOCAL_LOG_ACCESS_KEY_ID"),
    secretAccessKey: required(env, "RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY"),
  };
  const witness: S3Options = {
    ...shared, bucket: required(env, "RAPT_OPS_LOCAL_WITNESS_BUCKET"),
    accessKeyId: required(env, "RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID"),
    secretAccessKey: required(env, "RAPT_OPS_LOCAL_WITNESS_SECRET_ACCESS_KEY"),
  };
  const cipher = replay ? localCipher(env) : new AesGcmPayloadCipher(randomBytes(32), "staging");
  const guard = guardTransport(runtime, url.protocol === "http:");
  const budget = budgeted(guard.runtime, limits);
  try {
    return {
      logA: new R2ObjectStore(log, budget.runtime),
      witnessB: new B2WitnessStore(witness, budget.runtime),
      cipher,
      refused: guard.refused,
      exhausted: budget.spent,
    };
  } catch {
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
  let anchor: Anchor | null = null;
  if (env.RAPT_OPS_LEDGER_ANCHOR) {
    anchor = parseAnchor(env.RAPT_OPS_LEDGER_ANCHOR);
    if (!anchor) throw new UsageError("RAPT_OPS_LEDGER_ANCHOR takes SEQ:HASH, as `ledger head` prints it");
  }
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
    const { logA, witnessB, cipher } = createStoresFromEnv(mapped, budget.runtime);
    return { logA, witnessB, cipher, refused: guard.refused, exhausted: budget.spent, anchor };
  } catch (error) {
    throw settingsError(error, (name) => (CREDENTIALS as readonly string[]).includes(name) ? `RAPT_OPS_${name}` : name);
  }
}

export function readTarget(
  env: Env, options: { replay: boolean }, runtime: StorageRuntime = {}, limits: Limits = LIMITS,
): Target {
  const environment = environmentName(env);
  if (!environment) throw new UsageError("RAPT_ENVIRONMENT must be staging, production or local");
  if (environment === "local") return localTarget(env, options.replay, runtime, limits);
  if (options.replay) throw new UsageError("--replay runs only against a local store: live replay is off");
  return liveTarget(env, environment, runtime, limits);
}
