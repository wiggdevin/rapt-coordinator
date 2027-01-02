import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CheckpointIssuer } from "../../src/cards/checkpoints.js";
import { CardLedger } from "../../src/cards/ledger.js";
import { cardLedgerFromEnv, loadWorker, main, prodigiPrinterFromEnv } from "../../src/cards/worker.js";
import { ProdigiPrinter } from "../../src/print/port.js";
import { testEnv } from "../storage/fakes.js";

const pair = generateKeyPairSync("ed25519");
const env = {
  ...testEnv(), WAL_CHECKPOINT_PUBLIC_KEY_PEM: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  WAL_CHECKPOINT_PRIVATE_KEY_PEM: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
const prodigiEnv = {
  PRODIGI_API_KEY: "test-prodigi-key",
  PRODIGI_BASE_URL: "https://api.sandbox.prodigi.com/v4.0",
  PRODIGI_PRODUCTS_JSON: JSON.stringify({ "snow-globe": "GLOBAL-GRE-MOH-7X5-BLA", "teddy-bear": "GLOBAL-GRE-MOH-7X5-BLA" }),
  PRINT_ASSET_ALLOWED_HOSTS: "local.r2.cloudflarestorage.com/test-media/orders/",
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

it("wires ProdigiPrinter with the private worker's PrintRejectedError and preserves rejection class identity", async () => {
  for (const [name, value] of Object.entries({ ...env, ...prodigiEnv, RAPT_PRIVATE_DIR: dir })) vi.stubEnv(name, value);
  const issuer = vi.spyOn(CheckpointIssuer.prototype, "start").mockImplementation(() => {});
  deploy(
    "export class PrintRejectedError extends Error {}\n" +
    "export async function runWorker(connections) { globalThis.connections = connections; globalThis.RejectedClass = PrintRejectedError; }\n",
  );
  vi.stubGlobal("connections", undefined);
  vi.stubGlobal("RejectedClass", undefined);
  await main();
  expect(printed).toEqual([]);
  const received = (globalThis as { connections?: { printer?: ProdigiPrinter } }).connections;
  const RejectedClass = (globalThis as { RejectedClass?: new () => Error }).RejectedClass!;
  expect(received).toMatchObject({
    ledger: expect.any(CardLedger),
    deletions: expect.any(Function),
    withdrawals: expect.any(Function),
    printer: expect.any(ProdigiPrinter),
  });
  // An invalid recipient address must reject with the private worker's exact PrintRejectedError constructor.
  await expect(
    received!.printer!.submit({
      reference: "job_1",
      idempotencyKey: "idem_1",
      generation: 1,
      fulfillmentMode: "ship_to_buyer_blank_envelope",
      recipient: { name: "", line1: "", line2: null, city: "", state: null, postalCode: "", countryCode: "US", email: null, phone: null },
      items: [{ copyId: "copy_1", sku: "snow-globe", artworkUrl: "https://local.r2.cloudflarestorage.com/test-media/orders/o1/a.png", artworkSha256: "a".repeat(64) }],
    }),
  ).rejects.toBeInstanceOf(RejectedClass);
  expect(process.exitCode).toBeUndefined();
  expect(issuer).toHaveBeenCalledTimes(1);
});

it("fails main() when printing is configured on a private worker missing PrintRejectedError", async () => {
  for (const [name, value] of Object.entries({ ...env, ...prodigiEnv, RAPT_PRIVATE_DIR: dir })) vi.stubEnv(name, value);
  deploy("export async function runWorker() {}");
  await main();
  expect(process.exitCode).toBe(1);
  expect(printed).toEqual([
    "The worker could not start: RAPT_PRIVATE_DIR worker must export PrintRejectedError when printing is configured",
  ]);
});

it("fails closed on partial, malformed, environment-mismatched, or invalid-class Prodigi settings without leaking secrets", () => {
  class Rejected extends Error {}
  expect(prodigiPrinterFromEnv(Rejected, { ...env })).toBeUndefined();
  expect(prodigiPrinterFromEnv(Rejected, { ...env, ...prodigiEnv })).toBeInstanceOf(ProdigiPrinter);
  expect(
    prodigiPrinterFromEnv(Rejected, {
      ...env,
      ...prodigiEnv,
      RAPT_ENVIRONMENT: "production",
      PRODIGI_BASE_URL: "https://api.prodigi.com/v4.0",
    }),
  ).toBeInstanceOf(ProdigiPrinter);

  const badCases: Array<[Record<string, string | undefined>, RegExp]> = [
    // Partial configuration of any of the 4 settings fails closed
    [{ PRODIGI_BASE_URL: prodigiEnv.PRODIGI_BASE_URL }, /PRODIGI_API_KEY/],
    [{ PRINT_ASSET_ALLOWED_HOSTS: prodigiEnv.PRINT_ASSET_ALLOWED_HOSTS }, /PRODIGI_API_KEY/],
    [{ ...prodigiEnv, PRODIGI_API_KEY: "" }, /PRODIGI_API_KEY/],
    [{ ...prodigiEnv, PRODIGI_PRODUCTS_JSON: undefined }, /PRODIGI_PRODUCTS_JSON/],
    [{ ...prodigiEnv, PRODIGI_API_KEY: undefined }, /PRODIGI_API_KEY/],
    [{ ...prodigiEnv, PRODIGI_BASE_URL: undefined }, /PRODIGI_BASE_URL/],
    [{ ...prodigiEnv, PRINT_ASSET_ALLOWED_HOSTS: undefined }, /PRINT_ASSET_ALLOWED_HOSTS/],
    // Malformed PRODIGI_PRODUCTS_JSON (empty, invalid JSON, array, >64 KiB, duplicate keys, prototype key)
    [{ ...prodigiEnv, PRODIGI_PRODUCTS_JSON: "{}" }, /PRODIGI_PRODUCTS_JSON/],
    [{ ...prodigiEnv, PRODIGI_PRODUCTS_JSON: "not-json" }, /PRODIGI_PRODUCTS_JSON/],
    [{ ...prodigiEnv, PRODIGI_PRODUCTS_JSON: '["snow-globe"]' }, /PRODIGI_PRODUCTS_JSON/],
    [{ ...prodigiEnv, PRODIGI_PRODUCTS_JSON: `{"a":"${"A".repeat(70_000)}"}` }, /PRODIGI_PRODUCTS_JSON/],
    [{ ...prodigiEnv, PRODIGI_PRODUCTS_JSON: '{"a":"GLOBAL-GRE-MOH-7X5-BLA","a":"GLOBAL-GRE-MOH-7X5-DIR"}' }, /PRODIGI_PRODUCTS_JSON/],
    [{ ...prodigiEnv, PRODIGI_PRODUCTS_JSON: '{"constructor":"GLOBAL-GRE-MOH-7X5-BLA"}' }, /PRODIGI_PRODUCTS_JSON/],
    // Environment-locked Prodigi URL (staging refuses live, production refuses sandbox, unknown env refused)
    [{ ...prodigiEnv, RAPT_ENVIRONMENT: "staging", PRODIGI_BASE_URL: "https://api.prodigi.com/v4.0" }, /PRODIGI_BASE_URL for staging/],
    [{ ...prodigiEnv, RAPT_ENVIRONMENT: "local", PRODIGI_BASE_URL: "https://api.prodigi.com/v4.0" }, /PRODIGI_BASE_URL for local/],
    [{ ...prodigiEnv, RAPT_ENVIRONMENT: "production", PRODIGI_BASE_URL: "https://api.sandbox.prodigi.com/v4.0" }, /PRODIGI_BASE_URL for production/],
    [{ ...prodigiEnv, RAPT_ENVIRONMENT: "production", PRODIGI_BASE_URL: "https://api.SANDBOX.prodigi.com/v4.0" }, /PRODIGI_BASE_URL for production/],
    [{ ...prodigiEnv, RAPT_ENVIRONMENT: undefined }, /RAPT_ENVIRONMENT/],
    // Malformed PRINT_ASSET_ALLOWED_HOSTS
    [{ ...prodigiEnv, PRINT_ASSET_ALLOWED_HOSTS: "host-without-prefix" }, /PRINT_ASSET_ALLOWED_HOSTS/],
    [{ ...prodigiEnv, PRINT_ASSET_ALLOWED_HOSTS: "bad host/orders/" }, /PRINT_ASSET_ALLOWED_HOSTS/],
    [{ ...prodigiEnv, PRINT_ASSET_ALLOWED_HOSTS: "https://local.r2.cloudflarestorage.com/test-media/orders/" }, /PRINT_ASSET_ALLOWED_HOSTS/],
    [{ ...prodigiEnv, PRINT_ASSET_ALLOWED_HOSTS: "*/orders/" }, /PRINT_ASSET_ALLOWED_HOSTS/],
    [{ ...prodigiEnv, PRINT_ASSET_ALLOWED_HOSTS: "local.r2.cloudflarestorage.com/" }, /PRINT_ASSET_ALLOWED_HOSTS/],
  ];

  for (const [override, pattern] of badCases) {
    let msg = "";
    try {
      prodigiPrinterFromEnv(Rejected, { ...env, ...override });
    } catch (error) {
      msg = (error as Error).message;
    }
    expect(msg).toMatch(pattern);
    expect(msg).not.toContain(prodigiEnv.PRODIGI_API_KEY);
  }

  // Non-Error class, arrow function, and undefined all rejected as PrintRejectedError
  for (const badCtor of [undefined, (() => {}) as unknown, (class NotAnError {}) as unknown]) {
    expect(() => prodigiPrinterFromEnv(badCtor as new () => Error, { ...env, ...prodigiEnv })).toThrow("PrintRejectedError");
  }
});

it("keeps Dockerfile.worker pinned to the exact same rapt-private commit as CI", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8");
  const dockerfile = readFileSync("Dockerfile.worker", "utf8");
  const ciRef = ci.split("repository: wiggdevin/rapt-private")[1]?.match(/ref:\s*([a-f0-9]{40})/)?.[1];
  const dockerRef = dockerfile.match(/RAPT_PRIVATE_REF=([a-f0-9]{40})/)?.[1];
  expect(ciRef).toMatch(/^[a-f0-9]{40}$/);
  expect(dockerRef).toBe(ciRef);
  expect(dockerfile).not.toMatch(/^ARG\s+RAPT_PRIVATE_REF/m);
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
