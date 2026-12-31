import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { privateDrill } from "./private.js";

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

it.each(["edge", "deletion"] as const)("isolates the %s child and counts its requests", task => {
  writeFileSync("rapt-private/dist/drills/" + task + ".js", `
    const env = process.env;
    if (env.GITHUB_OUTPUT || env.WITNESS_B_SECRET_ACCESS_KEY || !env.R2_BUCKET_${task === "edge" ? "EDGE" : "MEDIA"}
        || env.${task === "edge" ? "PRODIGI_API_KEY" : "EDGE_MANIFEST_SIGNING_KEY"}) process.exit(1);
    const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    console.log(JSON.stringify({ requests: 3, result }));
  `);
  const counts = { print: 1, edge: 1 };
  expect(privateDrill(task, { run: 1 }, counts)).toEqual({ run: 1 });
  expect(counts).toEqual(task === "edge" ? { print: 1, edge: 4 } : { print: 4, edge: 1 });
});

it.each(["process.exit(1)", 'console.log("private message")', "console.log(JSON.stringify({ requests: 0, result: {} }))"])(
  "rejects a failed or invalid child without exposing its output", code => {
    writeFileSync("rapt-private/dist/drills/edge.js", code);
    const counts = {};
    expect(() => privateDrill("edge", {}, counts)).toThrow(/^Private drill failed$/);
    expect(counts).toEqual({});
  });
