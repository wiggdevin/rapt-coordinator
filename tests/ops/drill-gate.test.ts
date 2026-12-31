import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const vitest = resolve("node_modules/vitest/vitest.mjs");
const gate = resolve("docs/ops/drill-gate.mjs");
const reporter = resolve("docs/ops/known-failures.mjs");
const manifest: Record<string, { min_passed: number }> = JSON.parse(readFileSync("docs/ops/drill-manifest.json", "utf8"));
const drills = Object.keys(manifest).filter(file => file.startsWith("tests/chaos/"));
const sha = "a".repeat(40);
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(resolve("node_modules/.gate-"));
  for (const folder of ["tests/chaos", "tests/load", "tests/storage/live", "evidence"]) mkdirSync(join(cwd, folder), { recursive: true });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, args, {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: cwd, GITHUB_SHA: sha, ...env },
  });
}
function report(suite: string) {
  const folder = suite === "live" ? "storage/live" : suite;
  return run([vitest, "run", "tests/" + folder + "/", "--passWithNoTests", "--expect.requireAssertions",
    "--reporter=json", "--reporter=" + reporter, "--outputFile.json=" + suite + ".json",
    "--maxWorkers=2", "--minWorkers=1"], { RAPT_FAILURES_FILE: join(cwd, suite + "-failures.json") });
}
function check(suite: string, success: boolean, step = "success") {
  const result = run([gate], {
    SUITE: suite, LIVE_OUTCOME: step, CHAOS_OUTCOME: step, LOAD_OUTCOME: step,
  });
  expect(result.status, result.stderr).toBe(success ? 0 : 1);
  const summary = JSON.parse(readFileSync(join(cwd, "results/summary.json"), "utf8"));
  expect(summary.success).toBe(success);
  expect(summary.suite_requested).toBe(suite);
  expect(summary.commit_sha).toBe(sha);
  for (const key of suite === "all" ? ["live", "chaos", "load"] : [suite]) {
    expect(summary.suites[key].step).toBe(step);
    expect(summary.suites[key].mode).toBe(key === "live" ? "live" : "simulated");
  }
  if (summary.suites.load) {
    expect(summary.scope).toBe("simulated, in-memory; not the launch load target");
    expect(summary.launch_load_target_proven).toBe(false);
  }
  expect(result.stderr).not.toContain("private message");
  return { stderr: result.stderr, summary };
}

const header = 'import { describe, it, expect } from "vitest";\n';
const pass = 'it("private message", () => expect(1).toBe(1));\n';
function drill(file: string, body = pass.repeat(manifest[file]!.min_passed)) {
  const name = file.slice("tests/chaos/".length, -".test.ts".length);
  writeFileSync(join(cwd, file), header + body);
  writeFileSync(join(cwd, "evidence", name + ".json"), JSON.stringify({ drill: name }));
}

it.each([
  ["empty", 0, "no tests found"],
  ["all skipped", 0, "no tests found"],
  ["one pass nine skipped", 1, "test #2 unexpected skip"],
  ["one pass nine todo", 1, "test #2 unexpected skip"],
  ["missing drill", 9, "Missing tests/chaos/drill-10"],
  ["complete", 10, ""],
] as const)("gates a real Vitest report — %s", (scenario, passed, diagnostic) => {
  for (const file of drills.slice(0, passed)) drill(file);
  if (scenario.includes("skipped") || scenario.includes("todo")) {
    const skip = scenario.includes("todo") ? 'it.todo("private message");\n' : pass.replace("it(", "it.skip(");
    drill(drills[0]!, pass.repeat(passed) + skip.repeat(10 - passed));
  }
  expect(report("chaos").status).toBe(0);
  expect(check("chaos", !diagnostic).stderr).toContain(diagnostic);
}, 30000);

