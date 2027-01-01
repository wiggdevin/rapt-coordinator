import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, statSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readStorageConfig } from "../../src/config/index.js";

const guard = resolve("docs/ops/staging-guard.mjs");
const workflow = readFileSync(".github/workflows/staging-drills.yml", "utf8");
const storage = {
  R2_ACCESS_KEY_ID: "synthetic-r2-access", R2_SECRET_ACCESS_KEY: "synthetic-r2-value",
  WITNESS_B_ACCESS_KEY_ID: "synthetic-witness-access", WITNESS_B_SECRET_ACCESS_KEY: "synthetic-witness-value",
  CLOUDFLARE_ACCOUNT_ID: "synthetic-account", R2_BUCKET_WAL: "synthetic-staging-012abc",
  WITNESS_B_ENDPOINT: "https://witness.invalid", WITNESS_B_BUCKET: "witness-staging-abcdef",
  WITNESS_B_REGION: "synthetic-region",
};
const generated = {
  WAL_AES_GCM_KEY_HEX: "a".repeat(64), WAL_CHECKPOINT_LEDGER_ID: "synthetic-ledger",
  WAL_CHECKPOINT_PUBLIC_KEY_PEM: "synthetic-public", WAL_CHECKPOINT_PRIVATE_KEY_PEM: "synthetic-private",
};
const live = { ...storage, ...generated, RAPT_ENVIRONMENT: "staging" };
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

it("runs simulated suites with no settings and requires all thirteen storage settings plus the marker for live", () => {
  for (const SUITE of ["chaos", "load"]) run("preflight", { SUITE }, true);
  for (const SUITE of ["live", "all"]) run("preflight", { SUITE, ...live }, true);
  for (const key of Object.keys(live)) {
    expect(run("preflight", { ...live, [key]: " " }, false)).toBe(key);
  }
  expect(run("preflight", { ...live, RAPT_ENVIRONMENT: "production" }, false)).toBe("RAPT_ENVIRONMENT");
});

const names = [...readdirSync("."), ...(existsSync(".config") ? readdirSync(".config") : [])];
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
function checkConfiguration(files = names, config = pkg, yaml = workflow) {
  expect(files.filter(name => /^(\.npmrc|vite(st)?\.(config|workspace|projects)\.|\.?postcss(rc|\.config))/.test(name))).toEqual([]);
  expect(config).not.toHaveProperty("postcss");
  expect(config.scripts).toEqual({
    typecheck: "tsc --noEmit", build: "tsc", test: "vitest run", "test:watch": "vitest",
    "test:live": "vitest run tests/storage/live/ --passWithNoTests",
    "test:chaos": "vitest run tests/chaos/ --passWithNoTests",
    "test:load": "vitest run tests/load/ --passWithNoTests",
  });
  expect(yaml).not.toMatch(/node_options|npm_config_|BASH_ENV/i);
  // Deliberate workflow edits update this pin in the same PR for review together.
  expect(createHash("sha256").update(yaml).digest("hex")).toBe("6d0c125ef3149063fdc9eb3e4649afb64b200def0126eb7e0217d829994b4655");
}

it("allows only the reviewed drill configuration", () => checkConfiguration());

it.each(["postcss.config.mjs", ".postcssrc.mjs", "package.json"])("refuses (a) PostCSS in %s", file => {
  if (file === "package.json") expect(() => checkConfiguration(names, { ...pkg, postcss: {} })).toThrow();
  else expect(() => checkConfiguration([...names, file])).toThrow();
});

it.each([
  ["(b) pretest", "pretest:live", "true"],
  ["(b) posttest", "posttest:load", "true"],
  ["(g) reporter", "test:chaos", "--reporter=verbose"],
  ["(h) single worker", "test:load", "--poolOptions.forks.singleFork"],
  ["(h) no isolation", "test:live", "--no-isolate"],
  ["(h) custom pool", "test:chaos", "--pool=./pool.mjs"],
] as const)("refuses script change %s", (_, key, option) => {
  const scripts = { ...pkg.scripts, [key]: [pkg.scripts[key], option].filter(Boolean).join(" ") };
  expect(() => checkConfiguration(names, { ...pkg, scripts })).toThrow();
});

