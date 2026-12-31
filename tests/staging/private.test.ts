import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callDeletion, edgeChildDiagnostic, FailedDelete, privateDrill } from "./private.js";

const root = process.cwd();
let temp: string;
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "private-drill-"));
  mkdirSync(join(temp, "rapt-private/dist/drills"), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(temp, "node_modules"), "dir");
  process.chdir(temp);
  vi.stubEnv("SUITE", "all");
  vi.stubEnv("RAPT_ENVIRONMENT", "staging");
  for (const key of ["RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET_EDGE", "EDGE_PUBLIC_BASE_URL", "R2_BUCKET_MEDIA", "PRODIGI_API_KEY", "PRODIGI_BASE_URL",
    "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "GITHUB_OUTPUT", "WITNESS_B_SECRET_ACCESS_KEY"]) vi.stubEnv(key, "synthetic");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(root);
  rmSync(temp, { recursive: true, force: true });
});

it("isolates the edge child and counts its requests", async () => {
  writeFileSync("rapt-private/dist/drills/edge.js", `
    const env = process.env;
    if (env.GITHUB_OUTPUT || env.WITNESS_B_SECRET_ACCESS_KEY || !env.R2_BUCKET_EDGE || env.PRODIGI_API_KEY) process.exit(1);
    const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    console.log(JSON.stringify({ requests: 3, result }));
  `);
  const counts = { edge: 1 };
  expect(await privateDrill("edge", { run: 1 }, counts)).toEqual({ result: { run: 1 }, requests: 3, retries: 0 });
  expect(counts).toEqual({ edge: 4 });
});

it("isolates deletion, preserving per-call zero counts and operation results", async () => {
  for (const name of ["PRINT_ASSET_ALLOWED_HOSTS", "VERCEL_TOKEN"]) {
    vi.stubEnv(name, "synthetic");
  }
  writeFileSync("rapt-private/dist/drills/deletion.js", `
    const env = process.env;
    if (!env.PGHOST || !env.PGPORT || !env.PGDATABASE || !env.PGUSER || env.PRODIGI_BASE_URL || !env.R2_BUCKET_MEDIA || env.VERCEL_TOKEN || env.PRODIGI_API_KEY || env.PRINT_ASSET_ALLOWED_HOSTS ||
        env.GITHUB_OUTPUT || env.WITNESS_B_SECRET_ACCESS_KEY || env.EDGE_MANIFEST_SIGNING_KEY) process.exit(1);
    const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    setTimeout(() => console.log(JSON.stringify({ requests: { logA: 0, postgres: 2 }, result })), 40);
  `);
  let heartbeats = 0;
  const timer = setInterval(() => { heartbeats++; }, 5);
  try {
    const input = { op: "begin" as const, orderId: "fixture", generation: 1 };
    await expect(callDeletion(input)).resolves.toEqual({ requests: { logA: 0, postgres: 2 }, result: input });
    expect(heartbeats).toBeGreaterThan(0);
  } finally { clearInterval(timer); }
  for (const op of ["prepare", "begin", "delete", "cleanup"] as const) {
    const input = { op, orderId: "fixture", generation: 1 };
    await expect(callDeletion(input)).resolves.toEqual({ requests: { logA: 0, postgres: 2 }, result: input });
  }
  await expect(callDeletion({ op: "begin", orderId: "fixture", generation: 2 })).rejects.toThrow(/^Private drill failed$/);
  writeFileSync("rapt-private/dist/drills/deletion.js", 'console.log(JSON.stringify({ requests: 1, result: {} }))');
  await expect(callDeletion({ op: "begin", orderId: "fixture", generation: 1 })).rejects.toThrow(/^Private drill failed$/);
});

it.each(["process.exit(1)", 'process.kill(process.pid, "SIGTERM")', 'console.log("x".repeat(70000))', 'console.log("private message")', "console.log(JSON.stringify({ requests: 0, result: {} }))"])(
  "rejects a failed or invalid child without exposing its output", async code => {
    writeFileSync("rapt-private/dist/drills/edge.js", code);
    const counts = {};
    await expect(privateDrill("edge", {}, counts)).rejects.toThrow(/^Private drill failed$/);
    expect(counts).toEqual({});
  });

