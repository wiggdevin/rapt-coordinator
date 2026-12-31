import { createPrivateKey, createPublicKey } from "node:crypto";
import type { CheckpointKeys } from "../ledger/checkpoint.js";
import { inspect } from "node:util";
import { AesGcmPayloadCipher, RecoveryFailClosedError } from "../ledger/wal.js";
import { B2WitnessStore, R2ObjectStore, type S3Options, type StorageRuntime } from "../storage/index.js";
import { validatePath } from "../storage/s3.js";

export const requiredStorageVariables = [
  "RAPT_ENVIRONMENT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY",
  "WAL_AES_GCM_KEY_HEX", "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL", "WITNESS_B_ENDPOINT",
  "WITNESS_B_BUCKET", "WITNESS_B_REGION",
] as const;

type RequiredVariable = typeof requiredStorageVariables[number];
export type StorageEnvironment = Partial<Record<RequiredVariable | "RAPT_STORE_PREFIX" | "WAL_AES_GCM_KEY_ID" | "WAL_AES_GCM_HISTORICAL_KEYS_JSON" |
  "WAL_CHECKPOINT_LEDGER_ID" | "WAL_CHECKPOINT_PUBLIC_KEY_PEM" | "WAL_CHECKPOINT_PRIVATE_KEY_PEM", string>>;

