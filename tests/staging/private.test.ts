import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callDeletion, privateDrill } from "./private.js";

const root = process.cwd();
let temp: string;
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "private-drill-"));
  mkdirSync(join(temp, "rapt-private/dist/drills"), { recursive: true });
  process.chdir(temp);
  vi.stubEnv("SUITE", "all");
  vi.stubEnv("RAPT_ENVIRONMENT", "staging");
  for (const key of ["RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET_EDGE", "EDGE_MANIFEST_SIGNING_KEY", "R2_BUCKET_MEDIA", "PRODIGI_API_KEY", "PRODIGI_BASE_URL",
    "GITHUB_OUTPUT", "WITNESS_B_SECRET_ACCESS_KEY"]) vi.stubEnv(key, "synthetic");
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
  expect(await privateDrill("edge", { run: 1 }, counts)).toEqual({ run: 1 });
  expect(counts).toEqual({ edge: 4 });
});

it("isolates deletion, preserving per-call zero counts and operation results", async () => {
  for (const name of ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PRINT_ASSET_ALLOWED_HOSTS", "VERCEL_TOKEN"]) {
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
  await expect(privateDrill("edge", {}, counters)).rejects.toThrow(/^Private drill failed$/);
  expect(existsSync("rapt-private/exited")).toBe(true);
  await new Promise(resolve => timer(resolve, 500));
  expect(existsSync("rapt-private/escaped")).toBe(false);
  expect(counters).toEqual({});
});
