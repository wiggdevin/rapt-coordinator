import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const vitest = resolve("node_modules/vitest/vitest.mjs");
const gate = resolve("docs/ops/drill-gate.mjs");
const reporter = resolve("docs/ops/known-failures.mjs");
const manifest: Record<string, { expected_passed: number }> = JSON.parse(readFileSync("docs/ops/drill-manifest.json", "utf8"));
const drills = Object.keys(manifest).filter(file => file.startsWith("tests/chaos/"));
const sha = "a".repeat(40);
const ledger = JSON.parse(readFileSync("docs/ops/ledger-thresholds.json", "utf8"));
const ledgerMetrics = (changed: object = {}) =>
  writeFileSync(join(cwd, "ledger-metrics.json"), JSON.stringify({ ...ledger.minimum, ...ledger.maximum, ...changed }));
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(resolve("node_modules/.gate-"));
  for (const folder of ["tests/chaos", "tests/load", "tests/storage/live", "evidence"]) mkdirSync(join(cwd, folder), { recursive: true });
  ledgerMetrics();
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

// Keep the worker responsive to Vitest's task updates during nested test runs.
async function report(suite: string, staging: string | null = "1", options: string[] = [],
  { nodeOptions = process.env.NODE_OPTIONS, nodeArgs = [], npm = false, npmOptions }: {
    nodeOptions?: string; nodeArgs?: string[]; npm?: boolean; npmOptions?: string;
  } = {}) {
  const folder = suite === "live" ? "storage/live" : suite;
  if (npm) writeFileSync(join(cwd, "package.json"), readFileSync("package.json"));
  const command = npm ? ["run", "test:" + suite, "--"] : [...nodeArgs, vitest, "run", "tests/" + folder + "/", "--passWithNoTests"];
  const child = spawn(npm ? "npm" : process.execPath, [...command,
    "--expect.requireAssertions", "--reporter=json", "--reporter=" + reporter, "--outputFile.json=" + suite + ".json",
    "--maxWorkers=2", "--minWorkers=1", ...options], {
    cwd, stdio: "ignore",
    env: {
      PATH: process.env.PATH, RUNNER_TEMP: cwd, GITHUB_SHA: sha, RAPT_FAILURES_FILE: join(cwd, suite + "-failures.json"),
      RAPT_LIVE_STAGING: staging ?? undefined, NODE_OPTIONS: nodeOptions, npm_config_node_options: npmOptions,
    },
  });
  await once(child, "close");
  return child.exitCode;
}
const providers: Record<string, {providers: string[]; checks: string[]}> =
  JSON.parse(readFileSync("docs/ops/provider-manifest.json", "utf8"));
const adapters: Record<string, string> = {
  logA: "r2", witnessB: "b2", postgres: "postgres-disposable", vercel: "vercel", print: "prodigi-sandbox", edge: "edge-delivery", media: "r2-media", edgeStorage: "r2-edge",
};
const evidenceEnv = {
  GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: sha, PROVIDERS_OUTCOME: "success",
};
let digest: string;
function fixtures(omit?: string, fault?: string) {
  const dir = join(cwd, "provider-proofs");
  mkdirSync(dir);
  const proofs = Object.keys(providers).filter(name => name !== omit).sort().map(drill => {
    const { providers: names, checks } = providers[drill]!;
    const proof = {
      drill, run_id: "123", attempt: "2", commit_sha: sha,
      adapters: Object.fromEntries(names.map(name => [name, adapters[name]])),
      requests: Object.fromEntries(names.map(name => [name, 1])),
      checks: Object.fromEntries(checks.map(name => [name, true])),
      started_at: new Date(Date.now() - 60_000).toISOString(), ended_at: new Date().toISOString(),
    };
    if (drill === "drill-08-deletion-active-worker") {
      if (fault === "simulated print") proof.adapters.print = "simulated";
      if (fault === "other provider run") proof.run_id = "456";
      if (fault === "missing receipt") delete proof.checks.receipt_provisional_while_vendor_outstanding;
    }
    writeFileSync(join(dir, drill + ".json"), JSON.stringify(proof));
    return proof;
  });
  digest = createHash("sha256").update(JSON.stringify(proofs)).digest("hex");
  return { dir, proof: proofs[1]! };
}

