import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStoresFromEnv, type StorageEnvironment } from "../config/index.js";
import { RecoveryFailClosedError, TwoPhaseLedger } from "../ledger/wal.js";
import { PrintFailure } from "../print/http.js";
import { ProdigiPrinter } from "../print/port.js";
import { CheckpointIssuer } from "./checkpoints.js";
import { CardLedger } from "./ledger.js";
import { deleteOrderIn, withdrawCopyIn, type AppendDeleteOrder, type AppendWithdrawCopy } from "./restrictions.js";

const MAX_PRODUCTS_JSON_BYTES = 64 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);
const OUR_SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const PRODIGI_SKU_RE = /^[A-Za-z0-9-]{1,100}$/;
const PRODIGI_LIVE_URL = "https://api.prodigi.com/v4.0";
const PRODIGI_SANDBOX_URL = "https://api.sandbox.prodigi.com/v4.0";

type Environment = StorageEnvironment & {
  RAPT_PRIVATE_DIR?: string;
  PRODIGI_API_KEY?: string;
  PRODIGI_BASE_URL?: string;
  PRODIGI_PRODUCTS_JSON?: string;
  PRINT_ASSET_ALLOWED_HOSTS?: string;
};

type Connections = {
  ledger: CardLedger;
  deletions: AppendDeleteOrder;
  withdrawals: AppendWithdrawCopy;
  printer?: ProdigiPrinter;
};

type RunWorker = (connections: Connections) => Promise<void>;
type RejectedConstructor = new () => Error;

export interface LoadedPrivateWorker {
  runWorker: RunWorker;
  PrintRejectedError?: RejectedConstructor;
}

const logLine = (line: object) => console.log(JSON.stringify({ at: new Date().toISOString(), ...line }));

function isErrorSubclass(value: unknown): value is RejectedConstructor {
  if (typeof value !== "function") return false;
  if (!(value.prototype instanceof Error)) return false;
  try {
    return new (value as RejectedConstructor)() instanceof Error;
  } catch {
    return false;
  }
}

