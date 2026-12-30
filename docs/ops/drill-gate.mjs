// Run without provider credentials. Never log reporter messages, test names or evidence values.
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import skips from "./allowed-skips.json" with { type: "json" };
import limits from "./load-thresholds.json" with { type: "json" };

const { RUNNER_TEMP: temp, SUITE } = process.env;
const folders = { live: "tests/storage/live/", chaos: "tests/chaos/", load: "tests/load/" };
const selected = SUITE === "all" ? Object.keys(folders) : [SUITE];
const results = join(temp, "results");
mkdirSync(results);
const summary = { success: true, suites: {} };

function fail(reason) {
  console.error("::error::" + reason);
  summary.success = false;
  process.exitCode = 1;
}

function json(path) {
  if (!lstatSync(path).isFile()) throw new Error();
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value;
}

function retain(name, value) {
  writeFileSync(join(results, name + ".json"), JSON.stringify(value, null, 2), { flag: "wx" });
}

function checkReport(suite, report, counts) {
  const drills = new Set();
  for (const file of report.testResults) {
    const path = relative(process.cwd(), file.name);
    if (!path.startsWith(folders[suite]) || !/^[\w./-]+$/.test(path)) throw new Error();
    if (file.status === "failed") fail(path + " failed");
    const allowed = new Set(skips[path]);
    let passed = 0;
    for (const [index, test] of file.assertionResults.entries()) {
      if (test.status === "passed") {
        passed++;
        counts.passed++;
        continue;
      }
      const label = path + " test #" + (index + 1);
      if (["skipped", "pending", "todo"].includes(test.status)) {
        counts.skipped++;
        if (allowed.delete(test.fullName)) {
          console.log(label + " allowed skip");
          continue;
        }
        fail(label + " unexpected skip/todo");
      } else {
        counts.failed++;
        fail(label + " failed");
      }
    }

    if (suite !== "chaos") continue;
    const match = /^tests\/chaos\/(drill-(0[1-9]|10)-[\w-]+)\.test\.ts$/.exec(path);
    if (!match) continue;
    const [, name, number] = match;
    if (!passed) fail(path + " has no passing tests");
    else drills.add(number);
    try {
      const evidence = json(join(temp, "evidence", name + ".json"));
      if (evidence.drill !== name) throw new Error();
      retain(name, evidence);
    } catch {
      fail(path + " missing or invalid evidence");
    }
  }
  if (suite === "chaos") {
    for (let i = 1; i <= 10; i++) {
      const number = String(i).padStart(2, "0");
      if (!drills.has(number)) fail("Missing passing drill-" + number);
    }
  }
  if (!counts.passed && !counts.failed) fail(suite + ": no tests found (or all skipped)");
  if (report.success !== true || report.numFailedTestSuites !== 0 ||
      counts.passed !== report.numPassedTests || counts.failed !== report.numFailedTests ||
      counts.skipped !== report.numPendingTests + report.numTodoTests ||
      counts.passed + counts.skipped + counts.failed !== report.numTotalTests) {
    fail(suite + ": unsuccessful or inconsistent report");
  }
}

function checkLoad() {
  const metrics = json(join(temp, "load-metrics.json"));
  const keys = { ...limits.minimum, ...limits.maximum };
  if (Object.keys(metrics).length !== Object.keys(keys).length) throw new Error();
  for (const [key, bound] of Object.entries(keys)) {
    const value = metrics[key];
    if (!Number.isFinite(value) || value < 0 || (key === "customers" && !Number.isSafeInteger(value))) {
      throw new Error();
    }
    if (Object.hasOwn(limits.minimum, key) ? value < bound : value > bound) fail("Load budget missed: " + key);
  }
  retain("load-metrics", metrics);
}

for (const suite of selected) {
  if (!Object.hasOwn(folders, suite)) throw new Error("Invalid suite");
  const step = process.env[suite.toUpperCase() + "_OUTCOME"];
  const counts = { step, passed: 0, failed: 0, skipped: 0 };
  summary.suites[suite] = counts;
  if (step !== "success") fail(suite + ": test step did not succeed");
  try {
    checkReport(suite, json(join(temp, suite + ".json")), counts);
  } catch {
    fail(suite + ": missing or invalid report");
  }
  if (suite === "load") {
    try {
      checkLoad();
    } catch {
      fail("Missing or invalid load metrics");
    }
  }
}
retain("summary", summary);