it("requires provider coverage for the ten exact chaos drills", () => {
  expect(providers).toEqual({
    "drill-01-vercel-settlement": {
      "providers": ["logA", "witnessB", "vercel"],
      "checks": ["alias_settled", "conflict_frozen", "invalid_token_refused"]
    },
    "drill-02-wal-takeover-crash": {
      "providers": ["logA", "witnessB"],
      "checks": ["takeover_epoch_witnessed", "stale_writer_refused", "decision_recovered_once", "commit_witnessed"]
    },
    "drill-03-concurrent-withdraw": {
      "providers": ["logA", "witnessB", "postgres"],
      "checks": ["withdrawal_wins", "primary_restricted"]
    },
    "drill-04-ops-offline-litmus": {
      "providers": ["logA", "witnessB", "vercel"],
      "checks": ["offline_rollback", "incompatible_shell_refused"]
    },
    "drill-05-primary-destruction-baseline": {
      "providers": ["logA", "witnessB", "postgres"],
      "checks": ["signed_baseline_restored", "suffix_replayed", "withdrawals_retained", "primary_rebuilt_after_loss", "active_cards_resolve"]
    },
    "drill-06-aborted-reinstatement": {
      "providers": ["logA", "witnessB"],
      "checks": ["abort_retained", "withdrawn_after_witness_advance"]
    },
    "drill-07-truncated-log-fail-closed": {
      "providers": ["logA", "witnessB"],
      "checks": ["witness_ahead", "recovery_blocked", "grant_blocked"]
    },
    "drill-08-deletion-active-worker": {
      "providers": ["logA", "witnessB", "postgres", "print"],
      "checks": ["worker_fenced", "delete_restriction_witnessed", "objects_and_versions_absent", "receipt_provisional_while_vendor_outstanding"]
    },
    "drill-09-agent-isolation-negative": {
      "providers": ["logA", "witnessB", "vercel", "media", "edgeStorage"],
      "checks": ["agent_denied_log_a", "agent_denied_witness_b", "agent_denied_vercel", "agent_denied_media", "agent_denied_edge", "authorized_controls_passed", "evidence_redacted"]
    },
    "drill-10-scan-matrix-dr-restore": {
      "providers": ["logA", "witnessB", "postgres", "edge"],
      "checks": ["restored_restrictions_enforced", "allowed_scan_resolves"]
    }
  });
  expect(Object.keys(providers).sort()).toEqual(drills.map(file => file.split("/").pop()!.split(".")[0]).sort());
  for (const { providers: names, checks } of Object.values(providers)) {
    expect(names).toEqual(expect.arrayContaining(["logA", "witnessB"]));
    expect(checks.length).toBeGreaterThan(0);
  }
});
it.each([
  ["run", "invalid run_id"], ["attempt", "invalid attempt"], ["commit", "invalid commit"],
  ["extra", "unexpected or repeated"], ["repeat", "invalid schema or drill"], ["duplicate key", "invalid proof file"],
  ["zero", "logA requests"], ["string", "witnessB requests"], ["fraction", "logA requests"],
  ["missing count", "logA requests"], ["fake", "logA adapter"], ["failed", "commit_witnessed"],
  ["omitted", "decision_recovered_once"], ["private", "invalid schema"], ["time", "invalid interval"],
  ["extra adapter", "invalid provider or check set"], ["extra request", "invalid provider or check set"],
  ["extra check", "invalid provider or check set"], ["truthy", "commit_witnessed"],
  ["number", "commit_witnessed"], ["timestamp", "invalid interval"], ["old", "invalid interval"],
  ["future", "invalid interval"], ["symlink", "invalid proof file"], ["oversize", "invalid proof file"],
  ["skipped step", "step did not succeed"], ["backfill", "digest mismatch"],
])("rejects provider evidence with %s", async (scenario, reason) => {
  const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
  const { dir, proof } = fixtures();
  const name = proof.drill;
  const env = { ...evidenceEnv, PROVIDER_DIGEST: digest };
  switch (scenario) {
    case "run": proof.run_id = "456"; break;
    case "attempt": proof.attempt = "1"; break;
    case "commit": proof.commit_sha = "b".repeat(40); break;
    case "extra": writeFileSync(join(dir, "private message.json"), JSON.stringify(proof)); break;
    case "repeat": proof.drill = Object.keys(providers)[0]!; break;
    case "zero": proof.requests.logA = 0; break;
    case "string": Object.assign(proof.requests, { witnessB: "1" }); break;
    case "fraction": proof.requests.logA = 1.1; break;
    case "missing count": delete proof.requests.logA; break;
    case "fake": proof.adapters.logA = "simulated"; break;
    case "failed": proof.checks.commit_witnessed = false; break;
    case "omitted": delete proof.checks.decision_recovered_once; break;
    case "private": Object.assign(proof, { host: "private message" }); break;
    case "time": proof.started_at = new Date(Date.now() + 1000).toISOString(); break;
    case "old": proof.started_at = new Date(Date.now() - 6 * 3_600_000 - 1).toISOString(); break;
    case "future": proof.ended_at = new Date(Date.now() + 61_000).toISOString(); break;
    case "timestamp": proof.started_at = proof.started_at.replace("Z", "+00:00"); break;
    case "extra adapter": proof.adapters.unexpected = "fake"; break;
    case "extra request": proof.requests.unexpected = 1; break;
    case "extra check": proof.checks.unexpected = true; break;
    case "truthy": Object.assign(proof.checks, { commit_witnessed: "true" }); break;
    case "number": Object.assign(proof.checks, { commit_witnessed: 1 }); break;
    case "oversize": proof.run_id = "1".repeat(16385 - JSON.stringify(proof).length + proof.run_id.length); break;
    case "skipped step": env.PROVIDERS_OUTCOME = "skipped"; break;
    case "backfill": proof.requests.logA = 2; break;
  }
  const raw = JSON.stringify(proof);
  writeFileSync(join(dir, name + ".json"), scenario === "duplicate key" ? raw.replace("{", '{"attempt":"1",') : raw);
  if (scenario === "symlink") {
    const path = join(dir, name + ".json");
    const target = join(cwd, "copy.json");
    writeFileSync(target, raw);
    rmSync(path);
    symlinkSync(target, path);
  }
  const retain = vi.fn();
  const result = providerEvidence(cwd, env, retain);
  expect(result.issues).toContainEqual(expect.objectContaining({ reason: expect.stringContaining(reason) }));
  expect(result.accepted).toEqual([]);
  expect(retain).not.toHaveBeenCalled();
  expect(JSON.stringify([result, retain.mock.calls])).not.toContain("private message");
});

