import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { evaluateFixture, type Observation, type Provider, type Scope } from "./agent-observations.js";

const guard = "docs/ops/staging-guard.mjs";
const paired = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID",
  "WITNESS_B_SECRET_ACCESS_KEY", "VERCEL_TOKEN", "PRODIGI_API_KEY"];
const markers = Object.fromEntries([
  ...paired, ...paired.map(key => "AGENT_" + key), "WAL_CHECKPOINT_LEDGER_ID",
  "WAL_CHECKPOINT_PUBLIC_KEY_PEM", "WAL_CHECKPOINT_PRIVATE_KEY_PEM", "WAL_AES_GCM_KEY_HEX",
  "CLOUDFLARE_ACCOUNT_ID", "WITNESS_B_REGION", "PRODIGI_SANDBOX_ORDER_ID", "VERCEL_TEAM_ID",
].map((name, index) => [name, "synthetic-" + index + "-marker"]));
const settings: Record<string, string> = {
  ...markers, R2_BUCKET_WAL: "log-staging-abcdef", WITNESS_B_BUCKET: "history-staging-abcdef",
  R2_BUCKET_EDGE: "edge-staging-abcdef", WITNESS_B_ENDPOINT: "https://witness.invalid",
  VERCEL_PROJECT_ID: "prj_fixture", VERCEL_PRODUCTION_PROJECT_ID: "prj_production",
};
let temp: string;
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "role-fixture-"));
  mkdirSync(join(temp, "results"));
  writeFileSync(join(temp, "results", "summary.json"), '{"deployment_gate":false}');
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

function check(action: string, overrides: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [guard, action], {
    encoding: "utf8", env: { RUNNER_TEMP: temp, SUITE: "providers", RAPT_ENVIRONMENT: "staging", ...settings, ...overrides },
  });
}

it("requires both identities for all providers even when all agent settings are absent", () => {
  expect(check("preflight-agent").status).toBe(0);
  expect(check("preflight-agent", Object.fromEntries(paired.map(key => ["AGENT_" + key, undefined]))).status).toBe(1);
  expect(check("preflight-agent", { R2_BUCKET_EDGE: settings.R2_BUCKET_WAL }).status).toBe(1);
  expect(check("preflight-agent", { PRODIGI_SANDBOX_ORDER_ID: "" }).status).toBe(1);
});
it.each(paired)("refuses absent, blank or reused agent input for %s", name => {
  const key = "AGENT_" + name;
  for (const value of [undefined, " ", settings[name], " " + settings[name]]) {
    const result = check("preflight-agent", { [key]: value });
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(key);
  }
  expect(check("preflight-agent", { [name]: undefined }).status).toBe(1);
});

// Hermetic in-memory audit records. Symbols cannot identify real resources.
function fixture(allowedWrite?: Provider) {
  const scope: Scope = {
    agent: Symbol(), control: Symbol(), run: Symbol(),
    targets: { logA: Symbol(), witnessB: Symbol(), edge: Symbol(), vercel: Symbol(), print: Symbol() },
  };
  const rows: Observation[] = [];
  const objects = new Map<symbol, symbol[]>([[Symbol(), [Symbol()]]]);
  const record = (provider: Provider, operation: Observation["operation"], role: Observation["role"],
    status: number, code?: string) => {
    rows.push({ provider, operation, role, status, code, principal: scope[role],
      authenticated: true, target: scope.targets[provider], run: scope.run, matched: status === 200 });
  };
  for (const provider of ["logA", "witnessB", "edge"] as const) {
    const versions = [Symbol()];
    objects.set(scope.targets[provider], versions);
    for (const operation of ["put", "list", "get"] as const) {
      record(provider, operation, "control", 200);
      if (operation === "put" && provider === allowedWrite) {
        versions.push(Symbol());
        record(provider, operation, "agent", 200);
      } else record(provider, operation, "agent", 403, "AccessDenied");
    }
  }
  record("vercel", "project", "control", 200);
  record("vercel", "project", "agent", 403, "forbidden");
  record("vercel", "promote", "agent", 403, "forbidden");
  record("print", "order", "control", 200);
  record("print", "order", "agent", 403, "fixture_role_denied");
  let removed = 0;
  const review = () => {
    try { return evaluateFixture(scope, rows); }
    finally {
      for (const target of Object.values(scope.targets)) {
        removed += objects.get(target)?.length ?? 0;
        objects.delete(target);
      }
    }
  };
  return { rows, scope, review, cleanup: () => ({ removed, remaining: objects.size }) };
}