it.each(["allow-listed burst", "over budget", "test step failed", "missing metrics", "unexpected skip", "no assertions"])(
  "gates real load results — %s", scenario => {
    const body = scenario === "no assertions" ? 'it("private message", () => {});' : pass;
    const burst = scenario === "unexpected skip" ? "5001" : "5000";
    writeFileSync(join(cwd, "tests/load/load-1k.test.ts"), header + body + pass.repeat(2) + `
      describe.skip("load: burst (LOAD_BURST=1)", () => {
        it("${burst} customers keep every invariant", () => {});
        it("10000 customers keep every invariant", () => {});
      });`);
    const metrics = {
      customers: 1000, synthetic_orders_per_hour: 42, invariant_violations: 0, duplicate_vendor_orders: 0,
      lost_acknowledged_writes: 0, withdrawal_resurrections: 0, grant_p95_ms: scenario === "over budget" ? 5001 : 5000,
      restriction_p95_ms: 1, print_submit_p95_ms: 1, entitlement_check_p95_ms: 1,
    };
    if (scenario !== "missing metrics") writeFileSync(join(cwd, "load-metrics.json"), JSON.stringify(metrics));
    const { status } = report("load");
    expect(status).toBe(scenario === "no assertions" ? 1 : 0);
    const failed = status !== 0 || scenario === "test step failed";
    const { stderr: output } = check("load", scenario === "allow-listed burst", failed ? "failure" : "success");
    if (scenario === "over budget") expect(output).toContain("grant_p95_ms");
    if (scenario === "no assertions") expect(output).toContain("load-1k.test.ts test #1 failed");
  }, 15000,
);

it.each(["only expected failures", "empty expected failure", "extra expected failure"])(
  "never credits known defects — %s", scenario => {
    for (const file of drills) {
      if (scenario === "only expected failures") {
        drill(file, 'describe("outer", () => it.fails("private message", () => expect(1).toBe(2)));');
      } else {
        drill(file);
      }
    }
    if (scenario !== "only expected failures") {
      const file = drills[6]!;
      const fails = scenario === "empty expected failure" ? 'it.fails("x", () => {});' :
        'it.fails("x", () => expect(1).toBe(2));';
      drill(file, pass.repeat(manifest[file]!.min_passed) + fails);
    }
    expect(report("chaos").status).toBe(0);
    const { summary, stderr } = check("chaos", false);
    const only = scenario === "only expected failures";
    expect(summary.known_failures.count).toBe(only ? 10 : 1);
    expect(summary.known_failures.names).toEqual(only ? Array(10).fill("outer > private message") : ["x"]);
    expect(summary.suites.chaos.passed).toBe(only ? 0 : 296);
    expect(stderr).toContain("marked as expected failure");
  }, 30000,
);

it.each(["substitute", "duplicate number", "short", "missing reporter", "missing evidence"])(
  "enforces the exact harness and pass floors — %s", scenario => {
    for (const file of drills) drill(file);
    const seven = drills[6]!;
    if (scenario === "substitute") rmSync(join(cwd, seven));
    if (scenario === "duplicate number" || scenario === "substitute") drill("tests/chaos/drill-07-anything.test.ts", pass);
    if (scenario === "short") drill(seven, pass.repeat(manifest[seven]!.min_passed - 1));
    if (scenario === "missing evidence") rmSync(join(cwd, "evidence/drill-07-truncated-log-fail-closed.json"));
    expect(report("chaos").status).toBe(0);
    if (scenario === "missing reporter") rmSync(join(cwd, "chaos-failures.json"));
    const { stderr } = check("chaos", false);
    expect(stderr).toMatch(/unexpected or duplicate|below minimum|invalid report|invalid evidence/);
  }, 30000,
);

it.each(["complete", "missing customer day", "obsolete metric", "expected failure in findings"])(
  "checks all three suites in one attempt — %s", scenario => {
    for (const file of drills) drill(file);
    writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header + pass);
    if (scenario !== "missing customer day") writeFileSync(join(cwd, "tests/load/load-1k.test.ts"), header + pass.repeat(3));
    const finding = scenario === "expected failure in findings" ? 'it.fails("x", () => expect(1).toBe(2));' : pass;
    writeFileSync(join(cwd, "tests/load/findings.test.ts"), header + finding);
    const { minimum, maximum } = JSON.parse(readFileSync("docs/ops/load-thresholds.json", "utf8"));
    if (scenario === "obsolete metric") {
      minimum.peak_orders_per_hour = minimum.synthetic_orders_per_hour;
      delete minimum.synthetic_orders_per_hour;
    }
    writeFileSync(join(cwd, "load-metrics.json"), JSON.stringify({ ...minimum, ...maximum }));
    for (const suite of ["chaos", "live", "load"]) expect(report(suite).status).toBe(0);
    const { summary } = check("all", scenario === "complete");
    expect(summary.known_failures.count).toBe(scenario === "expected failure in findings" ? 1 : 0);
  }, 30000,
);