it.each([
  "R2 get failed: 200 NoUsableETag",
  "R2 head failed: 200 IncompleteReply",
  "R2 put failed: no response NetworkError",
  "Edge publish gave up after 6 attempts: R2 put failed: 429 TooManyRequests",
  "Edge publish gave up after 6 attempts: R2 put failed: 412 ShardChanged",
  "Edge publish refused: pointer_untrusted",
  "Missing environment: R2_ACCESS_KEY_ID, R2_BUCKET_EDGE",
  "The request is not valid at: cards.0.copy_id, ledger.seq",
  "The request is not valid at: cards, cards.100.copy_id, cards.1000",
  "The request is not valid at: cards.".padEnd(200 - "Edge drill failed: ".length, "1"),
])("reports only a recognised edge failure (%s)", async reason => {
  writeFileSync("rapt-private/dist/drills/edge.js", `
    require("node:fs").readFileSync(0);
    process.stderr.write("Edge drill ");
    console.error("failed: " + ${JSON.stringify(reason)});
    process.exitCode = 1;
  `);
  const error = await privateDrill("edge", {}, {}).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBe("Edge drill failed: " + reason);
});

it.each([
  "private message",
  "Edge drill failed: R2 get failed: 200 UnlistedCode",
  "Edge drill failed: Missing environment: PRIVATE_SETTING",
  "Edge drill failed: The request is not valid at: cards.0.secret",
  "Edge drill failed: R2 get failed: 200 NoUsableETag\nprivate message",
  "private message\nEdge drill failed: arbitrary text",
  "Edge drill failed: The request is not valid at: cards.0100.copy_id",
  "Edge drill failed: The request is not valid at: cards.".padEnd(201, "1"),
  "Edge drill failed: Unexpected error\r::warning::private message",
  "Edge drill failed: The request is not valid at: " + "cards.0.copy_id, ".repeat(12) + "cards",
  "Edge drill failed: Unexpected error" + " ".repeat(70000),
])("discards unknown, multiline or oversized stderr (%#)", async text => {
  writeFileSync("rapt-private/dist/drills/edge.js", `
    require("node:fs").readFileSync(0);
    console.error(${JSON.stringify(text)});
    process.exitCode = 1;
  `);
  const error = await privateDrill("edge", {}, {}).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBe("Edge drill failed: unrecognised");
});

it.each([
  ["process.exit(1)", "ended without a reason"],
  ["process.exit(0)", "ended without a reason"],
  ['process.kill(process.pid, "SIGTERM")', "terminated by signal"],
  ['console.log("x".repeat(70000))', "stdout exceeded 64 KiB"],
  ['require("node:fs").writeSync(3, "RRRRR")', "too many 429 retries"],
  ['console.error("private message"); console.error("Edge drill failed: Unexpected error"); process.exitCode = 1',
    "extra stderr before recognised reason"],
  ['console.error("x".repeat(70000)); console.error("Edge drill failed: Unexpected error"); process.exitCode = 1',
    "extra stderr before recognised reason"],
])("reports fixed process diagnostics without exposing stderr (%#)", async (code, expected) => {
  writeFileSync("rapt-private/dist/drills/edge.js", 'require("node:fs").readFileSync(0); ' + code);
  const counts = {};
  const error = await privateDrill("edge", {}, counts).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBe("Edge drill failed: " + expected);
  expect(counts).toEqual({});
});

it("rejects an otherwise successful child when process group cleanup fails", async () => {
  writeFileSync("rapt-private/dist/drills/edge.js", `
    require("node:fs").readFileSync(0);
    console.log(JSON.stringify({ requests: 1, result: {} }));
  `);
  const stop = vi.spyOn(process, "kill").mockImplementationOnce(() => {
    throw Object.assign(new Error("private message"), { code: "EPERM" });
  });
  const counts = {};
  const error = await privateDrill("edge", {}, counts).catch(error => error);
  expect(stop).toHaveBeenCalledWith(expect.any(Number), "SIGKILL");
  expect(edgeChildDiagnostic(error)).toBe("Edge drill failed: could not stop process group");
  expect(counts).toEqual({});
});

