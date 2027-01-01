// Run without provider credentials. Never log reporter messages, test names or evidence values.
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { providerEvidence } from "./provider-evidence.mjs";
import manifest from "./drill-manifest.json" with { type: "json" };
import skips from "./allowed-skips.json" with { type: "json" };
import limits from "./load-thresholds.json" with { type: "json" };
import ledgerLimits from "./ledger-thresholds.json" with { type: "json" };

const { RUNNER_TEMP: temp, SUITE } = process.env;
const folders = { live: "tests/storage/live/", chaos: "tests/chaos/", load: "tests/load/" };
const selected = SUITE === "all" ? Object.keys(folders) : [SUITE];
const results = join(temp, "results");
mkdirSync(results);
const summary = {
  success: true,
  ref: process.env.GITHUB_REF,
  commit_sha: process.env.GITHUB_SHA,
  suite_requested: SUITE,
  known_failures: { count: 0, names: [] },
  retried: { count: 0, names: [] },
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

function indexedTests(items) {
  const byIndex = new Map(items.map(item => [item.index, item.name]));
  if (byIndex.size !== items.length) throw new Error();
  return byIndex;
}

function checkReport(suite, report, counts) {
  const expected = new Set(Object.keys(manifest).filter(path => path.startsWith(folders[suite])));
  const { files, unhandled_errors, staging, staging_error } = json(join(temp, suite + "-failures.json"));
  if (staging !== true) {
    const reasons = new Map([
      ["node", "NODE_OPTIONS, Node arguments or diff"], ["shell", "npm_config_script_shell"],
      ["reporters", "reporters"], ["pool", "pool, isolation or single worker"], ["project", "project settings"],
    ]);
    const reason = reasons.get(staging_error);
    fail(suite + ": RAPT_LIVE_STAGING must be 1 without configuration overrides" + (reason ? " (" + reason + ")" : ""));
  }
  if (!Number.isSafeInteger(unhandled_errors) || unhandled_errors < 0) throw new Error();
  counts.unhandled_errors = unhandled_errors;
  if (unhandled_errors) fail(suite + ": unhandled error");
  const byFile = new Map(files.map(file => [file.file, file]));
  if (byFile.size !== files.length) throw new Error();
  let reportedPasses = 0;
  for (const file of report.testResults) {
    const path = relative(process.cwd(), file.name);
    if (!path.startsWith(folders[suite]) || !/^[\w./-]+$/.test(path)) throw new Error();
    const metadata = byFile.get(file.name);
    if (!byFile.delete(file.name) || metadata.count !== file.assertionResults.length) throw new Error();
    const failures = indexedTests(metadata.failures);
    const retried = indexedTests(metadata.retried);
    if (file.status === "failed") fail(path + " failed");
    const allowed = new Set(skips[path]);
    let passed = 0;
    for (const [index, test] of file.assertionResults.entries()) {
      const label = path + " test #" + (index + 1);
      const flagged = failures.has(index) || retried.has(index);
      for (const [items, tally, reason] of [
        [failures, summary.known_failures, "marked as expected failure"],
        [retried, summary.retried, "retried"],
      ]) {
        const name = items.get(index);
        if (!items.delete(index)) continue;
        if (typeof name !== "string" || name !== [...test.ancestorTitles, test.title].join(" > ")) throw new Error();
        tally.names.push(name);
        tally.count++;
        fail(label + " " + reason);
      }
      if (test.status === "passed") {
        reportedPasses++;
        if (!flagged) {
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
    if (failures.size || retried.size) throw new Error();
    if (!expected.delete(path)) {
      fail(path + " unexpected or duplicate drill");
      continue;
    }
    const required = manifest[path].expected_passed;
    if (passed !== required) fail(path + " expected " + required + " passes, got " + passed);
    if (suite !== "chaos") continue;
    const name = path.slice(folders.chaos.length, -".test.ts".length);
    try {
      const evidence = json(join(temp, "evidence", name + ".json"));
      if (evidence.drill !== name) throw new Error();
      if (evidence.unresolved_guarantees !== 0) fail(path + " unresolved_guarantees must be numeric zero");
      if (name === "drill-08-deletion-active-worker") {
        const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_SHA } = process.env;
        if (!/^[1-9]\d*$/.test(GITHUB_RUN_ID) || !/^[1-9]\d*$/.test(GITHUB_RUN_ATTEMPT) ||
            evidence.run_id !== GITHUB_RUN_ID || evidence.attempt !== GITHUB_RUN_ATTEMPT ||
            evidence.commit_sha !== GITHUB_SHA || evidence.private_races !== 7 ||
            evidence.status !== "simulated_checks_passed" || evidence.tests?.passed !== required ||
            evidence.tests.failed !== 0 || evidence.tests.not_run !== 0) throw new Error();
      }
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

function checkMetrics(name, limits, counted, least = 0) {
  const metrics = json(join(temp, name + ".json"));
  const keys = { ...limits.minimum, ...limits.maximum };
  if (Object.keys(metrics).length !== Object.keys(keys).length) throw new Error();
  for (const [key, bound] of Object.entries(keys)) {
    const value = metrics[key];
    if (!Number.isFinite(value) || value < least || (counted.includes(key) && !Number.isSafeInteger(value))) {
      throw new Error();
    }
    if (Object.hasOwn(limits.minimum, key) ? value < bound : value > bound) fail((name === "load-metrics" ? "Load" : "Ledger") + " budget missed: " + key);
  }
  retain(name, metrics);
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
    fail(suite + ": missing or invalid report. See docs/ops/STAGING-DRILLS.md");
  }
  if (suite === "load") {
    try {
      checkMetrics("load-metrics", limits, ["customers"]);
    } catch {
      fail("Missing or invalid load metrics");
    }
  }
  if (suite === "live") {
    try {
      // Whole milliseconds, rounded up: a zero was never measured.
      checkMetrics("ledger-metrics", ledgerLimits, Object.keys({ ...ledgerLimits.minimum, ...ledgerLimits.maximum }), 1);
    } catch {
      fail("Missing or invalid ledger metrics");
    }
  }
}
if (SUITE === "all") {
  summary.provider_proofs = providerEvidence(temp, process.env, retain);
  if (summary.provider_proofs.issues.length) fail("Incomplete provider evidence. See summary.json");
}
summary.deployment_gate = SUITE === "all" && summary.ref === "refs/heads/main" && summary.success;
retain("summary", summary);
console.log("deployment_gate: " + summary.deployment_gate);