it.each([
  [8, "print", "r2-media"], [9, "media", "prodigi-sandbox"],
  [9, "edgeStorage", "edge-delivery"], [10, "edge", "r2-edge"],
] as const)("rejects a substituted adapter for drill %i %s even with a matching digest", async (number, key, adapter) => {
  const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
  const { dir } = fixtures();
  const proofs = readdirSync(dir).sort().map(file => JSON.parse(readFileSync(join(dir, file), "utf8")));
  const proof = proofs[number - 1]!;
  proof.adapters[key] = adapter;
  writeFileSync(join(dir, proof.drill + ".json"), JSON.stringify(proof));
  const hash = createHash("sha256").update(JSON.stringify(proofs)).digest("hex");
  const result = providerEvidence(cwd, { ...evidenceEnv, PROVIDER_DIGEST: hash }, vi.fn());
  expect(result.issues).toEqual([{ drill: proof.drill, reason: key + " adapter" }]);
  expect(result.accepted).toEqual([]);
});

it("reports a blocking issue and excludes a proof when retention throws", async () => {
  const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
  const { proof } = fixtures();
  const result = providerEvidence(cwd, { ...evidenceEnv, PROVIDER_DIGEST: digest }, (name: string) => {
    if (name === proof.drill + "-provider") throw new Error("private message");
  });
  expect(result.issues).toEqual([{ drill: proof.drill, reason: "could not retain proof" }]);
  expect(result.accepted).toEqual(Object.keys(providers).sort().filter(drill => drill !== proof.drill));
});

it("refuses to follow a symlink to a directory of valid provider proofs", async () => {
  const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
  const { dir } = fixtures();
  const target = join(cwd, "actual-proofs");
  renameSync(dir, target);
  symlinkSync(target, dir, "dir");
  const retain = vi.fn();
  const result = providerEvidence(cwd, { ...evidenceEnv, PROVIDER_DIGEST: digest }, retain);
  for (const drill of Object.keys(providers)) {
    expect(result.issues).toContainEqual({ drill, reason: "missing proof" });
  }
  expect(result.accepted).toEqual([]);
  expect(retain).not.toHaveBeenCalled();
});

it("allows the exact six-hour and one-minute timestamp boundaries in a partial set", async () => {
  const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
  const { dir, proof } = fixtures();
  const now = Date.now();
  proof.started_at = new Date(now - 6 * 3_600_000).toISOString();
  proof.ended_at = new Date(now + 60_000).toISOString();
  for (const name of Object.keys(providers)) rmSync(join(dir, name + ".json"));
  writeFileSync(join(dir, proof.drill + ".json"), JSON.stringify(proof));
  const env = { ...evidenceEnv, PROVIDER_DIGEST: createHash("sha256").update(JSON.stringify([proof])).digest("hex") };
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const retain = vi.fn();
    const result = providerEvidence(cwd, env, retain);
    expect(result.accepted).toEqual([proof.drill]);
    expect(retain).toHaveBeenCalledWith(proof.drill + "-provider", proof);
    expect(result.issues).toHaveLength(9);
  } finally { clock.mockRestore(); }
});