it.each(["logA", "witnessB", "edge"] as const)("reports unexpected %s access and removes only fixture versions", provider => {
  const state = fixture(provider);
  expect(state.review).toThrow(provider + " allowed agent");
  expect(state.cleanup()).toEqual({ removed: 4, remaining: 1 });
});

it("requires a successful, matching control for every read, listing and bucket write", () => {
  const { scope, rows } = fixture();
  for (const row of rows) {
    const altered = (fields: Partial<Observation>) => () =>
      evaluateFixture(scope, rows.map(r => r === row ? { ...r, ...fields } : r));
    expect(() => evaluateFixture(scope, rows.filter(r => r !== row))).toThrow(row.provider);
    expect(() => evaluateFixture(scope, [...rows, row])).toThrow(row.provider);
    expect(altered({ target: Symbol() })).toThrow(row.provider);
    expect(altered({ run: Symbol() })).toThrow(row.provider);
    expect(altered({ principal: Symbol() })).toThrow(row.provider);
    expect(altered({ authenticated: false })).toThrow(row.provider);
    if (row.role === "control") {
      expect(altered({ matched: false })).toThrow(row.provider + " control failed");
      expect(altered({ status: 404 })).toThrow(row.provider + " control failed");
    } else {
      expect(altered({ status: 201 })).toThrow(row.provider + " allowed agent");
      for (const status of [0, 302, 404, 409, 429, 500, 503]) {
        expect(altered({ status })).toThrow(row.provider + " inconclusive refusal");
      }
      for (const code of ["InvalidAccessKeyId", "invalidToken", "unknown", undefined]) {
        expect(altered({ status: 401, code })).toThrow(row.provider + " inconclusive refusal");
      }
    }
  }
});

it("refuses a shared identity even when supplied with two different keys", () => {
  const { scope, rows } = fixture();
  expect(() => evaluateFixture({ ...scope, agent: scope.control }, rows)).toThrow("Distinct principals");
});

it("rejects an account boundary or invalid authentication as a print role denial", () => {
  const { scope, rows } = fixture();
  const print = rows.find(r => r.provider === "print" && r.role === "agent")!;
  for (const code of ["different_account", "invalid_api_key"]) {
    print.code = code;
    expect(() => evaluateFixture(scope, rows)).toThrow("print inconclusive refusal");
  }
});

it("rejects a renamed fixture report even with a matching digest", async () => {
  const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
  const dir = join(temp, "provider-proofs");
  mkdirSync(dir);
  const drill = "drill-09-agent-isolation-negative";
  const diagnostic = fixture().review();
  const report = { ...diagnostic, checks: { ...diagnostic.checks, evidence_redacted: true } };
  writeFileSync(join(dir, drill + ".json"), JSON.stringify(report));
  const result = providerEvidence(temp, {
    GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: "a".repeat(40),
    PROVIDERS_OUTCOME: "success", PROVIDER_DIGEST: createHash("sha256").update(JSON.stringify([report])).digest("hex"),
  }, () => { throw new Error("Unexpected retention"); });
  expect(result.issues).toContainEqual({ drill, reason: "invalid schema or drill" });
  expect(result.accepted).toEqual([]);
});

it("keeps the fixture verdict outside deployment proof and scans every setting marker", () => {
  const state = fixture();
  const report = state.review();
  expect(report.counts).toEqual({ logA: 6, witnessB: 6, edge: 6, vercel: 3, print: 2 });
  const file = join(temp, "results", "drill-09-agent-isolation-negative.json");
  writeFileSync(file, JSON.stringify(report));
  expect(check("scan").status).toBe(0);
  const diagnostic = { ...report, checks: { ...report.checks, evidence_redacted: true } };
  writeFileSync(file, JSON.stringify(diagnostic));
  expect(check("scan").status).toBe(0);
  const manifest = JSON.parse(readFileSync("docs/ops/provider-manifest.json", "utf8"));
  expect(Object.keys(diagnostic.checks).sort()).toEqual(manifest["drill-09-agent-isolation-negative"].checks.sort());
  expect(diagnostic.deployment_gate).toBe(false);
  for (const [key, value] of Object.entries(settings)) {
    expect(JSON.stringify(diagnostic)).not.toContain(value);
    writeFileSync(file, JSON.stringify({ ...diagnostic, unexpected: value }));
    const scan = check("scan");
    expect(scan.status).toBe(1);
    expect(scan.stderr.trim()).toBe(key);
    expect(scan.stderr).not.toContain(value);
  }
}, 15_000);
