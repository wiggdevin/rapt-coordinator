import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const guard = resolve("docs/ops/staging-guard.mjs");
const workflow = readFileSync(".github/workflows/staging-drills.yml", "utf8");
const storage = {
  R2_ACCESS_KEY_ID: "synthetic-r2-access", R2_SECRET_ACCESS_KEY: "synthetic-r2-value",
  WITNESS_B_ACCESS_KEY_ID: "synthetic-witness-access", WITNESS_B_SECRET_ACCESS_KEY: "synthetic-witness-value",
  CLOUDFLARE_ACCOUNT_ID: "synthetic-account", R2_BUCKET_WAL: "synthetic-staging-012abc",
  WITNESS_B_ENDPOINT: "https://witness.invalid", WITNESS_B_BUCKET: "witness-staging-abcdef",
  WITNESS_B_REGION: "synthetic-region", WAL_AES_GCM_KEY_HEX: "a".repeat(64),
};
const live = { ...storage, RAPT_ENVIRONMENT: "staging" };
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(resolve("node_modules/.guard-"));
  mkdirSync(join(cwd, "results"));
  writeFileSync(join(cwd, "results/summary.json"), "{}");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function run(action: string, env: Record<string, string>, success: boolean) {
  const result = spawnSync(process.execPath, [guard, action], {
    cwd, encoding: "utf8", env: { RUNNER_TEMP: cwd, SUITE: "live", ...env },
  });
  expect(result.status, result.stderr).toBe(success ? 0 : 1);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain("synthetic");
  return result.stderr.trim();
}

it("runs simulated suites with no settings and requires all ten storage settings plus the marker for live", () => {
  for (const SUITE of ["chaos", "load"]) run("preflight", { SUITE }, true);
  for (const SUITE of ["live", "all"]) run("preflight", { SUITE, ...live }, true);
  for (const key of Object.keys(live)) {
    expect(run("preflight", { ...live, [key]: " " }, false)).toBe(key);
  }
  expect(run("preflight", { ...live, RAPT_ENVIRONMENT: "production" }, false)).toBe("RAPT_ENVIRONMENT");
});

it("forwards the guarded staging marker to live and generates the tenth setting per attempt", () => {
  const mapped = workflow.split("env: &storage")[1]!.split("run:")[0]!;
  expect(mapped).toContain("RAPT_ENVIRONMENT: ${{ vars.RAPT_ENVIRONMENT }}");
  const secrets = [...mapped.matchAll(/(\w+): .*?&& secrets\.(\w+)/g)].map(([, key, ref]) => {
    expect(key).toBe(ref);
    return key;
  });
  expect(secrets.sort()).toEqual(Object.keys(storage).filter(key => key !== "WAL_AES_GCM_KEY_HEX").sort());
  expect(workflow).not.toContain("secrets.WAL_AES_GCM_KEY_HEX");
  expect(workflow).toContain("openssl rand -hex 32");
  const liveStep = workflow.split("id: live")[1]!.split("- name: Ten chaos")[0]!;
  expect(liveStep).toContain("env: *storage");
  expect(liveStep).toContain("export WAL_AES_GCM_KEY_HEX");
  expect(liveStep).toContain("RAPT_LIVE_STAGING=1");
  expect(workflow.split("id: chaos")[1]!.split("id: gate")[0]).not.toMatch(/secrets\.|\*storage/);
});

it("requires a staging suffix with at least six hex digits for both buckets", () => {
  for (const key of ["R2_BUCKET_WAL", "WITNESS_B_BUCKET"]) {
    for (const value of ["x-staging-prod", "prod-staging", "x-staging-123456-prod", "x-staging-12345",
      "x-staging-123456 ", "x-staging-ABCDEF"]) {
      expect(run("preflight", { ...live, [key]: value }, false)).toBe(key);
    }
    run("preflight", { ...live, [key]: "x-staging-123456ab" }, true);
  }
});

it("requires distinct project IDs for a Vercel credential and keeps the sandbox URL check", () => {
  const project = { ...live, VERCEL_TOKEN: "synthetic-vercel", VERCEL_PROJECT_ID: "prj_syntheticA" };
  const valid = { ...project, VERCEL_PRODUCTION_PROJECT_ID: "prj_syntheticB" };
  run("preflight", valid, true);
  run("preflight", project, false);
  for (const value of ["", "project-name", project.VERCEL_PROJECT_ID]) {
    run("preflight", { ...valid, VERCEL_PRODUCTION_PROJECT_ID: value }, false);
  }
  run("preflight", { ...valid, VERCEL_PROJECT_ID: "project-name" }, false);
  run("preflight", { ...live, PRODIGI_BASE_URL: "https://api.sandbox.prodigi.com/v4.0" }, true);
  run("preflight", { ...live, PRODIGI_BASE_URL: "https://api.sandbox.prodigi.com@elsewhere.invalid/v4.0" }, false);
});

it("rejects short settings before execution without printing values", () => {
  const message = run("preflight", { ...live, WITNESS_B_REGION: "  short  " }, false);
  expect(message).toBe("WITNESS_B_REGION too short to scan for");
});

it("reports only the setting name for encoded values, JSON escapes and URL components", () => {
  const secret = "synthetic?A+B/<>~";
  const bytes = Buffer.from(secret);
  const env = { R2_SECRET_ACCESS_KEY: " " + secret + "\n" };
  run("scan", env, true);
  const path = join(cwd, "results/drill-01-sample.json");
  for (const value of [secret, bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex"),
    encodeURIComponent(secret), secret.toUpperCase(), secret.toLowerCase()]) {
    writeFileSync(path, JSON.stringify({ value }));
    expect(run("scan", env, false)).toBe("R2_SECRET_ACCESS_KEY");
  }
  writeFileSync(path, '{"value":"synthetic\\u003fA+B/<>~"}');
  expect(run("scan", env, false)).toBe("R2_SECRET_ACCESS_KEY");
  const url = { DATABASE_URL: "postgresql://example:synthetic%2Bpass@db.invalid:5432/example" };
  for (const value of ["db.invalid", "synthetic+pass", "synthetic%2Bpass"]) {
    writeFileSync(path, JSON.stringify({ value }));
    expect(run("scan", url, false)).toBe("DATABASE_URL");
  }
  writeFileSync(path, "invalid " + secret);
  expect(run("scan", env, false)).toBe("R2_SECRET_ACCESS_KEY");
});