function check(suite: string, success: boolean, step = "success", ref = "refs/heads/main", commit = sha) {
  const result = spawnSync(process.execPath, [gate], {
    cwd, encoding: "utf8",
    env: {
      PATH: process.env.PATH, RUNNER_TEMP: cwd, SUITE: suite, GITHUB_REF: ref, GITHUB_SHA: commit,
      GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", PROVIDERS_OUTCOME: "success", PROVIDER_DIGEST: digest,
      LIVE_OUTCOME: step, CHAOS_OUTCOME: step, LOAD_OUTCOME: step,
    },
  });
  expect(result.status, result.stderr).toBe(success ? 0 : 1);
  const summary = JSON.parse(readFileSync(join(cwd, "results/summary.json"), "utf8"));
  expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("deployment_gate: " + summary.deployment_gate);
  expect(summary.success).toBe(success);
  expect(summary.suite_requested).toBe(suite);
  expect(summary.commit_sha).toBe(commit);
  expect(summary.ref).toBe(ref);
  expect(summary.deployment_gate).toBe(success && suite === "all" && ref === "refs/heads/main");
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
function live(omit?: string, extra = "") {
  for (const [file, count] of [["staging", 2], ["cards", 1]] as const) {
    if (file !== omit) writeFileSync(join(cwd, `tests/storage/live/${file}.test.ts`), header + pass.repeat(count) + extra);
  }
}
function drill(file: string, body = pass.repeat(manifest[file]!.expected_passed)) {
  const name = file.slice("tests/chaos/".length, -".test.ts".length);
  writeFileSync(join(cwd, file), header + body);
  const deletion = name === "drill-08-deletion-active-worker" ? {
    run_id: "123", attempt: "2", commit_sha: sha, private_races: 7, status: "simulated_checks_passed",
    tests: { passed: 25, failed: 0, not_run: 0 },
  } : {};
  writeFileSync(join(cwd, "evidence", name + ".json"), JSON.stringify({ drill: name, unresolved_guarantees: 0, ...deletion }));
}

it.each(["plain", "setupFiles", "globalSetup", "project count", "non-root", "root config", "project config", "env",
  "start override", "end override", "script shell", "custom pool"])(
  "checks each reporter condition — %s", async kind => {
    const Reporter = (await import(/* @vite-ignore */ reporter)).default;
    const project = {
      isRootProject: () => kind !== "non-root",
      vite: { config: { configFile: kind === "project config" } },
      config: {
        pool: kind === "custom pool" ? "./pool.mjs" : "forks", isolate: true,
        environment: "node", setupFiles: kind === "setupFiles" ? ["setup"] : [],
        globalSetup: kind === "globalSetup" ? ["global"] : [],
        env: kind === "env" ? { RAPT_LIVE_STAGING: "1" } : {},
      },
    };
    const instance = new Reporter();
    // Only the test worker has Vitest's own arguments. The reporter runs in the parent.
    const workerArgs = process.execArgv;
    const output = join(cwd, "live-failures.json");
    try {
      process.execArgv = [];
      vi.stubEnv("RAPT_FAILURES_FILE", output);
      vi.stubEnv("RAPT_LIVE_STAGING", "1");
      if (kind === "script shell") vi.stubEnv("npm_config_script_shell", "fixture");
      const config = { reporters: [["json"], [reporter]], diff: kind === "start override" };
      instance.onInit({
        config, vite: { config: { configFile: kind === "root config" } },
        projects: kind === "project count" ? [project, project] : [project],
      });
      config.diff = kind === "end override";
      instance.onTestRunEnd([], []);
    } finally {
      process.execArgv = workerArgs;
      vi.unstubAllEnvs();
    }
    expect(JSON.parse(readFileSync(output, "utf8")).staging).toBe(kind === "plain");
  },
);

it.each(["config", "projects"])("rejects a vitest.%s override seen only by workers", async kind => {
  const config = { test: { env: { RAPT_LIVE_STAGING: "0" } } };
  writeFileSync(join(cwd, "vitest." + kind + ".mjs"), "export default " + JSON.stringify(kind === "projects" ? [config] : config));
  writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header +
    'it("sees override", () => expect(process.env.RAPT_LIVE_STAGING).toBe("0"));');
  expect(await report("live")).toBe(0);
  expect(check("live", false).stderr).toContain("RAPT_LIVE_STAGING");
}, 15000);

it.each(["--require", "--import", ".npmrc", "npm_config_node_options", "execArgv", "diff"])(
  "rejects worker preloads via %s even when Vitest passes", async kind => {
    const preload = "./preload.cjs";
    writeFileSync(join(cwd, preload), 'if (process.send) process.env.RAPT_LIVE_STAGING = "0";\nmodule.exports = {};');
    const npm = kind === ".npmrc" || kind === "npm_config_node_options";
    if (kind === ".npmrc") writeFileSync(join(cwd, kind), "node-options=--require=" + preload);
    const options = kind === "diff" ? ["--diff=" + preload] : [];
    const nodeOptions = kind.startsWith("--") ? kind + "=" + preload : undefined;
    const nodeArgs = kind === "execArgv" ? ["--require=" + preload] : [];
    const npmOptions = kind === "npm_config_node_options" ? "--require=" + preload : undefined;
    const worker = kind === "execArgv" ? pass : 'it("worker flag", () => expect(process.env.RAPT_LIVE_STAGING).toBe("0"));';
    writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header + worker);
    expect(await report("live", "1", options, { npm, nodeOptions, nodeArgs, npmOptions })).toBe(0);
    expect(JSON.parse(readFileSync(join(cwd, "live-failures.json"), "utf8")).staging).toBe(false);
    expect(check("live", false).stderr).toContain("NODE_OPTIONS");
  }, 15000,
);

it.each(["--reporter=dot", "--poolOptions.forks.singleFork", "--poolOptions.forks.isolate=false", "--no-isolate"])(
  "rejects a passing suite using %s", async option => {
    writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header + pass);
    expect(await report("live", "1", [option])).toBe(0);
    expect(check("live", false).stderr).toContain(option === "--reporter=dot" ? "reporters" : "pool");
  }, 15000,
);

