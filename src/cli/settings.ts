/**
 * The target comes from the environment. Error messages here name settings and
 * never their values.
 */
import { randomBytes } from "node:crypto";
import { createStoresFromEnv, readStorageConfig, type StorageEnvironment } from "../config/index.js";
import { R2ObjectStore, B2WitnessStore, type S3Options, type StorageRuntime } from "../storage/index.js";
import { AesGcmPayloadCipher, type PayloadCipher } from "../ledger/cipher.js";
import type { ConditionalObjectStore, WitnessStore } from "../ledger/wal.js";
import { guardTransport } from "./readonly.js";

export type Env = Record<string, string | undefined>;
export type EnvironmentName = "staging" | "production" | "local";

export class UsageError extends Error {
  override name = "UsageError";
}

export interface Target {
  logA: ConditionalObjectStore;
  witnessB: WitnessStore;
  cipher: PayloadCipher;
  refused: () => number;
}

const TARGETS = [
  "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL", "WITNESS_B_ENDPOINT", "WITNESS_B_BUCKET", "WITNESS_B_REGION",
] as const;
// The CLI's own names, so it never picks up the runtime's read-write keys.
const CREDENTIALS = [
  "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY",
] as const;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function environmentName(env: Env): EnvironmentName | null {
  const name = env.RAPT_ENVIRONMENT;
  return name === "staging" || name === "production" || name === "local" ? name : null;
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value?.trim()) throw new UsageError(`Missing ${name}`);
  return value;
}

/**
 * A local store is written with the staging cipher context. The keys are read as
 * the runtime reads them; the other values only satisfy its parser.
 */
function localCipher(env: Env): PayloadCipher {
  const unused = "local-staging";
  const settings: StorageEnvironment = {
    RAPT_ENVIRONMENT: "staging", CLOUDFLARE_ACCOUNT_ID: unused, R2_BUCKET_WAL: unused, WITNESS_B_BUCKET: unused,
    WITNESS_B_ENDPOINT: "https://unused.invalid", WITNESS_B_REGION: unused,
    R2_ACCESS_KEY_ID: unused, R2_SECRET_ACCESS_KEY: unused,
    WITNESS_B_ACCESS_KEY_ID: unused, WITNESS_B_SECRET_ACCESS_KEY: unused,
    WAL_AES_GCM_KEY_HEX: required(env, "WAL_AES_GCM_KEY_HEX"),
    WAL_AES_GCM_KEY_ID: env.WAL_AES_GCM_KEY_ID ?? "",
    WAL_AES_GCM_HISTORICAL_KEYS_JSON: env.WAL_AES_GCM_HISTORICAL_KEYS_JSON ?? "",
  };
  try {
    return readStorageConfig(settings).cipher;
  } catch (error) {
    // These messages name a setting, never a value.
    throw new UsageError(error instanceof Error ? error.message : "Invalid payload key settings");
  }
}

function localTarget(env: Env, replay: boolean, runtime: StorageRuntime): Target {
  let url: URL;
  try {
    url = new URL(required(env, "RAPT_OPS_LOCAL_ENDPOINT"));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError("Invalid RAPT_OPS_LOCAL_ENDPOINT");
  }
  if (!["http:", "https:"].includes(url.protocol) || !LOOPBACK.has(url.hostname) || url.pathname !== "/" ||
      url.username || url.password || url.search || url.hash) {
    throw new UsageError("RAPT_OPS_LOCAL_ENDPOINT must be a loopback address");
  }
  const shared = {
    endpoint: `https://${url.host}`,
    region: env.RAPT_OPS_LOCAL_REGION || "us-east-1",
    prefix: env.RAPT_STORE_PREFIX ?? "",
  };
  const log: S3Options = {
    ...shared, bucket: required(env, "R2_BUCKET_WAL"),
    accessKeyId: required(env, "RAPT_OPS_R2_ACCESS_KEY_ID"),
    secretAccessKey: required(env, "RAPT_OPS_R2_SECRET_ACCESS_KEY"),
  };
  const witness: S3Options = {
    ...shared, bucket: required(env, "WITNESS_B_BUCKET"),
    accessKeyId: required(env, "RAPT_OPS_WITNESS_B_ACCESS_KEY_ID"),
    secretAccessKey: required(env, "RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY"),
  };
  const cipher = replay ? localCipher(env) : new AesGcmPayloadCipher(randomBytes(32), "staging");
  const guard = guardTransport(runtime, url.protocol === "http:");
  try {
    return {
      logA: new R2ObjectStore(log, guard.runtime),
      witnessB: new B2WitnessStore(witness, guard.runtime),
      cipher,
      refused: guard.refused,
    };
  } catch {
    throw new UsageError("Invalid local store settings");
  }
}

export function readTarget(env: Env, options: { replay: boolean }, runtime: StorageRuntime = {}): Target {
  const environment = environmentName(env);
  if (!environment) throw new UsageError("RAPT_ENVIRONMENT must be staging, production or local");
  if (environment === "local") return localTarget(env, options.replay, runtime);
  // Stops a mistake. It is not a security boundary: the keys are.
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
    throw new UsageError("staging and production run only inside the workflow_dispatch workflow");
  }
  const mapped: StorageEnvironment = { RAPT_ENVIRONMENT: environment, RAPT_STORE_PREFIX: env.RAPT_STORE_PREFIX ?? "" };
  for (const name of TARGETS) mapped[name] = required(env, name);
  for (const name of CREDENTIALS) mapped[name] = required(env, `RAPT_OPS_${name}`);
  if (options.replay) {
    mapped.WAL_AES_GCM_KEY_HEX = required(env, "WAL_AES_GCM_KEY_HEX");
    mapped.WAL_AES_GCM_KEY_ID = env.WAL_AES_GCM_KEY_ID ?? "";
    mapped.WAL_AES_GCM_HISTORICAL_KEYS_JSON = env.WAL_AES_GCM_HISTORICAL_KEYS_JSON ?? "";
  } else {
    // readStorageConfig requires a payload key. A random one can decrypt nothing.
    mapped.WAL_AES_GCM_KEY_HEX = randomBytes(32).toString("hex");
  }
  const guard = guardTransport(runtime);
  try {
    const { logA, witnessB, cipher } = createStoresFromEnv(mapped, guard.runtime);
    return { logA, witnessB, cipher, refused: guard.refused };
  } catch (error) {
    // These messages name a setting, never a value.
    const message = error instanceof Error ? error.message : "Invalid storage settings";
    throw new UsageError(message.replace(new RegExp(`\\b(${CREDENTIALS.join("|")})\\b`), "RAPT_OPS_$1"));
  }
}