it("keeps only attempt counts when delete exits without stdout", async () => {
  writeFileSync("rapt-private/dist/drills/deletion.js", `
    require("node:fs").readFileSync(0);
    const client = new (require("pg").Client)();
    client.query("select 1").catch(() => {});
    console.error("Deletion drill failed: Out of time");
    fetch("data:,fixture").finally(() => process.exit(1));
  `);
  await expect(callDeletion({ op: "delete", orderId: "fixture", generation: 1 }))
    .rejects.toMatchObject({ requests: { logA: 1, postgres: 1 } });
});

it.each(["process.exit(2)", 'console.log("partial"); process.exitCode = 1'])(
  "does not retry delete after %s", async code => {
    writeFileSync("rapt-private/dist/drills/deletion.js", 'require("node:fs").readFileSync(0);' + code);
    const result = callDeletion({ op: "delete", orderId: "fixture", generation: 1 });
    await expect(result).rejects.toThrow(/^Private drill failed$/);
    await expect(result).rejects.not.toBeInstanceOf(FailedDelete);
  });

it.each(["prepare", "begin", "delete", "cleanup"] as const)("discards complete %s output on exit 1", async op => {
  writeFileSync("rapt-private/dist/drills/deletion.js", `
    require("node:fs").readFileSync(0);
    console.log(JSON.stringify({ requests: { logA: 1, postgres: 2 }, result: {} }));
    console.error("Deletion drill failed: Unexpected error");
    process.exitCode = 1;
  `);
  const result = callDeletion({ op, orderId: "fixture", generation: 1 });
  await expect(result).rejects.toThrow(/^Private drill failed$/);
  await expect(result).rejects.not.toBeInstanceOf(FailedDelete);
});

it("does not report other errors or deletion stderr as edge diagnostics", async () => {
  const diagnostic = "Edge drill failed: Unexpected error";
  expect(edgeChildDiagnostic(new Error(diagnostic))).toBeUndefined();
  writeFileSync("rapt-private/dist/drills/deletion.js", `console.error("${diagnostic}"); process.exitCode = 1;`);
  const error = await callDeletion({ op: "cleanup", orderId: "fixture", generation: 1 }).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBeUndefined();
});

it("rejects a zero exit and ends the group if a descendant holds stdout past the deadline", async () => {
  const timer = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay: number) =>
    timer(fn, delay === 60_000 ? 500 : delay)) as typeof setTimeout);
  writeFileSync("rapt-private/dist/drills/edge.js", `
    const fs = require("node:fs");
    fs.readFileSync(0);
    require("node:child_process").spawn(process.execPath, ["-e",
      "setTimeout(() => require('node:fs').writeFileSync('escaped', ''), 700)"
    ], { stdio: ["ignore", "inherit", "ignore"] }).unref();
    fs.writeFileSync(1, JSON.stringify({ requests: 1, result: {} }));
    fs.writeFileSync("exited", "");
    process.exit(0);
  `);
  const counters = {};
  const error = await privateDrill("edge", {}, counters).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBe("Edge drill failed: timed out after 60 seconds");
  expect(existsSync("rapt-private/exited")).toBe(true);
  await new Promise(resolve => timer(resolve, 500));
  expect(existsSync("rapt-private/escaped")).toBe(false);
  expect(counters).toEqual({});
});

it.each([false, true])("counts one extra public read on a 429 (persistent=%s)", async persistent => {
  let calls = 0;
  const server = createServer((_req, res) => {
    calls++;
    res.writeHead(calls === 1 || persistent ? 429 : 200, { "retry-after": "0" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    vi.stubEnv("EDGE_PUBLIC_BASE_URL", "http://127.0.0.1:" + address.port);
    writeFileSync("rapt-private/dist/drills/edge.js", `
      require("node:fs").readFileSync(0);
      fetch(process.env.EDGE_PUBLIC_BASE_URL).then(response =>
        console.log(JSON.stringify({ requests: 1, result: { status: response.status } })));
    `);
    const counters = { edge: 0 };
    expect(await privateDrill("edge", {}, counters)).toEqual({ result: { status: persistent ? 429 : 200 }, requests: 1, retries: 1 });
    expect(calls).toBe(2);
    expect(counters.edge).toBe(2);
  } finally {
    server.close();
    await once(server, "close");
  }
});