it.each(["config", "projects", "workspace", "bare workspace", "forks", "threads", "environment", "config only"])(
  "records staging false for %s worker configuration", async kind => {
    const override = 'process.env.RAPT_LIVE_STAGING = "0";';
    const options: string[] = [];
    writeFileSync(join(cwd, "setup.mjs"), override);
    if (kind === "forks" || kind === "threads") {
      const argv = "--poolOptions." + kind + ".execArgv=";
      options.push("--pool=" + kind, argv + "--import", argv + "./setup.mjs");
    } else if (kind === "environment") {
      writeFileSync(join(cwd, "environment.mjs"), `
        export default { name: "custom", transformMode: "ssr", setup() {
          ${override}
          return { teardown() {} };
        } };`);
      options.push("--environment=./environment.mjs");
    } else if (kind === "bare workspace") {
      writeFileSync(join(cwd, "vitest.workspace.mjs"), "export default [{ test: {} }];");
    } else if (kind === "config only") {
      writeFileSync(join(cwd, "vitest.config.mjs"), "export default {};");
    } else {
      const project = { test: { setupFiles: ["./setup.mjs"] } };
      const config = kind === "config" ? project : [project];
      writeFileSync(join(cwd, "vitest." + kind + ".mjs"), "export default " + JSON.stringify(config));
    }
    const expected = kind === "config only" || kind === "bare workspace" ? "1" : "0";
    writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header +
      `it("worker flag", () => expect(process.env.RAPT_LIVE_STAGING).toBe("${expected}"));`);
    expect(await report("live", "1", options)).toBe(0);
    const metadata = JSON.parse(readFileSync(join(cwd, "live-failures.json"), "utf8"));
    expect(metadata.staging).toBe(false);
    expect(check("live", false).stderr).toContain("RAPT_LIVE_STAGING");
  }, 15000,
);

for (const suite of ["chaos", "live"]) {
  it.each([["missing", null], ["0", "0"], ["padded", " 1"]] as const)(suite + " red when flag is %s", async (_, flag) => {
    if (suite === "chaos") {
      for (const file of drills) drill(file);
    } else {
      writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header + pass);
    }
    expect(await report(suite, flag)).toBe(0);
    expect(check(suite, false).stderr).toContain(suite + ": RAPT_LIVE_STAGING must be 1 without configuration overrides");
  }, 30000);
}

