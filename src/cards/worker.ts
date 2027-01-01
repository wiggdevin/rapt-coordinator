import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStoresFromEnv, type StorageEnvironment } from "../config/index.js";
import { RecoveryFailClosedError, TwoPhaseLedger } from "../ledger/wal.js";
import { CardLedger } from "./ledger.js";

type Environment = StorageEnvironment & { RAPT_PRIVATE_DIR?: string };
type RunWorker = (connections: { ledger: CardLedger }) => Promise<void>;

const logLine = (line: object) => console.log(JSON.stringify({ at: new Date().toISOString(), ...line }));

/** Reads the settings only. The first grant reads the ledger, so an outage of its storage stops cards and nothing else. */
export function cardLedgerFromEnv(env: Environment = process.env): CardLedger {
  const { logA, witnessB, cipher, checkpoints } = createStoresFromEnv(env);
  // Without it no grant could ever be decided.
  if (!checkpoints.privateKey) throw new RecoveryFailClosedError("Missing WAL_CHECKPOINT_PRIVATE_KEY_PEM");
  const ledger = new TwoPhaseLedger(logA, witnessB, {
    cipher, checkpoints, onCacheEvent: ({ kind, sequence }) => logLine({ ledger: kind, sequence }),
  });
  return new CardLedger(ledger, (opId, failure) => logLine({ ledger: "grant_failed", opId, failure }));
}

/** rapt-private's built worker. It is no dependency: the two are deployed side by side, and a setting says where. */
export async function loadWorker(dir = process.env.RAPT_PRIVATE_DIR): Promise<RunWorker> {
  if (!dir || !isAbsolute(dir)) throw new RecoveryFailClosedError("Missing or invalid RAPT_PRIVATE_DIR");
  const worker = await import(pathToFileURL(join(dir, "dist/worker/index.js")).href).catch(() => null) as { runWorker?: unknown } | null;
  if (typeof worker?.runWorker !== "function") throw new RecoveryFailClosedError("RAPT_PRIVATE_DIR has no worker that takes a ledger");
  return worker.runWorker as RunWorker;
}

export async function main(): Promise<void> {
  try {
    const ledger = cardLedgerFromEnv();
    await (await loadWorker())({ ledger });
  } catch (error) {
    console.error(`The worker could not start${error instanceof RecoveryFailClosedError ? `: ${error.message}` : ""}`);
    process.exitCode = 1;
  }
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) void main();