it.each([
  ["(c) extra step", "      - name: Live storage", "      - run: true\n      - name: Live storage"],
  ["(d) BASH_ENV", "      PGHOST:", "      BASH_ENV: fixture\n      PGHOST:"],
  ...["script_shell", "userconfig", "globalconfig"].map(key =>
    ["(e) npm_config_" + key, "      PGHOST:", "      npm_config_" + key + ": fixture\n      PGHOST:"] as const),
  ["(f) custom shell", "id: live", "id: live\n        shell: bash"],
  ["(g) reporter", "--reporter=json", "--reporter=verbose --reporter=json"],
  ["(h) single worker", "--reporter=json", "--maxWorkers=1 --reporter=json"],
  ["(h) no isolation", "--reporter=json", "--no-isolate --reporter=json"],
  ["(h) custom pool", "--reporter=json", "--pool=./pool.mjs --reporter=json"],
] as const)("refuses workflow change %s", (_, original, changed) => {
  expect(() => checkConfiguration(names, pkg, workflow.replace(original, changed))).toThrow();
});

it("confines shell and isolation secrets to the guarded provider step", () => {
  const mapped = workflow.split("env: &storage")[1]!.split("run:")[0]!;
  expect(mapped).toContain("RAPT_ENVIRONMENT: ${{ vars.RAPT_ENVIRONMENT }}");
  const secrets = Object.keys(storage);
  expect(workflow.match(/secrets\.\w+/g)).toHaveLength(34);
  for (const key of secrets) {
    const condition = "(inputs.suite == 'live' || inputs.suite == 'all')";
    expect(mapped.split("\n").map(line => line.trim())).toContain(
      key + ": ${{ " + condition + " && secrets." + key + " || '' }}",
    );
  }
  for (const key of Object.keys(generated)) expect(workflow).not.toContain("secrets." + key);
  const liveStep = workflow.split("id: live")[1]!.split("- name: Ten chaos")[0]!;
  expect(liveStep).toContain("env: *storage");
  const provider = workflow.split("id: providers")[1]!.split("id: live")[0]!;
  const isolation = [
    "AGENT_R2_ACCESS_KEY_ID", "AGENT_R2_SECRET_ACCESS_KEY", "AGENT_R2_BUCKET",
    "AGENT_WITNESS_B_ACCESS_KEY_ID", "AGENT_WITNESS_B_SECRET_ACCESS_KEY", "AGENT_WITNESS_B_BUCKET",
    "AGENT_VERCEL_TOKEN", "AGENT_VERCEL_PROJECT_ID", "R2_BUCKET_MEDIA", "R2_BUCKET_EDGE", "EDGE_PUBLIC_BASE_URL", "PRODIGI_API_KEY",
  ];
  for (const key of isolation) {
    writeFileSync(join(cwd, "results/summary.json"), JSON.stringify({ value: "synthetic-value" }));
    expect(run("scan", { [key]: "synthetic-value" }, false)).toBe(key);
  }
  for (const key of [...secrets, ...isolation, "VERCEL_PROJECT_ID", "VERCEL_TEAM_ID", "VERCEL_PRODUCTION_PROJECT_ID", "VERCEL_TOKEN"]) {
    expect(provider).toContain(key + ": ${{ secrets." + key + " }}");
  }
  expect(workflow.replace(provider, "")).not.toContain("PRODIGI_API_KEY");
  expect(workflow).not.toContain("secrets.PRINT_ASSET_ALLOWED_HOSTS");
  expect(provider).toContain("node docs/ops/staging-guard.mjs scan-providers");
  expect(workflow.split("id: scan")[1]).toContain("env: *storage");
  expect(workflow.split("id: chaos")[1]!.split("id: gate")[0]).not.toMatch(/secrets\.|\*storage/);
});

it("masks and reuses disposable settings for preflight, live storage and screening", () => {
  const dir = join(cwd, "drill-settings");
  const source = (mode: string, action = "node docs/ops/staging-guard.mjs preflight") =>
    spawnSync("bash", ["-e", "-c", 'source docs/ops/live-settings.sh "$1"; ' + action, "fixture", mode], {
      encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: cwd, SUITE: "live", RAPT_ENVIRONMENT: "staging", ...storage },
    });
  const created = source("create");
  expect(created.status).toBe(0);
  expect(created.stdout.length).toBe(0);
  expect(created.stderr.length).toBe(0);
  const masks = source("load", "mask_live_settings");
  expect(masks.status).toBe(0);
  expect(statSync(dir).mode & 0o077).toBe(0);
  const files = {
    WAL_AES_GCM_KEY_HEX: "payload", WAL_CHECKPOINT_LEDGER_ID: "ledger",
    WAL_CHECKPOINT_PUBLIC_KEY_PEM: "public", WAL_CHECKPOINT_PRIVATE_KEY_PEM: "private",
  };
  const values = Object.fromEntries(Object.entries(files).map(([key, file]) => {
    const value = readFileSync(join(dir, file), "utf8").trim();
    for (const line of value.split("\n")) expect(masks.stdout.includes("::add-mask::" + line + "\n")).toBe(true);
    return [key, value];
  }));
  const settings = { ...storage, RAPT_ENVIRONMENT: "staging", ...values };
  run("preflight", settings, true);
  expect(source("load").status).toBe(0);
  readStorageConfig(settings);
  const steps = workflow.split("\n      - ");
  const cleanup = steps[steps.findIndex(step => step.includes("id: live")) + 1]!;
  expect(cleanup).toContain('\n        if: always()\n        run: rm -f "$RUNNER_TEMP/drill-settings/private"');
  rmSync(join(dir, "private"));
  expect(source("remove", "node docs/ops/staging-guard.mjs scan").status).toBe(0);
  expect(existsSync(dir)).toBe(false);
  const scanSettings = { ...settings, WAL_CHECKPOINT_PRIVATE_KEY_PEM: "" };
  run("scan", scanSettings, true);
  for (const [key, value] of Object.entries(values)) {
    for (const sample of [value, ...value.split("\n")]) {
      writeFileSync(join(cwd, "results/summary.json"), JSON.stringify({ sample }));
      expect(run("scan", scanSettings, false)).toBe(key);
    }
  }
});