it.each([["missing", undefined], ["string", "true"]] as const)("chaos red when recorded value is %s", async (_, staging) => {
  for (const file of drills) drill(file);
  expect(await report("chaos")).toBe(0);
  const file = join(cwd, "chaos-failures.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), staging }));
  expect(check("chaos", false).stderr).toContain("chaos: RAPT_LIVE_STAGING must be 1 without configuration overrides");
}, 30000);

it.each([
  ["empty", 0, "no tests found"],
  ["all skipped", 0, "no tests found"],
  ["one pass nine skipped", 1, "test #2 unexpected skip"],
  ["one pass nine todo", 1, "test #2 unexpected skip"],
  ["missing drill", 9, "Missing tests/chaos/drill-10"],
  ["complete", 10, ""],
] as const)("gates a real Vitest report — %s", async (scenario, passed, diagnostic) => {
  for (const file of drills.slice(0, passed)) drill(file);
  if (scenario.includes("skipped") || scenario.includes("todo")) {
    const skip = scenario.includes("todo") ? 'it.todo("private message");\n' : pass.replace("it(", "it.skip(");
    drill(drills[0]!, pass.repeat(passed) + skip.repeat(10 - passed));
  }
  expect(await report("chaos")).toBe(0);
  expect(check("chaos", !diagnostic).stderr).toContain(diagnostic);
}, 30000);

it.each(["allow-listed burst", "over budget", "test step failed", "missing metrics", "unexpected skip", "no assertions",
  "missing findings", "short findings", "extra findings", "short customer day", "extra customer day",
  "extra load file", "duplicate skip", "negative metric", "extra metric"])(
  "gates real load results — %s", async scenario => {
    if (scenario !== "missing findings") {
      const findings = scenario === "short findings" ? 5 : scenario === "extra findings" ? 7 : 6;
      writeFileSync(join(cwd, "tests/load/findings.test.ts"), header + pass.repeat(findings));
    }
    if (scenario === "extra load file") writeFileSync(join(cwd, "tests/load/extra.test.ts"), header + pass);
    const body = scenario === "no assertions" ? 'it("private message", () => {});' : pass;
    const burst = scenario === "unexpected skip" ? "5001" : "5000";
    const day = scenario === "short customer day" ? 4 : scenario === "extra customer day" ? 6 : 5;
    writeFileSync(join(cwd, "tests/load/load-1k.test.ts"), header + body + pass.repeat(day - 1) + `
      describe.skip("load: burst (LOAD_BURST=1)", () => {
        it("${burst} customers keep every invariant", () => {});
        it("${scenario === "duplicate skip" ? 5000 : 10000} customers keep every invariant", () => {});
      });`);
    const metrics = {
      customers: 1000, synthetic_orders_per_hour: 42, invariant_violations: 0, duplicate_vendor_orders: 0,
      lost_acknowledged_writes: 0, withdrawal_resurrections: 0, grant_p95_ms: scenario === "over budget" ? 5001 : 5000,
      restriction_p95_ms: scenario === "negative metric" ? -1 : 1, print_submit_p95_ms: 1, entitlement_check_p95_ms: 1,
      ...(scenario === "extra metric" ? { extra: 0 } : {}),
    };
    if (scenario !== "missing metrics") writeFileSync(join(cwd, "load-metrics.json"), JSON.stringify(metrics));
    const status = await report("load");
    expect(status).toBe(scenario === "no assertions" ? 1 : 0);
    const failed = status !== 0 || scenario === "test step failed";
    const { stderr: output } = check("load", scenario === "allow-listed burst", failed ? "failure" : "success");
    if (scenario.endsWith("findings") && scenario !== "missing findings") expect(output).toContain("expected 6 passes");
    if (scenario.endsWith("customer day")) expect(output).toContain("expected 5 passes");
    if (scenario === "over budget") expect(output).toContain("grant_p95_ms");
    if (scenario === "no assertions") expect(output).toContain("load-1k.test.ts test #1 failed");
  }, 15000,
);

it.each<[string, object | null, string]>([
  ["at the limits", {}, ""],
  ["missing", null, "Missing or invalid ledger metrics"],
  ["a slow card", { card_max_ms: 10_001 }, "Ledger budget missed: card_max_ms"],
  ["too few cards", { cards: 39 }, "Ledger budget missed: cards"],
  ["half a record", { records: 84.5 }, "Missing or invalid ledger metrics"],
  ["a slow batch", { batch_ms: 10_001 }, "Ledger budget missed: batch_ms"],
  ["a time never measured", { withdrawal_ms: 0 }, "Missing or invalid ledger metrics"],
  ["a negative time", { start_ms: -1 }, "Missing or invalid ledger metrics"],
  ["a text", { start_ms: "private message" }, "Missing or invalid ledger metrics"],
  ["an extra number", { extra: 0 }, "Missing or invalid ledger metrics"],
])("requires the ledger's numbers from live storage — %s", async (_, changed, diagnostic) => {
  live();
  if (changed) ledgerMetrics(changed);
  else rmSync(join(cwd, "ledger-metrics.json"));
  expect(await report("live")).toBe(0);
  expect(check("live", !diagnostic).stderr).toContain(diagnostic);
  const kept = readdirSync(join(cwd, "results")).includes("ledger-metrics.json");
  expect(kept).toBe(!diagnostic.startsWith("Missing"));
}, 30000);

it.each([
  ["no storage tests", "staging", "", "Missing tests/storage/live/staging.test.ts"],
  ["no card test", "cards", "", "Missing tests/storage/live/cards.test.ts"],
  ["a test too many", undefined, pass, "tests/storage/live/cards.test.ts expected 1 passes, got 2"],
])("requires every live storage test — %s", async (_, omit, extra, diagnostic) => {
  live(omit, extra);
  expect(await report("live")).toBe(0);
  expect(check("live", false).stderr).toContain(diagnostic);
}, 30000);

it.each(["only expected failures", "empty expected failure", "extra expected failure"])(
  "never credits known defects — %s", async scenario => {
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
      drill(file, pass.repeat(manifest[file]!.expected_passed) + fails);
    }
    expect(await report("chaos")).toBe(0);
    const { summary, stderr } = check("chaos", false);
    const only = scenario === "only expected failures";
    expect(summary.known_failures.count).toBe(only ? 10 : 1);
    expect(summary.known_failures.names).toEqual(only ? Array(10).fill("outer > private message") : ["x"]);
    expect(summary.suites.chaos.passed).toBe(only ? 0 : 343);
    expect(stderr).toContain("marked as expected failure");
  }, 30000,
);

it.each(["substitute", "duplicate number", "short", "extra", "unregistered", "wrong evidence", "missing reporter", "missing evidence"])(
  "enforces the exact harness and pass counts — %s", async scenario => {
    for (const file of drills) drill(file);
    const seven = drills[6]!;
    if (scenario === "substitute") rmSync(join(cwd, seven));
    if (scenario === "duplicate number" || scenario === "substitute") drill("tests/chaos/drill-07-anything.test.ts", pass);
    if (scenario === "short") drill(seven, pass.repeat(manifest[seven]!.expected_passed - 1));
    if (scenario === "extra") drill(seven, pass.repeat(manifest[seven]!.expected_passed + 1));
    // 29 passes met the old floor when four known failures disappeared.
    if (scenario === "unregistered") drill(seven, pass.repeat(29));
    const evidence = join(cwd, "evidence/drill-07-truncated-log-fail-closed.json");
    if (scenario === "missing evidence") rmSync(evidence);
    if (scenario === "wrong evidence") writeFileSync(evidence, JSON.stringify({ drill: "drill-07-other", unresolved_guarantees: 0 }));
    expect(await report("chaos")).toBe(0);
    if (scenario === "missing reporter") rmSync(join(cwd, "chaos-failures.json"));
    const { stderr } = check("chaos", false);
    if (["short", "extra", "unregistered"].includes(scenario)) expect(stderr).toContain("expected 37 passes");
    else expect(stderr).toMatch(/unexpected or duplicate|invalid report|invalid evidence/);
  }, 30000,
);

