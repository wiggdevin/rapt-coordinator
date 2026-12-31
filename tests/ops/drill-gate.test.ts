import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const vitest = resolve("node_modules/vitest/vitest.mjs");
const gate = resolve("docs/ops/drill-gate.mjs");
const guard = resolve("docs/ops/staging-guard.mjs");
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(resolve("node_modules/.gate-"));
  for (const folder of ["tests/chaos", "tests/load", "evidence"]) mkdirSync(join(cwd, folder), { recursive: true });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, args, {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: cwd, ...env },
  });
}
function report(suite: string) {
  return run([vitest, "run", "tests/" + suite + "/", "--passWithNoTests", "--expect.requireAssertions",
    "--reporter=json", "--outputFile=" + suite + ".json", "--maxWorkers=2", "--minWorkers=1"]);
}
function check(suite: string, success: boolean, step = "success") {
  const result = run([gate], { SUITE: suite, [suite.toUpperCase() + "_OUTCOME"]: step });
  expect(result.status, result.stderr).toBe(success ? 0 : 1);
  const summary = JSON.parse(readFileSync(join(cwd, "results/summary.json"), "utf8"));
  expect(summary.success).toBe(success);
  expect(summary.suites[suite].step).toBe(step);
  expect(result.stderr).not.toContain("private message");
  return result.stderr;
}

const header = 'import { describe, it, expect } from "vitest";\n';
const pass = 'it("private message", () => expect(1).toBe(1));\n';
it.each([
  ["empty", 0, "no tests found"],
  ["all skipped", 0, "no tests found"],
  ["one pass nine skipped", 1, "test #2 unexpected skip"],
  ["one pass nine todo", 1, "test #2 unexpected skip"],
  ["missing drill", 9, "Missing passing drill-10"],
  ["complete", 10, ""],
] as const)("gates a real Vitest report — %s", (scenario, passed, diagnostic) => {
  for (let i = 1; i <= passed; i++) {
    const name = "drill-" + String(i).padStart(2, "0") + "-sample";
    writeFileSync(join(cwd, "tests/chaos", name + ".test.ts"), header + pass);
    writeFileSync(join(cwd, "evidence", name + ".json"), JSON.stringify({ drill: name }));
  }
  if (scenario.includes("skipped") || scenario.includes("todo")) {
    const skip = scenario.includes("todo") ? 'it.todo("private message");\n' : pass.replace("it(", "it.skip(");
    writeFileSync(join(cwd, "tests/chaos/drill-01-sample.test.ts"), header + pass.repeat(passed) + skip.repeat(10 - passed));
  }
  expect(report("chaos").status).toBe(0);
  expect(check("chaos", !diagnostic)).toContain(diagnostic);
}, 30000);

it.each(["allow-listed burst", "over budget", "test step failed", "missing metrics", "unexpected skip", "no assertions"])(
  "gates real load results — %s", scenario => {
    const body = scenario === "no assertions" ? 'it("private message", () => {});' : pass;
    const burst = scenario === "unexpected skip" ? "5001" : "5000";
    writeFileSync(join(cwd, "tests/load/load-1k.test.ts"), header + body + `
      describe.skip("load: burst (LOAD_BURST=1)", () => {
        it("${burst} customers keep every invariant", () => {});
        it("10000 customers keep every invariant", () => {});
      });`);
    const metrics = {
      customers: 1000, peak_orders_per_hour: 42, invariant_violations: 0, duplicate_vendor_orders: 0,
      lost_acknowledged_writes: 0, withdrawal_resurrections: 0, grant_p95_ms: scenario === "over budget" ? 5001 : 5000,
      restriction_p95_ms: 1, print_submit_p95_ms: 1, entitlement_check_p95_ms: 1,
    };
    if (scenario !== "missing metrics") writeFileSync(join(cwd, "load-metrics.json"), JSON.stringify(metrics));
    const { status } = report("load");
    expect(status).toBe(scenario === "no assertions" ? 1 : 0);
    const failed = status !== 0 || scenario === "test step failed";
    const output = check("load", scenario === "allow-listed burst", failed ? "failure" : "success");
    if (scenario === "over budget") expect(output).toContain("grant_p95_ms");
    if (scenario === "no assertions") expect(output).toContain("load-1k.test.ts test #1 failed");
  }, 15000,
);

it("rejects secret matches silently, including escaped JSON strings", () => {
  mkdirSync(join(cwd, "results"));
  const env = { VERCEL_PROJECT_ID: "synthetic-check" };
  writeFileSync(join(cwd, "results/summary.json"), "{}");
  expect(run([guard, "scan"], env).status).toBe(0);
  writeFileSync(join(cwd, "results/drill-01-sample.json"), '{"value":"synthetic\\u002dcheck"}');
  const result = run([guard, "scan"], env);
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).toBe("");
});

it("checks target boundaries, reports missing names and never prints values", () => {
  const yaml = readFileSync(".github/workflows/staging-drills.yml", "utf8");
  const mapped = yaml.split("env: &settings")[1]!.split("run:")[0]!;
  const settings = Object.fromEntries([...mapped.matchAll(/(\w+): \$\{\{ (?:vars|secrets)\.(\w+) \}\}/g)]
    .map(([, key, ref]) => {
      expect(key).toBe(ref);
      return [key!, "synthetic-" + key];
    }));
  const valid = {
    ...settings, RAPT_ENVIRONMENT: "staging",
    R2_BUCKET_WAL: "synthetic-staging", R2_BUCKET_MEDIA: "synthetic-staging", R2_BUCKET_EDGE: "synthetic-staging",
    WITNESS_B_BUCKET: "synthetic-staging-example", PRODIGI_BASE_URL: "https://api.sandbox.prodigi.com/v4.0",
  };
  const preflight = (overrides: Record<string, string>) => run([guard, "preflight"], { ...valid, ...overrides });
  expect(preflight({}).status).toBe(0);
  expect(preflight({ VERCEL_PRODUCTION_PROJECT_ID: "" }).status).toBe(0);
  const missing = preflight({ DATABASE_URL: " ", VERCEL_TOKEN: "" });
  expect(missing.status).toBe(1);
  expect(missing.stderr.trim().split("\n").sort()).toEqual(["DATABASE_URL", "VERCEL_TOKEN"]);
  expect(missing.stdout).toBe("");
  for (const key of ["RAPT_ENVIRONMENT", "R2_BUCKET_WAL", "R2_BUCKET_MEDIA", "R2_BUCKET_EDGE",
    "WITNESS_B_BUCKET", "PRODIGI_BASE_URL", "VERCEL_PROJECT_ID"]) {
    const result = preflight({ [key]: settings.VERCEL_PRODUCTION_PROJECT_ID! });
    expect(result.status, key).toBe(1);
    expect(result.stdout).toContain("fail");
    expect(result.stdout + result.stderr).not.toContain("synthetic");
  }
});
