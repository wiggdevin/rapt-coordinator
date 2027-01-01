import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CheckpointIssuer } from "../../src/cards/checkpoints.js";
import { CardLedger } from "../../src/cards/ledger.js";
import { cardLedgerFromEnv, loadWorker, main } from "../../src/cards/worker.js";
import { testEnv } from "../storage/fakes.js";

const pair = generateKeyPairSync("ed25519");
const env = {
  ...testEnv(), WAL_CHECKPOINT_PUBLIC_KEY_PEM: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  WAL_CHECKPOINT_PRIVATE_KEY_PEM: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
let dir: string;
let printed: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "private-"));
  mkdirSync(join(dir, "dist/worker"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  printed = [];
  for (const way of ["log", "error"] as const) vi.spyOn(console, way).mockImplementation((line) => void printed.push(line));
});
afterEach(() => {
  rmSync(dir, { recursive: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});
/** A second private service, because Node loads a module only once. */
function failing(): string {
  const other = join(dir, "other");
  mkdirSync(join(other, "dist/worker"), { recursive: true });
  writeFileSync(join(other, "dist/worker/index.js"), "export async function runWorker() { process.exitCode = 1; }");
  return other;
}
const deploy = (code: string) => writeFileSync(join(dir, "dist/worker/index.js"), code);

it("starts the private service's worker with the ledger", async () => {
  for (const [name, value] of Object.entries({ ...env, RAPT_PRIVATE_DIR: dir })) vi.stubEnv(name, value);
  const issuer = vi.spyOn(CheckpointIssuer.prototype, "start").mockImplementation(() => {});
  deploy("export async function runWorker(connections) { globalThis.connections = connections; }");
  vi.stubGlobal("connections", undefined);
  await main();
  expect(printed).toEqual([]);
  expect((globalThis as { connections?: unknown }).connections).toEqual({ ledger: expect.any(CardLedger), deletions: expect.any(Function), withdrawals: expect.any(Function) });
  expect(process.exitCode).toBeUndefined();
  expect(issuer).toHaveBeenCalledTimes(1);

  vi.stubEnv("RAPT_PRIVATE_DIR", failing());
  await main();
  expect(issuer).toHaveBeenCalledTimes(1); // the private worker did not start, and said so by the exit code
});

it("says what is missing and quotes nothing", async () => {
  for (const [name, value] of Object.entries({ ...env, RAPT_PRIVATE_DIR: dir })) vi.stubEnv(name, value);
  deploy("throw new Error('secret')");
  await main();
  vi.stubEnv("RAPT_PRIVATE_DIR", "private");
  await main();
  await expect(loadWorker(`${dir}\0`)).rejects.toThrow("Missing or invalid RAPT_PRIVATE_DIR");
  vi.stubEnv("WAL_CHECKPOINT_PRIVATE_KEY_PEM", undefined);
  await main();
  vi.stubEnv("R2_ACCESS_KEY_ID", "");
  await main();
  expect(printed).toEqual([
    "The worker could not start: RAPT_PRIVATE_DIR has no worker that takes a ledger",
    "The worker could not start: Missing or invalid RAPT_PRIVATE_DIR",
    "The worker could not start: Missing WAL_CHECKPOINT_PRIVATE_KEY_PEM",
    "The worker could not start: Missing R2_ACCESS_KEY_ID",
  ]);
  expect(process.exitCode).toBe(1);
});

it("does not take a worker from before the ledger", async () => {
  deploy("export const createHealthServer = 1;");
  await expect(loadWorker(dir)).rejects.toThrow("no worker that takes a ledger");
});

it("starts nothing when it is imported, even if the script that Node was given is gone", async () => {
  const argv = process.argv;
  for (const script of [undefined, join(dir, "gone.js")]) {
    vi.resetModules();
    process.argv = [argv[0]!, ...(script ? [script] : [])];
    try {
      await expect(import("../../src/cards/worker.js")).resolves.toHaveProperty("main");
    } finally {
      process.argv = argv;
    }
  }
  expect(printed).toEqual([]);
});

it("logs the ledger's events with their size", () => {
  const ledger = cardLedgerFromEnv(env).ledger as unknown as { ledger: { options: { onCacheEvent(event: object): void } } };
  ledger.ledger.options.onCacheEvent({ kind: "checkpoint-segments", sequence: 7, size: 32 });
  expect(printed.map((line) => JSON.parse(line))).toEqual([{ at: expect.any(String), ledger: "checkpoint-segments", sequence: 7, size: 32 }]);
});

it("logs a failed grant, deletion and withdrawal by id and the kind of error", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })));
  const { ledger, deletions, withdrawals } = cardLedgerFromEnv(env);
  const grant = {
    opId: "card-batch-b", opType: "BATCH_MINTED" as const, payload: { batch_id: "b", edition_id: "e", key_id: "0a1b2c3d", size: 1 },
  };
  await expect(ledger.record(grant)).rejects.toThrow();
  await expect(deletions("order_1", 2)).rejects.toThrow();
  await expect(withdrawals("copy_1", 1)).rejects.toThrow();
  expect(printed.map((line) => JSON.parse(line))).toEqual([
    { at: expect.any(String), ledger: "grant_failed", opId: "card-batch-b", failure: expect.stringMatching(/^[A-Za-z]+Error$/) },
    { at: expect.any(String), ledger: "deletion_failed", opId: "delete-order-order_1-2", failure: expect.stringMatching(/^[A-Za-z]+Error$/) },
    { at: expect.any(String), ledger: "withdrawal_failed", opId: "withdraw-copy-copy_1-1", failure: expect.stringMatching(/^[A-Za-z]+Error$/) },
  ]);
});