it.each([
  ["positive", 1], ["missing", undefined], ["string", "0"], ["null", null],
] as const)("rejects %s unresolved_guarantees in otherwise passing chaos evidence", async (_, value) => {
  for (const file of drills) drill(file);
  const name = "drill-07-truncated-log-fail-closed";
  writeFileSync(join(cwd, "evidence", name + ".json"), JSON.stringify({ drill: name, unresolved_guarantees: value }));
  expect(await report("chaos")).toBe(0);
  expect(check("chaos", false).stderr).toContain("unresolved_guarantees must be numeric zero");
}, 30000);

it.each(["complete", "missing drill 08 proof", "simulated print", "other provider run", "missing receipt",
  "other chaos run", "wrong chaos status", "passed", "failed", "not_run",
  "other chaos attempt", "other chaos commit", "missing race", "missing chaos proof", "simulated only", "other ref", "refs/heads/x/main", "refs/heads/main2", "missing load staging flag",
  "missing customer day", "missing card test", "missing ledger numbers", "slow ledger", "obsolete metric", "expected failure in findings"])(
  "checks all three suites in one attempt — %s", async scenario => {
    for (const file of drills) drill(file);
    live(scenario === "missing card test" ? "cards" : undefined);
    if (scenario === "slow ledger") ledgerMetrics({ batch_ms: 10_001 });
    if (scenario === "missing ledger numbers") rmSync(join(cwd, "ledger-metrics.json"));
    if (scenario !== "missing customer day") writeFileSync(join(cwd, "tests/load/load-1k.test.ts"), header + pass.repeat(5));
    const finding = scenario === "expected failure in findings" ? 'it.fails("x", () => expect(1).toBe(2));' : pass;
    writeFileSync(join(cwd, "tests/load/findings.test.ts"), header + pass.repeat(5) + finding);
    const { minimum, maximum } = JSON.parse(readFileSync("docs/ops/load-thresholds.json", "utf8"));
    if (scenario === "obsolete metric") {
      minimum.peak_orders_per_hour = minimum.synthetic_orders_per_hour;
      delete minimum.synthetic_orders_per_hour;
    }
    writeFileSync(join(cwd, "load-metrics.json"), JSON.stringify({ ...minimum, ...maximum }));
    for (const suite of ["chaos", "live", "load"]) {
      const staging = suite === "load" && scenario === "missing load staging flag" ? null : "1";
      const honest = scenario === "complete";
      expect(await report(suite, staging, [], { npm: honest })).toBe(0);
      if (honest) expect(JSON.parse(readFileSync(join(cwd, suite + "-failures.json"), "utf8")).staging).toBe(true);
    }
    if (scenario === "complete") {
      console.info("Synthetic live, chaos and load reports each recorded staging: true");
      if (process.env.npm_config_userconfig && process.env.npm_config_globalconfig) {
        console.info("npm supplied both user and global configuration paths");
      }
    }
    const deletion = "drill-08-deletion-active-worker";
    if (scenario !== "simulated only") fixtures(scenario === "missing drill 08 proof" ? deletion : undefined, scenario);
    const file = join(cwd, "evidence", deletion + ".json");
    const evidence = JSON.parse(readFileSync(file, "utf8"));
    if (scenario === "other chaos run") evidence.run_id = "456";
    if (scenario === "wrong chaos status") evidence.status = "incomplete";
    if (["passed", "failed", "not_run"].includes(scenario)) evidence.tests[scenario]++;
    if (scenario === "other chaos attempt") evidence.attempt = "1";
    if (scenario === "other chaos commit") evidence.commit_sha = "b".repeat(40);
    if (scenario === "missing race") evidence.private_races = 6;
    if (scenario === "missing chaos proof") rmSync(file);
    else writeFileSync(file, JSON.stringify(evidence));
    const ref = scenario === "other ref" ? "refs/heads/other"
      : scenario.startsWith("refs/heads/") ? scenario : "refs/heads/main";
    const { summary, stderr } = check("all", scenario === "complete" || ref !== "refs/heads/main", "success", ref);
    if (scenario === "missing drill 08 proof") {
      expect(summary.provider_proofs.accepted).toHaveLength(9);
      expect(summary.provider_proofs.issues).toEqual([{ drill: deletion, reason: "missing proof" }]);
      expect(summary.deployment_gate).toBe(false);
    }
    if (scenario === "simulated only") {
      expect(summary.provider_proofs.issues.filter((issue: { drill?: string }) => issue.drill)).toHaveLength(10);
    }
    if (scenario === "complete") expect(summary.provider_proofs.accepted).toHaveLength(10);
    if (scenario === "missing load staging flag") expect(stderr).toContain("load: RAPT_LIVE_STAGING must be 1 without configuration overrides");
    expect(summary.deployment_gate).toBe(scenario === "complete");
    expect(summary.known_failures.count).toBe(scenario === "expected failure in findings" ? 1 : 0);
  }, 30000,
);