/** Validates one `host[:port]/path-prefix/` entry matching `permittedAsset()` rules. */
function isValidAssetHostRule(rule: string): boolean {
  if (!rule || /\s|\p{Cc}|[*?#]|^https?:\/\//iu.test(rule)) return false;
  const slash = rule.indexOf("/");
  if (slash <= 0) return false;
  const host = rule.slice(0, slash);
  const pathPart = rule.slice(slash);
  const prefix = pathPart.replace(/\/+$/, "");
  if (!prefix || prefix === "/") return false;
  if (prefix.split("/").some((segment) => segment === "." || segment === "..")) return false;
  const parsed = URL.parse(`https://${rule}`);
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return false;
  }
  return parsed.host.toLowerCase() === host.toLowerCase() && parsed.pathname.replace(/\/+$/, "") === prefix;
}

/** Reads the settings only. The first use reads the ledger, so an outage of its storage stops only what needs the ledger. */
export function cardLedgerFromEnv(env: Environment = process.env): Omit<Connections, "printer"> & { checkpoints: CheckpointIssuer } {
  const { logA, witnessB, cipher, checkpoints } = createStoresFromEnv(env);
  // Without it no grant could ever be decided.
  if (!checkpoints.privateKey) throw new RecoveryFailClosedError("Missing WAL_CHECKPOINT_PRIVATE_KEY_PEM");
  const ledger = new TwoPhaseLedger(logA, witnessB, {
    cipher, checkpoints, onCacheEvent: ({ kind, sequence, size }) => logLine({ ledger: kind, sequence, size }),
  });
  const cards = new CardLedger(ledger, (opId, failure) => logLine({ ledger: "grant_failed", opId, failure }));
  const deletions = deleteOrderIn(ledger, (opId, failure) => logLine({ ledger: "deletion_failed", opId, failure }));
  const withdrawals = withdrawCopyIn(ledger, (opId, failure) => logLine({ ledger: "withdrawal_failed", opId, failure }));
  return { ledger: cards, deletions, withdrawals, checkpoints: new CheckpointIssuer(ledger, logA, cards, logLine) };
}

function parseProductsMap(raw: string): Record<string, string> {
  if (Buffer.byteLength(raw, "utf8") > MAX_PRODUCTS_JSON_BYTES) {
    throw new RecoveryFailClosedError("Invalid PRODIGI_PRODUCTS_JSON");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RecoveryFailClosedError("Invalid PRODIGI_PRODUCTS_JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RecoveryFailClosedError("Invalid PRODIGI_PRODUCTS_JSON");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) {
    throw new RecoveryFailClosedError("Invalid PRODIGI_PRODUCTS_JSON");
  }
  const out: Record<string, string> = Object.create(null);
  for (const [ours, theirs] of entries) {
    if (
      !OUR_SKU_RE.test(ours) ||
      FORBIDDEN_KEYS.has(ours) ||
      typeof theirs !== "string" ||
      !PRODIGI_SKU_RE.test(theirs)
    ) {
      throw new RecoveryFailClosedError("Invalid PRODIGI_PRODUCTS_JSON");
    }
    out[ours] = theirs;
  }
  // Reject duplicate keys collapsed by JSON.parse (flat string-to-string object with validated colon-free keys/values).
  if (raw.split(":").length - 1 !== entries.length) {
    throw new RecoveryFailClosedError("Invalid PRODIGI_PRODUCTS_JSON");
  }
  return out;
}

/**
 * Wires `ProdigiPrinter` when any Prodigi print setting is present. Fails closed on partial, malformed,
 * or environment-mismatched configuration so a worker never silently drops vendor printing or hits live from staging.
 */
export function prodigiPrinterFromEnv(
  Rejected: RejectedConstructor | undefined,
  env: Environment = process.env,
): ProdigiPrinter | undefined {
  const hasAny =
    env.PRODIGI_API_KEY !== undefined ||
    env.PRODIGI_PRODUCTS_JSON !== undefined ||
    env.PRODIGI_BASE_URL !== undefined ||
    env.PRINT_ASSET_ALLOWED_HOSTS !== undefined;
  if (!hasAny) return undefined;

  const environment = env.RAPT_ENVIRONMENT?.trim();
  if (environment !== "local" && environment !== "staging" && environment !== "production") {
    throw new RecoveryFailClosedError("Missing or invalid RAPT_ENVIRONMENT");
  }
  const apiKey = env.PRODIGI_API_KEY?.trim();
  if (!apiKey || apiKey !== env.PRODIGI_API_KEY) {
    throw new RecoveryFailClosedError("Missing or invalid PRODIGI_API_KEY");
  }
  const productsRaw = env.PRODIGI_PRODUCTS_JSON?.trim();
  if (!productsRaw) {
    throw new RecoveryFailClosedError("Missing or invalid PRODIGI_PRODUCTS_JSON");
  }
  const baseUrl = env.PRODIGI_BASE_URL?.trim();
  if (!baseUrl || baseUrl !== env.PRODIGI_BASE_URL) {
    throw new RecoveryFailClosedError("Missing or invalid PRODIGI_BASE_URL");
  }
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
  const isProd = environment === "production";
  const expectedBaseUrl = isProd ? PRODIGI_LIVE_URL : PRODIGI_SANDBOX_URL;
  if (normalizedBaseUrl !== expectedBaseUrl) {
    throw new RecoveryFailClosedError(`Invalid PRODIGI_BASE_URL for ${environment}`);
  }
  const rawAllowedHosts = env.PRINT_ASSET_ALLOWED_HOSTS?.trim();
  const allowedHosts = rawAllowedHosts ? rawAllowedHosts.split(",").map((s) => s.trim()) : [];
  if (allowedHosts.length === 0 || allowedHosts.some((entry) => !isValidAssetHostRule(entry))) {
    throw new RecoveryFailClosedError("Missing or invalid PRINT_ASSET_ALLOWED_HOSTS");
  }
  if (!isErrorSubclass(Rejected)) {
    throw new RecoveryFailClosedError("RAPT_PRIVATE_DIR worker must export PrintRejectedError when printing is configured");
  }

  const products = parseProductsMap(productsRaw);
  try {
    return new ProdigiPrinter({
      products,
      Rejected,
      apiKey,
      sandbox: !isProd,
      baseUrl: normalizedBaseUrl,
      onFailure: ({ call, code }) => logLine({ printer: "prodigi_failed", call, code }),
    });
  } catch (error) {
    if (error instanceof PrintFailure) {
      throw new RecoveryFailClosedError("Invalid Prodigi printer configuration");
    }
    throw error;
  }
}

/** rapt-private's built worker module. It is no dependency: the two are deployed side by side, and a setting says where. */
export async function loadWorkerModule(dir = process.env.RAPT_PRIVATE_DIR): Promise<LoadedPrivateWorker> {
  if (!dir || !isAbsolute(dir) || /\p{Cc}/u.test(dir)) throw new RecoveryFailClosedError("Missing or invalid RAPT_PRIVATE_DIR");
  const worker = await import(pathToFileURL(join(dir, "dist/worker/index.js")).href).catch(() => null) as {
    runWorker?: unknown;
    PrintRejectedError?: unknown;
  } | null;
  if (typeof worker?.runWorker !== "function") throw new RecoveryFailClosedError("RAPT_PRIVATE_DIR has no worker that takes a ledger");
  return {
    runWorker: worker.runWorker as RunWorker,
    ...(isErrorSubclass(worker.PrintRejectedError) && {
      PrintRejectedError: worker.PrintRejectedError,
    }),
  };
}

/** Backward-compatible loader returning `runWorker`. */
export async function loadWorker(dir = process.env.RAPT_PRIVATE_DIR): Promise<RunWorker> {
  return (await loadWorkerModule(dir)).runWorker;
}

export async function main(): Promise<void> {
  try {
    const { checkpoints, ...ledgerConnections } = cardLedgerFromEnv();
    const { runWorker, PrintRejectedError } = await loadWorkerModule();
    const printer = prodigiPrinterFromEnv(PrintRejectedError);
    await runWorker({ ...ledgerConnections, ...(printer && { printer }) });
    // The private worker reports its own failure to start, and sets this.
    if (!process.exitCode) checkpoints.start();
  } catch (error) {
    console.error(`The worker could not start${error instanceof RecoveryFailClosedError ? `: ${error.message}` : ""}`);
    process.exitCode = 1;
  }
}

/** Whether Node was started with this file, so that importing it starts nothing. */
function isEntry(): boolean {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) void main();