function checkpointKeys(env: StorageEnvironment): CheckpointKeys | undefined {
  const { WAL_CHECKPOINT_LEDGER_ID: ledgerId, WAL_CHECKPOINT_PUBLIC_KEY_PEM: pub, WAL_CHECKPOINT_PRIVATE_KEY_PEM: priv } = env;
  if (ledgerId === undefined && pub === undefined && priv === undefined && env.RAPT_ENVIRONMENT === "local") return;
  if (!ledgerId?.trim() && !pub?.trim()) {
    throw new RecoveryFailClosedError("Missing WAL_CHECKPOINT_LEDGER_ID and WAL_CHECKPOINT_PUBLIC_KEY_PEM");
  }
  if (!ledgerId?.trim()) throw new RecoveryFailClosedError("Missing WAL_CHECKPOINT_LEDGER_ID");
  if (!pub?.trim()) throw new RecoveryFailClosedError("Missing WAL_CHECKPOINT_PUBLIC_KEY_PEM");
  let publicKey;
  try {
    if (!pub.trim().startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error();
    publicKey = createPublicKey(pub);
    if (publicKey.asymmetricKeyType !== "ed25519") throw new Error();
  } catch { throw new RecoveryFailClosedError("Invalid WAL_CHECKPOINT_PUBLIC_KEY_PEM"); }
  if (priv === undefined) return { ledgerId, publicKey };
  try {
    const privateKey = createPrivateKey(priv);
    if (!publicKey.equals(createPublicKey(privateKey))) throw new Error();
    return { ledgerId, publicKey, privateKey };
  } catch { throw new RecoveryFailClosedError("Invalid WAL_CHECKPOINT_PRIVATE_KEY_PEM"); }
}

// Neither console inspection nor object/structured copies enumerate the
// configuration. Access only the properties required by the S3 client.
class StorageTarget implements S3Options {
  readonly #options: S3Options;
  constructor(options: S3Options) { this.#options = options; }
  get endpoint() { return this.#options.endpoint; }
  get bucket() { return this.#options.bucket; }
  get region() { return this.#options.region; }
  get prefix() { return this.#options.prefix; }
  get accessKeyId() { return this.#options.accessKeyId; }
  get secretAccessKey() { return this.#options.secretAccessKey; }
  get maxKeys() { return this.#options.maxKeys; }
  get maxPages() { return this.#options.maxPages; }
  withLimits(maxKeys: number, maxPages?: number) {
    return new StorageTarget({ ...this.#options, maxKeys, maxPages });
  }
  toJSON() { return "[redacted]"; }
  [inspect.custom]() { return "[redacted]"; }
}

export function readStorageConfig(env: StorageEnvironment = process.env) {
  function required(name: RequiredVariable): string {
    const value = env[name];
    if (!value?.trim()) throw new RecoveryFailClosedError(`Missing ${name}`);
    if (/\s/.test(value)) throw new RecoveryFailClosedError(`Invalid ${name}`);
    return value;
  }
  for (const name of requiredStorageVariables) required(name);
  const environment = required("RAPT_ENVIRONMENT");
  if (environment !== "local" && environment !== "staging" && environment !== "production") throw new RecoveryFailClosedError("Invalid RAPT_ENVIRONMENT");
  for (const name of ["R2_BUCKET_WAL", "WITNESS_B_BUCKET"] as const) {
    const parts = required(name).toLowerCase().split(/[._-]/);
    const mixed = (environment !== "production" && /prod|prd|live/.exec(parts.join("."))?.[0]) ||
      (environment !== "staging" && parts.includes("staging") && "staging") ||
      (environment !== "local" && parts.includes("local") && "local");
    if (!parts.includes(environment) || mixed) {
      throw new RecoveryFailClosedError(`Environment mismatch for ${name}${mixed ? " contains " + mixed : ""}`);
    }
  }
  const key = required("WAL_AES_GCM_KEY_HEX");
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new RecoveryFailClosedError("Invalid WAL_AES_GCM_KEY_HEX");
  const account = required("CLOUDFLARE_ACCOUNT_ID");
  if (!/^[a-z0-9-]+$/i.test(account)) throw new RecoveryFailClosedError("Invalid CLOUDFLARE_ACCOUNT_ID");
  const prefix = env.RAPT_STORE_PREFIX ?? "";
  try {
    if (/^\/|\/\/|\s/.test(prefix)) throw new Error();
    validatePath(prefix);
  } catch {
    throw new RecoveryFailClosedError("Invalid RAPT_STORE_PREFIX");
  }
  const endpoint = required("WITNESS_B_ENDPOINT");
  if (!/^https:\/\/[a-z0-9.-]+\/?$/i.test(endpoint) || /(?:^|[./])cloudflarestorage\.com\.*\/?$/i.test(endpoint)) {
    throw new RecoveryFailClosedError("Invalid WITNESS_B_ENDPOINT");
  }
  const r2: S3Options = {
    endpoint: `https://${account}.r2.cloudflarestorage.com`, region: "auto",
    bucket: required("R2_BUCKET_WAL"), prefix,
    accessKeyId: required("R2_ACCESS_KEY_ID"), secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
  };
  const b2: S3Options = {
    endpoint, region: required("WITNESS_B_REGION"), bucket: required("WITNESS_B_BUCKET"), prefix,
    accessKeyId: required("WITNESS_B_ACCESS_KEY_ID"), secretAccessKey: required("WITNESS_B_SECRET_ACCESS_KEY"),
  };
  const active = env.WAL_AES_GCM_KEY_ID || "default";
  if (!/^[a-z0-9_.-]+$/i.test(active)) throw new RecoveryFailClosedError("Invalid WAL_AES_GCM_KEY_ID");
  const keys = new Map([[active, Buffer.from(key, "hex")]]);
  if (env.WAL_AES_GCM_HISTORICAL_KEYS_JSON) {
    try {
      const historical = JSON.parse(env.WAL_AES_GCM_HISTORICAL_KEYS_JSON);
      if (!historical || typeof historical !== "object" || Array.isArray(historical)) throw new Error();
      // This flat schema only permits labels and hexadecimal strings, so
      // every colon separates a member. JSON.parse collapses duplicate keys.
      if (env.WAL_AES_GCM_HISTORICAL_KEYS_JSON.split(":").length - 1 !== Object.keys(historical).length) throw new Error();
      for (const [kid, value] of Object.entries(historical)) {
        if (kid === active || !/^[a-z0-9_.-]+$/i.test(kid) ||
            typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value)) throw new Error();
        keys.set(kid, Buffer.from(value, "hex"));
      }
    } catch {
      throw new RecoveryFailClosedError("Invalid WAL_AES_GCM_HISTORICAL_KEYS_JSON");
    }
  }
  return { checkpoints: checkpointKeys(env), r2: new StorageTarget(r2), b2: new StorageTarget(b2), cipher: new AesGcmPayloadCipher(keys, environment, active) };
}

export function createStoresFromEnv(env: StorageEnvironment = process.env, runtime?: StorageRuntime) {
  const { r2, b2, cipher, checkpoints } = readStorageConfig(env);
  return { logA: new R2ObjectStore(r2, runtime), witnessB: new B2WitnessStore(b2, runtime), cipher, checkpoints };
}