it("lets only the known numbers files through the scan", () => {
  for (const name of ["load-metrics", "ledger-metrics"]) writeFileSync(join(cwd, "results", name + ".json"), '{"cards":40}');
  run("scan", live, true);
  writeFileSync(join(cwd, "results/other-metrics.json"), "{}");
  run("scan", live, false);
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

it("screens escaped JSON keys and string values before writing proofs", () => {
  const secret = 'fixture"quoted';
  for (const obj of [{ nested: [secret] }, { [secret]: 1 }]) {
    const input = JSON.stringify(obj);
    expect(input).not.toContain(secret);
    const result = spawnSync(process.execPath, [guard, "screen"], {
      input, encoding: "utf8", env: { AGENT_VERCEL_TOKEN: secret },
    });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe("AGENT_VERCEL_TOKEN");
    expect(result.stdout).toBe("");
  }
});

it("keeps the main-only job and installs without scripts", () => {
  expect(workflow).toMatch(/^  drills:\n    if: github\.ref == 'refs\/heads\/main'$/m);
  expect(workflow).toMatch(/^      - run: npm ci --ignore-scripts$/m);
});

function privateRevision(yaml: string) {
  const step = yaml.split("\n      - ").find(s => s.includes("repository: wiggdevin/rapt-private"));
  return step?.match(/^          ref: ([a-f0-9]{40})$/m)?.[1];
}

it("pins every workflow action to exactly 40 hexadecimal digits", () => {
  for (const file of readdirSync(".github/workflows").filter(name => name.endsWith(".yml"))) {
    const yaml = readFileSync(join(".github/workflows", file), "utf8");
    for (const line of yaml.split("\n")) {
      if (/^\s*(?:-\s*)?["']?uses["']?\s*:/.test(line)) {
        expect(line, file).toMatch(/:\s*["']?[^\s@]+@[a-f0-9]{40}["']?\s*(?:#.*)?$/i);
      }
    }
  }
});

it("pins the same private build for CI, chaos and all", () => {
  const revision = privateRevision(workflow);
  expect(revision).toBeDefined();
  for (const file of ["ci", "release"]) {
    expect(privateRevision(readFileSync(`.github/workflows/${file}.yml`, "utf8"))).toBe(revision);
  }
  for (const ref of ["main", revision!.slice(0, 7)]) {
    expect(privateRevision(workflow.replace(revision!, ref))).toBeUndefined();
  }
  const steps = workflow.split("\n      - ").filter(s => s.includes("drill libraries"));
  expect(steps).toHaveLength(2);
  for (const step of steps) expect(step).toContain("if: inputs.suite == 'all' || inputs.suite == 'chaos'");
  expect(steps[0]).toContain("persist-credentials: false");
  expect(workflow.indexOf("Build drill libraries")).toBeLessThan(workflow.indexOf("live-settings.sh create"));
  expect(steps[1]).toContain("npm ci --ignore-scripts\n          npm run build");
});

it("allows only the read-only workflow permissions, including quoted keys", () => {
  expect(workflow.match(/^[ \t]*(?:permissions|"permissions"|'permissions')[ \t]*:/gm)).toHaveLength(1);
  expect(workflow).toMatch(/^permissions:\n  contents: read\n\n/m);
});

it("refuses continue-on-error anywhere in the workflow", () => {
  expect(workflow).not.toContain("continue-on-error");
});

it.each(["live", "chaos", "load"])("pins the package script and exact staging command for %s", suite => {
  const { scripts } = pkg;
  const folder = suite === "live" ? "storage/live" : suite;
  expect(scripts["test:" + suite]).toBe("vitest run tests/" + folder + "/ --passWithNoTests");
  const step = workflow.split("\n      - ").find(block => block.includes("id: " + suite))!;
  const settings = suite === "live" ? "          source docs/ops/live-settings.sh load\n" : "";
  expect(step.trimEnd().split("\n        run: |\n").slice(1)).toEqual([
    `          export RAPT_LIVE_STAGING=1 RAPT_FAILURES_FILE="$RUNNER_TEMP/${suite}-failures.json"${suite === "live" ? ' RAPT_LEDGER_METRICS_FILE="$RUNNER_TEMP/ledger-metrics.json"' : ""}
${settings}          npm run test:${suite} -- --expect.requireAssertions --reporter=json --reporter=./docs/ops/known-failures.mjs --outputFile.json="$RUNNER_TEMP/${suite}.json" >/dev/null 2>&1`,
  ]);
});

it.each(["guard", "scan"])("pins the full %s run block", id => {
  const step = workflow.split("\n      - ").find(block => block.includes("id: " + id))!;
  expect(step.trimEnd().split("\n        run: |\n").slice(1)).toEqual([
    `          if [[ "$SUITE" == live || "$SUITE" == all ]]; then
            source docs/ops/live-settings.sh ${id === "guard" ? "create\n            mask_live_settings" : "remove"}
          fi
          node docs/ops/staging-guard.mjs ${id === "guard" ? "preflight" : "scan"}`,
  ]);
});

it("runs the exact gate command and uploads only scanned result JSON", () => {
  const steps = workflow.split("\n      - ");
  const gate = steps.find(step => step.includes("id: gate"));
  expect(gate?.trim().split("\n").at(-1)?.trim()).toBe("run: node docs/ops/drill-gate.mjs");
  expect(gate).toContain("PROVIDERS_OUTCOME: ${{ steps.providers.outcome }}");
  expect(gate).toContain("PROVIDER_DIGEST: ${{ steps.providers.outputs.digest }}");
  expect(workflow.match(/uses:\s*actions\/upload-artifact/g)).toHaveLength(1);
  const uploads = steps.filter(step => step.includes("uses: actions/upload-artifact@"));
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toContain("!cancelled() && steps.scan.outcome == 'success'");
  expect(uploads[0]).toContain("steps.providers.outputs.scanned == 'true'");
  expect(uploads[0]!.split("\n").filter(line => line.trim().startsWith("path:"))).toEqual([
    "          path: ${{ runner.temp }}/results/*.json",
  ]);
});

it("catches unpadded standard base64 and lower-case percent escapes", () => {
  const env = { R2_SECRET_ACCESS_KEY: "synthetic???x" };
  // The slash distinguishes standard base64 from base64url even without padding.
  for (const value of ["c3ludGhldGljPz8/eA", "synthetic%3f%3f%3fx"]) {
    writeFileSync(join(cwd, "results/summary.json"), JSON.stringify({ value }));
    expect(run("scan", env, false)).toBe("R2_SECRET_ACCESS_KEY");
  }
});

it("blocks valid JSON outside the upload filename allow-list", () => {
  run("scan", {}, true);
  writeFileSync(join(cwd, "results/unexpected.json"), "{}");
  run("scan", {}, false);
});

it("screens raw provider proofs before the uncredentialed gate reads them", () => {
  const dir = join(cwd, "provider-proofs");
  mkdirSync(dir);
  const env = { SUITE: "all", VERCEL_TEAM_ID: "team_synthetic" };
  writeFileSync(join(dir, "drill-01-vercel-settlement.json"), JSON.stringify(env));
  expect(run("scan-providers", env, false)).toBe("VERCEL_TEAM_ID");
});

it("checks for a plain public HTTPS address and a separate edge bucket for the hosted provider job", () => {
  const env = {
    ...live, SUITE: "all", GITHUB_ACTIONS: "true", VERCEL_TEAM_ID: "team_fixture",
    VERCEL_PROJECT_ID: "prj_fixture", VERCEL_PRODUCTION_PROJECT_ID: "prj_other", VERCEL_TOKEN: "synthetic-vercel",
    R2_BUCKET_EDGE: "edge-staging-abcdef", EDGE_PUBLIC_BASE_URL: "https://delivery.invalid/",
  };
  run("preflight-providers", env, true);
  for (const address of ["http://delivery.invalid", "https://test@delivery.invalid", "https://delivery.invalid/?bad"]) {
    expect(run("preflight-providers", { ...env, EDGE_PUBLIC_BASE_URL: address }, false)).toBe("EDGE_PUBLIC_BASE_URL");
  }
  run("preflight-providers", { ...env, R2_BUCKET_EDGE: env.R2_BUCKET_WAL }, false);
});
