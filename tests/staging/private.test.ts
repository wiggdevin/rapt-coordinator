import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  vi.unstubAllEnvs();
  process.chdir(root);
  rmSync(temp, { recursive: true, force: true });
});

it("isolates the edge child and counts its requests", () => {
  writeFileSync("rapt-private/dist/drills/edge.js", `
    const env = process.env;
    if (env.GITHUB_OUTPUT || env.WITNESS_B_SECRET_ACCESS_KEY || !env.R2_BUCKET_EDGE || env.PRODIGI_API_KEY) process.exit(1);
    const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    console.log(JSON.stringify({ requests: 3, result }));
  `);
  const counts = { edge: 1 };
  expect(privateDrill("edge", { run: 1 }, counts)).toEqual({ run: 1 });
  expect(counts).toEqual({ edge: 4 });
});

it("isolates deletion, preserving per-call zero counts and operation results", async () => {
  for (const name of ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PRINT_ASSET_ALLOWED_HOSTS", "VERCEL_TOKEN"]) {
    vi.stubEnv(name, "synthetic");
  }
  writeFileSync("rapt-private/dist/drills/deletion.js", `
    const env = process.env;
    if (!env.PGHOST || !env.R2_BUCKET_MEDIA || env.VERCEL_TOKEN || env.PRODIGI_API_KEY || env.PRINT_ASSET_ALLOWED_HOSTS ||
        env.GITHUB_OUTPUT || env.WITNESS_B_SECRET_ACCESS_KEY || env.EDGE_MANIFEST_SIGNING_KEY) process.exit(1);
    const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    console.log(JSON.stringify({ requests: { logA: 0, postgres: 2 }, result }));
  `);
  for (const op of ["prepare", "begin", "delete", "cleanup"] as const) {
    const input = { op, orderId: "fixture", generation: 1 };
    await expect(callDeletion(input)).resolves.toEqual({ requests: { logA: 0, postgres: 2 }, result: input });
  }
  writeFileSync("rapt-private/dist/drills/deletion.js", 'console.log(JSON.stringify({ requests: 1, result: {} }))');
  await expect(callDeletion({ op: "begin" })).rejects.toThrow(/^Private drill failed$/);
});

it.each(["process.exit(1)", 'console.log("private message")', "console.log(JSON.stringify({ requests: 0, result: {} }))"])(
  "rejects a failed or invalid child without exposing its output", code => {
    writeFileSync("rapt-private/dist/drills/edge.js", code);
    const counts = {};
    expect(() => privateDrill("edge", {}, counts)).toThrow(/^Private drill failed$/);
    expect(counts).toEqual({});
  });