it("pins the exact pass count for every live, chaos and load file", () => {
  expect(manifest).toEqual({
    "tests/storage/live/cards.test.ts": { expected_passed: 1 },
    "tests/storage/live/staging.test.ts": { expected_passed: 2 },
    "tests/chaos/drill-01-vercel-settlement.test.ts": { expected_passed: 85 },
    "tests/chaos/drill-02-wal-takeover-crash.test.ts": { expected_passed: 41 },
    "tests/chaos/drill-03-concurrent-withdraw.test.ts": { expected_passed: 39 },
    "tests/chaos/drill-04-ops-offline-litmus.test.ts": { expected_passed: 13 },
    "tests/chaos/drill-05-primary-destruction-baseline.test.ts": { expected_passed: 29 },
    "tests/chaos/drill-06-aborted-reinstatement.test.ts": { expected_passed: 29 },
    "tests/chaos/drill-07-truncated-log-fail-closed.test.ts": { expected_passed: 37 },
    "tests/chaos/drill-08-deletion-active-worker.test.ts": { expected_passed: 25 },
    "tests/chaos/drill-09-agent-isolation-negative.test.ts": { expected_passed: 33 },
    "tests/chaos/drill-10-scan-matrix-dr-restore.test.ts": { expected_passed: 12 },
    "tests/load/load-1k.test.ts": { expected_passed: 5 },
    "tests/load/findings.test.ts": { expected_passed: 6 },
  });
});

it("pins each load threshold including its direction", () => {
  expect(JSON.parse(readFileSync("docs/ops/load-thresholds.json", "utf8"))).toEqual({
    scope: "simulated, in-memory; not the launch load target",
    minimum: { customers: 1000, synthetic_orders_per_hour: 42 },
    maximum: {
      invariant_violations: 0, duplicate_vendor_orders: 0, lost_acknowledged_writes: 0,
      withdrawal_resurrections: 0, grant_p95_ms: 5000, restriction_p95_ms: 5000,
      print_submit_p95_ms: 5000, entitlement_check_p95_ms: 5000,
    },
  });
});

it("pins each ledger threshold including its direction", () => {
  expect(ledger).toEqual({
    minimum: { cards: 40, records: 84 },
    maximum: {
      batch_ms: 10000, card_p50_ms: 5000, card_max_ms: 10000, withdrawal_ms: 10000, deletion_ms: 10000,
      start_ms: 30000, checkpoint_ms: 60000, start_after_checkpoint_ms: 10000,
    },
  });
});

it("rejects a malformed commit SHA even with a passing report", async () => {
  writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header + pass);
  expect(await report("live")).toBe(0);
  expect(check("live", false, "success", "refs/heads/main", "invalid").stderr).toContain("invalid commit SHA");
});

it("rejects a non-numeric unhandled error count in an otherwise passing report", async () => {
  writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header + pass);
  expect(await report("live")).toBe(0);
  const file = join(cwd, "live-failures.json");
  const metadata = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...metadata, unhandled_errors: null }));
  expect(check("live", false).stderr).toContain("missing or invalid report. See docs/ops/STAGING-DRILLS.md");
});

it.each(["test retry", "config retry", "ignored unhandled error"])(
  "rejects a successful Vitest run with %s", async scenario => {
    const unhandled = scenario === "ignored unhandled error";
    const config = { retry: scenario === "config retry" ? 2 : 0, dangerouslyIgnoreUnhandledErrors: unhandled };
    writeFileSync(join(cwd, "vitest.config.mjs"), "export default " + JSON.stringify({ test: config }));
    const options = scenario === "test retry" ? "{ retry: 2 }," : "";
    const body = unhandled ? `
      it("r", async () => {
        void Promise.reject(new Error("private message"));
        await new Promise(resolve => setImmediate(resolve));
        expect(true).toBe(true);
      });` : `
      let attempts = 0;
      it("r", ${options} () => expect(++attempts).toBe(2));`;
    writeFileSync(join(cwd, "tests/storage/live/sample.test.ts"), header + body);
    expect(await report("live")).toBe(0);
    const { summary, stderr } = check("live", false);
    expect(summary.known_failures.count).toBe(0);
    expect(stderr).toContain(unhandled ? "unhandled error" : "retried");
    expect(summary.retried).toEqual(unhandled ? { count: 0, names: [] } : { count: 1, names: ["r"] });
    expect(summary.suites.live.unhandled_errors).toBe(unhandled ? 1 : 0);
  }, 15000,
);
