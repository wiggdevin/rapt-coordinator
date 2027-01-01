import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStoresFromEnv, type StorageEnvironment } from "../config/index.js";
import { RecoveryFailClosedError, TwoPhaseLedger } from "../ledger/wal.js";
import { CheckpointIssuer } from "./checkpoints.js";
import { CardLedger } from "./ledger.js";
import { deleteOrderIn, withdrawCopyIn, type AppendDeleteOrder, type AppendWithdrawCopy } from "./restrictions.js";

type Environment = StorageEnvironment & { RAPT_PRIVATE_DIR?: string };
type Connections = { ledger: CardLedger; deletions: AppendDeleteOrder; withdrawals: AppendWithdrawCopy };
type RunWorker = (connections: Connections) => Promise<void>;

const logLine = (line: object) => console.log(JSON.stringify({ at: new Date().toISOString(), ...line }));

/** Reads the settings only. The first use reads the ledger, so an outage of its storage stops only what needs the ledger. */
export function cardLedgerFromEnv(env: Environment = process.env): Connections & { checkpoints: CheckpointIssuer } {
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

/** rapt-private's built worker. It is no dependency: the two are deployed side by side, and a setting says where. */
export async function loadWorker(dir = process.env.RAPT_PRIVATE_DIR): Promise<RunWorker> {
  if (!dir || !isAbsolute(dir) || /\p{Cc}/u.test(dir)) throw new RecoveryFailClosedError("Missing or invalid RAPT_PRIVATE_DIR");
  const worker = await import(pathToFileURL(join(dir, "dist/worker/index.js")).href).catch(() => null) as { runWorker?: unknown } | null;
  if (typeof worker?.runWorker !== "function") throw new RecoveryFailClosedError("RAPT_PRIVATE_DIR has no worker that takes a ledger");
  return worker.runWorker as RunWorker;
}

export async function main(): Promise<void> {
  try {
    const { checkpoints, ...connections } = cardLedgerFromEnv();
    await (await loadWorker())(connections);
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
