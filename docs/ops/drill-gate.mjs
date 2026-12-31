// Run without provider credentials. Never log reporter messages, test names or evidence values.
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import manifest from "./drill-manifest.json" with { type: "json" };
import skips from "./allowed-skips.json" with { type: "json" };
import limits from "./load-thresholds.json" with { type: "json" };

const { RUNNER_TEMP: temp, SUITE } = process.env;
const folders = { live: "tests/storage/live/", chaos: "tests/chaos/", load: "tests/load/" };
const selected = SUITE === "all" ? Object.keys(folders) : [SUITE];
const results = join(temp, "results");
mkdirSync(results);
const summary = {
  success: true,
  commit_sha: process.env.GITHUB_SHA,
  suite_requested: SUITE,
  known_failures: { count: 0, names: [] },
  suites: {},
};
if (!/^[0-9a-f]{40}$/.test(summary.commit_sha)) fail("Missing or invalid commit SHA");
if (selected.includes("load")) {
  summary.scope = limits.scope;
  summary.launch_load_target_proven = false;
}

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
  const expected = new Set(Object.keys(manifest).filter(path => path.startsWith(folders[suite])));
  const { files } = json(join(temp, suite + "-failures.json"));
  const byFile = new Map(files.map(file => [file.file, file]));
  if (byFile.size !== files.length) throw new Error();
  let reportedPasses = 0;
  for (const file of report.testResults) {
    const path = relative(process.cwd(), file.name);
    if (!path.startsWith(folders[suite]) || !/^[\w./-]+$/.test(path)) throw new Error();
    const metadata = byFile.get(file.name);
    if (!byFile.delete(file.name) || metadata.count !== file.assertionResults.length) throw new Error();
    const failures = new Map(metadata.failures.map(item => [item.index, item.name]));
    if (failures.size !== metadata.failures.length) throw new Error();
    if (file.status === "failed") fail(path + " failed");
    const allowed = new Set(skips[path]);
    let passed = 0;
    for (const [index, test] of file.assertionResults.entries()) {
      const label = path + " test #" + (index + 1);
      const known = failures.get(index);
      if (failures.delete(index)) {
        if (typeof known !== "string" || known !== [...test.ancestorTitles, test.title].join(" > ")) throw new Error();
        summary.known_failures.names.push(known);
        summary.known_failures.count++;
        fail(label + " marked as expected failure");
      }
      if (test.status === "passed") {
        reportedPasses++;
        if (known === undefined) {
          passed++;
          counts.passed++;
        }
      } else if (["skipped", "pending", "todo"].includes(test.status)) {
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
    if (failures.size) throw new Error();
    if (suite === "live") continue;
    // The harness also ships regression tests. Check them above, but never
    // let their passes satisfy a drill or the customer day.
    if (path === "tests/load/findings.test.ts") continue;
    if (!expected.delete(path)) {
      fail(path + " unexpected or duplicate drill");
      continue;
    }
    if (passed < manifest[path].min_passed) fail(path + " below minimum passing tests");
    if (suite !== "chaos") continue;
    const name = path.slice(folders.chaos.length, -".test.ts".length);
    try {
      const evidence = json(join(temp, "evidence", name + ".json"));
      if (evidence.drill !== name) throw new Error();
      retain(name, evidence);
    } catch {
      fail(path + " missing or invalid evidence");
    }
  }
  if (byFile.size) throw new Error();
  for (const path of expected) fail("Missing " + path);
  if (!reportedPasses && !counts.failed) fail(suite + ": no tests found (or all skipped)");
  if (report.success !== true || report.numFailedTestSuites !== 0 ||
      reportedPasses !== report.numPassedTests || counts.failed !== report.numFailedTests ||
      counts.skipped !== report.numPendingTests + report.numTodoTests ||
      reportedPasses + counts.skipped + counts.failed !== report.numTotalTests) {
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
  const counts = { mode: suite === "live" ? "live" : "simulated", step, passed: 0, failed: 0, skipped: 0 };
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
