import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { FakeShell } from "./fake-shell.js";
import { Client } from "pg";
import { FakeS3, testEnv } from "../storage/fakes.js";

const tmp = () => mkdtempSync(resolve("node_modules/.provider-"));
const build = tmp();
beforeAll(() => {
  writeFileSync(join(build, "package.json"), '{"type":"module"}');
  execFileSync("node_modules/.bin/tsc", ["-p", "tests/staging", "--outDir", build]);
}, 30_000);
afterAll(() => rmSync(build, { recursive: true, force: true }));

let cwd: string;
let fake: FakeS3;
let edge: FakeS3;
let edgeFault: string | undefined;
let shell: FakeShell;
let disconnect: (() => Promise<void>) | undefined;
const prefix = "drills/123-2/providers/";
let fail: "storage" | "checkpoint" | "abort" | "cleanup" | "both" | "slow" | "tail" | "version" | undefined;
let outageUntil = 0;
const server = createServer(async (req, res) => {
  if (req.headers["x-fixture-host"]) return shell.handle(req, res);
  const witness = req.url!.startsWith("/history-staging-abcdef");
  const delivery = req.url!.startsWith("/edge-staging-abcdef");
  if (delivery && edgeFault === "bytes" && req.method === "GET" && req.url!.includes("/bundles/")) return res.end("wrong");
  if (delivery && edgeFault === "delete" && req.method === "DELETE") return res.writeHead(403).end();
  const path = req.url!.replace(/^\/edge-staging-abcdef/, "/log-staging").replace(/^\/(log|history)-staging-abcdef/, "/$1-staging");
  const url = (witness ? "https://witness.invalid" : "https://log.invalid") + path;
  const bytes = [];
  for await (const chunk of req) bytes.push(chunk);
  const request = new Request(url, {
    method: req.method, headers: req.headers as Record<string, string>,
    body: req.method === "PUT" ? Buffer.concat(bytes) : undefined,
  });
  if (fail === "slow" && witness) await new Promise(resolve => setTimeout(resolve, 600));
  if (req.method === "DELETE" && ((fail === "tail" && path.includes("drill-07")) || (fail === "version" && witness))) {
    fail = undefined;
    return res.writeHead(503).end();
  }
  if (!witness && req.method === "DELETE" && outageUntil) {
    if (outageUntil === -1) outageUntil = Date.now() + 5000;
    if (Date.now() < outageUntil) return res.writeHead(503).end();
  }
  const reject = (fail === "storage" && req.method === "PUT" && /drill-01.*(forward\/log|restore)/.test(path)) ||
    ((fail === "abort" || fail === "both") && req.method === "PUT" && /drill-06.*decisions/.test(path)) ||
    ((fail === "cleanup" || fail === "both") && req.method === "DELETE" && witness);
  if (disconnect && req.method === "PUT" && path.includes("drill-05")) {
    const interrupt = disconnect;
    disconnect = undefined;
    await interrupt();
  }
  const reply = reject ? new Response("", { status: 403 }) : await (delivery ? edge : fake).fetch(request);
  if (fail === "checkpoint" && req.method === "GET" && path.includes("checkpoint-segments/")) {
    res.writeHead(200, { etag: '"invalid"' });
    return res.end("corrupt");
  }
  res.writeHead(reply.status, Object.fromEntries(reply.headers));
  res.end(await reply.text());
});

beforeEach(async () => {
  cwd = tmp();
  fake = new FakeS3();
  edge = new FakeS3();
  edgeFault = undefined;
  edge.r2.set("drills/123-1/providers/drill-10/keep", { body: "", etag: '"keep"' });
  shell = new FakeShell();
  disconnect = undefined;
  fail = undefined;
  outageUntil = 0;
  fake.r2.set("drills/123-1/providers/keep", { body: "", etag: '"keep"' });
  fake.addVersion("drills/123-2/storage-drill/keep", "");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});
afterEach(async () => {
  server.close();
  await once(server, "close");
  rmSync(cwd, { recursive: true, force: true });
});

async function run(overrides = {}, scan = false) {
  const keys = generateKeyPairSync("ed25519");
  const env = {
    ...testEnv(), RAPT_LIVE_STAGING: "1", RAPT_STORE_PREFIX: "drills/123-2/",
    R2_BUCKET_WAL: "log-staging-abcdef", WITNESS_B_BUCKET: "history-staging-abcdef",
    CLOUDFLARE_ACCOUNT_ID: "synthetic", WITNESS_B_REGION: "synthetic",
    WAL_CHECKPOINT_LEDGER_ID: "synthetic",
    WAL_CHECKPOINT_PRIVATE_KEY_PEM: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    WAL_CHECKPOINT_PUBLIC_KEY_PEM: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    SUITE: "all", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "a".repeat(40),
    GITHUB_REF: "refs/heads/main", RUNNER_TEMP: cwd, GITHUB_OUTPUT: join(cwd, "out"),
    VERCEL_PROJECT_ID: "prj_fixture", VERCEL_PRODUCTION_PROJECT_ID: "prj_other",
    VERCEL_TEAM_ID: "team_fixture", VERCEL_TOKEN: "synthetic",
    FAKE_PORT: String((server.address() as AddressInfo).port), ...overrides,
  };
  for (const key of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY"] as const) {
    env[key] = "synthetic";
  }
  if (scan) {
    const fixture = join(build, "tests/staging/scan-fixture.js");
    writeFileSync(fixture, `
      import { guard, cleanup, requests } from "./stores.js";
      import { publishRestoredCards } from "./postgres.js";
      guard();
      try {
        const result = await publishRestoredCards();
        console.log(JSON.stringify({ result, requests }));
      } finally { await cleanup(); }
    `);
    return promisify(execFile)(process.execPath, [
      "--import", resolve("tests/staging/loopback.mjs"), fixture,
    ], { cwd, env, timeout: 20_000 });
  }
  return promisify(execFile)(process.execPath, [
    "--import", resolve("tests/staging/loopback.mjs"), join(build, "tests/staging/run.js"),
  ], { env, timeout: fail === "slow" ? 240_000 : 45_000 });
}

function verifyCleanup() {
  expect([...fake.r2.keys()]).toEqual(["drills/123-1/providers/keep"]);
  expect(fake.versions.map(v => v.key)).toEqual(["drills/123-2/storage-drill/keep"]);
  for (const req of fake.requests.filter(r => r.method !== "GET")) {
    expect(req.key.startsWith(prefix)).toBe(true);
    if (req.witness && req.method === "DELETE") expect(req.versionId).toBeTruthy();
  }
}

it.each(["a", "b"])("verifies recovery and shell settlement starting on %s", async initial => {
  if (initial === "a") {
    shell.delay = 11;
    shell.staleReads = 2;
  }
  if (initial === "b") shell.target = shell.served = "b";
  const { stdout, stderr } = await run();
  expect(stderr).toBe("");
  const { requests, removed } = JSON.parse(stdout);
  expect(shell.refused).toEqual(["GET", "POST"]);
  expect(shell.conflicts).toBe(5);
  expect(shell.served).toBe("a");
  expect(requests.vercel).toBe(shell.calls);
  expect(requests.logA).toBe(fake.requests.filter(r => !r.witness).length);
  expect(requests.witnessB).toBe(fake.requests.filter(r => r.witness).length);
  expect(Math.max(requests.logA, requests.witnessB)).toBeLessThan(2000);
  expect(removed.witnessB).toBe(fake.requests.filter(r => r.witness && r.method === "PUT").length);
  expect(removed.logA).toBeGreaterThan(0);
  const writes = fake.requests.filter(r => r.method === "PUT" && r.key.includes("drill-02-"));
  expect(writes.some(r => r.key.endsWith("/decisions/late.json"))).toBe(false);
  expect(writes.filter(r => r.key.includes("/log/seq-"))).toHaveLength(5);
  expect(fake.requests.filter(r => r.method === "PUT" && /drill-06.*witness\/0+3.json/.test(r.key))).toHaveLength(2);
  verifyCleanup();
  const dir = join(cwd, "provider-proofs");
  const files = readdirSync(dir).filter(name => name.startsWith("drill-")).sort();
  expect(files.map(name => name.slice(6, 8))).toEqual(["01", "02", "06", "07"]);
  const proofs = [];
  for (const name of files) {
    const body = readFileSync(join(dir, name), "utf8");
    expect(body).not.toMatch(/fixture|dpl_|vercel\.app|synthetic|staging|\.invalid|drills\//);
    const proof = JSON.parse(body);
    proofs.push(proof);
    expect(proof).toMatchObject({ run_id: "123", attempt: "2", commit_sha: "a".repeat(40) });
    expect(proof.requests.logA).toBeGreaterThan(0);
    expect(proof.requests.witnessB).toBeGreaterThan(0);
    expect(Object.values(proof.checks).every(value => value === true)).toBe(true);
  }
  const digest = createHash("sha256").update(JSON.stringify(proofs)).digest("hex");
  expect(readFileSync(join(cwd, "out"), "utf8")).toBe("digest=" + digest + "\n");
  const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
  const result = providerEvidence(cwd, {
    GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "a".repeat(40),
    PROVIDERS_OUTCOME: "success", PROVIDER_DIGEST: digest,
  }, () => {});
  expect(result.accepted).toEqual(proofs.map(proof => proof.drill));
  expect(result.issues).toHaveLength(10 - proofs.length);
  for (const issue of result.issues) expect(issue.reason).toBe("missing proof");
}, 30_000);

it.each(["GET", "POST"])("rejects an unrelated 403 for %s", async method => {
  shell.missingInvalidToken = method;
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(shell.refused).toContain(method);
  expect(shell.served).toBe("a");
  verifyCleanup();
});

it("restores a without storage when forward and restore writes fail", async () => {
  fail = "storage";
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(shell.alias?.fromDeploymentId).toBe("dpl_b");
  expect(shell.served).toBe("a");
  expect(shell.target).toBe("a");
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  verifyCleanup();
}, 30_000);

it.each(["reads", "promotes", "deadline"])("retries the direct restore within its budget (%s)", async fault => {
  fail = "storage";
  shell.failAfterPromote = true;
  shell.failedReads = fault === "reads" ? 4 : 0;
  shell.failedPromotes = fault === "deadline" ? Infinity : fault === "promotes" ? 4 : 0;
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(shell.target).toBe(fault === "deadline" ? "b" : "a");
  if (fault !== "deadline") expect(shell.served).toBe("a");
  expect(shell.calls).toBeLessThan(500);
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  verifyCleanup();
}, 30_000);

it("clears R2 after a five second cleanup outage", async () => {
  fail = "storage";
  outageUntil = -1;
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(outageUntil).toBeGreaterThan(0);
  verifyCleanup();
}, 30_000);

it("requires a refusal and never retries a denial probe on conflict", async () => {
  shell.refusal = 409;
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(shell.refused).toEqual(["GET", "POST"]);
  expect(shell.served).toBe("a");
  verifyCleanup();
});

it("restores a even if the response after moving the target to b fails", async () => {
  shell.failAfterPromote = true;
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(shell.alias?.fromDeploymentId).toBe("dpl_b");
  expect(shell.served).toBe("a");
  expect(shell.target).toBe("a");
  verifyCleanup();
}, 30_000);

it("witnesses each restriction with 600 ms per B2 request", async () => {
  fail = "slow";
  expect((await run()).stderr).toBe("");
  expect(fake.requests.filter(r => r.method === "PUT" && /drill-06.*log\/seq-/.test(r.key))).toHaveLength(4);
  verifyCleanup();
}, 250_000);

it.each(["tail", "version"] as const)("recovers from a single 503 deleting a %s", async fault => {
  fail = fault;
  expect((await run()).stderr).toBe("");
  expect(fail).toBeUndefined();
  verifyCleanup();
}, 30_000);

it("reports drill and cleanup failures separately without private values", async () => {
  fail = "both";
  await expect(run()).rejects.toMatchObject({
    code: 1,
    stderr: "Provider drill failed: drill-06-aborted-reinstatement StorageAuthError logA HTTP 403\n" +
      "Provider drill failed: cleanup StorageAuthError witnessB HTTP 403\n",
  });
}, 30_000);

it("cleans the entire provider prefix on drill failure", async () => {
  fail = "abort";
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(fake.requests.some(req => req.witness && req.method === "DELETE")).toBe(true);
  verifyCleanup();
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
}, 30_000);
it("refuses proof when cleanup cannot remove versions", async () => {
  fail = "cleanup";
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(fake.versions.length).toBeGreaterThan(1);
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
}, 30_000);
it.each([
  { RUNNER_TEMP: "" }, { GITHUB_OUTPUT: " " },
  { WITNESS_B_BUCKET: "" }, { SUITE: "chaos" },
  { VERCEL_PROJECT_ID: "prj_other" }, { VERCEL_TEAM_ID: "" },
  { RAPT_ENVIRONMENT: "production" }, { RAPT_STORE_PREFIX: "drills/123-1/" },
  { R2_BUCKET_WAL: "log-staging" }, { RAPT_LIVE_STAGING: "" },
])("refuses unsafe settings before making any requests", async settings => {
  await expect(run(settings)).rejects.toMatchObject({ code: 1 });
  expect(fake.requests).toHaveLength(0);
  expect(shell.calls).toBe(0);
});

it.each([{ PGHOST: "remote.invalid" }, { GITHUB_ACTIONS: "true" }])("requires job-local Postgres", async settings => {
  await expect(run(settings)).rejects.toMatchObject({ code: 1 });
  expect(fake.requests).toHaveLength(0);
});

const pgPort = process.env.RAPT_TEST_PG_PORT;
if (pgPort) {
  const postgres = { PGHOST: "127.0.0.1", PGPORT: pgPort, PGDATABASE: "drills", PGUSER: "postgres" };
  it("proves withdrawal and restoration with local Postgres", async () => {
    const { stdout } = await run(postgres);
    const { requests } = JSON.parse(stdout);
    expect(Math.max(...Object.values<number>(requests))).toBeLessThan(2000);
    verifyCleanup();
    const dir = join(cwd, "provider-proofs");
    const restriction = fake.requests.filter(r => /drill-03.*log\/seq-0+2\.json$/.test(r.key));
    expect(restriction.slice(0, 2).map(r => r.method)).toEqual(["GET", "PUT"]);
    const files = readdirSync(dir).filter(name => /^drill-(03|05)-/.test(name)).sort();
    expect(files).toHaveLength(2);
    const proofs = files.map(name => JSON.parse(readFileSync(join(dir, name), "utf8")));
    for (const proof of proofs) {
      expect(proof.adapters.postgres).toBe("postgres-disposable");
      for (const key of ["logA", "witnessB", "postgres"]) expect(proof.requests[key]).toBeGreaterThan(0);
    }
    expect(proofs[1].checks).toMatchObject({ primary_rebuilt_after_loss: true, active_cards_resolve: true });
    expect(requests.postgres).toBe(proofs[0].requests.postgres + proofs[1].requests.postgres);
    const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
    const result = providerEvidence(cwd, {
      GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "a".repeat(40),
      PROVIDERS_OUTCOME: "success", PROVIDER_DIGEST: readFileSync(join(cwd, "out"), "utf8").trim().slice(7),
    }, () => {});
    expect(result.accepted).toEqual(expect.arrayContaining(proofs.map(proof => proof.drill)));
    for (const issue of result.issues) expect(issue.reason).toBe("missing proof");
  }, 30_000);

  it("cleans the drill database and stores after losing the idle control connection", async () => {
    const client = new Client({ host: postgres.PGHOST, port: Number(pgPort), database: "drills", user: "postgres" });
    await client.connect();
    try {
      let terminated = false;
      let name: string | undefined;
      disconnect = async () => {
        const active = await client.query("SELECT pid, datname FROM pg_stat_activity WHERE application_name='staging-123-2'");
        const control = active.rows.find(row => row.datname === "drills");
        name = active.rows.find(row => /^drill_[a-f0-9]{32}$/.test(row.datname))?.datname;
        if (control && name) terminated = (await client.query("SELECT pg_terminate_backend($1) AS killed", [control.pid])).rows[0].killed;
      };
      await expect(run(postgres)).rejects.toMatchObject({ code: 1 });
      expect(terminated).toBe(true);
      expect((await client.query("SELECT oid FROM pg_database WHERE datname=$1", [name])).rows).toEqual([]);
      verifyCleanup();
      expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
    } finally { await client.end(); }
  }, 30_000);

  it.each(["ok", "checkpoint", "occupied", "failure", "warnings", "unavailable", "hash", "ledger", "generation", "bytes", "delete"])(
    "verifies the restored edge matrix and cleans only this attempt (%s)", async fault => {
      edgeFault = fault;
      const current = prefix + "drill-10/";
      if (fault === "checkpoint") fail = "checkpoint";
      if (fault === "occupied") edge.r2.set(current + "head", { body: "", etag: '"old"' });
      mkdirSync(join(cwd, "rapt-private/dist/drills"), { recursive: true });
      writeFileSync(join(cwd, "rapt-private/dist/drills/edge.js"), `
        const fs = require("node:fs");
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        fs.writeFileSync("called", JSON.stringify(input));
        const fault = ${JSON.stringify(fault)};
        if (fault === "failure") process.exit(1);
        const cards = input.cards.map(({ copy_id, edition_id, state, bundle_sha256 }) => ({
          copy_id, edition_id, allowed: state === "allowed", detail: null, requests: 2,
          reason: state === "allowed" ? "active" : state,
          bundle_sha256: state === "allowed" ? bundle_sha256 : null,
          generation: input.generation, ledger: input.ledger,
        }));
        if (fault === "unavailable") cards[2].reason = "unavailable";
        if (fault === "hash") cards[0].bundle_sha256 = cards[1].bundle_sha256;
        if (fault === "ledger") cards[2].ledger.seq--;
        if (fault === "generation") cards[0].generation++;
        const warnings = fault === "warnings" ? { rejected: 1 } : {};
        console.log(JSON.stringify({ requests: 12, result: { warnings, cards } }));
      `);
      const child = run({ ...postgres, R2_BUCKET_EDGE: "edge-staging-abcdef", EDGE_PUBLIC_BASE_URL: "https://delivery.invalid/" }, true);
      if (fault === "ok") {
        const { stdout } = await child;
        const { result, requests } = JSON.parse(stdout);
        const input = JSON.parse(readFileSync(join(cwd, "rapt-private/called"), "utf8"));
        expect(input).toMatchObject({ prefix: current, ledger: { epoch: 1, seq: 20 }, generation: 1 });
        expect(input.cards).toMatchObject(["after", "before", "early", "late"].map(id => ({
          edition_id: id, copy_id: createHash("sha256").update("card-" + id).digest("hex"),
          bundle_sha256: createHash("sha256").update(id).digest("hex"),
          state: ["early", "late"].includes(id) ? "withdrawn_edition" : "allowed",
          bundle_url: "https://delivery.invalid/" + current + "bundles/" + id,
        })));
        expect(result).toEqual({ restored_restrictions_enforced: true, allowed_scan_resolves: true });
        expect(requests.edge).toBe(12 + edge.requests.length);
        for (const key of ["logA", "witnessB", "postgres"]) expect(requests[key]).toBeGreaterThan(0);
      } else {
        await expect(child).rejects.toMatchObject({ code: 1 });
      }
      if (fault === "checkpoint" || fault === "occupied") expect(readdirSync(join(cwd, "rapt-private"))).not.toContain("called");
      if (fault === "occupied") expect(edge.r2.has(current + "head")).toBe(true);
      else if (fault === "delete") expect(edge.r2.size).toBeGreaterThan(1);
      else expect([...edge.r2.keys()]).toEqual(["drills/123-1/providers/drill-10/keep"]);
      expect(fake.requests.some(r => r.key.includes("drill-10-") && r.key.includes("checkpoint-segments/"))).toBe(true);
      verifyCleanup();
    }, 30_000);

  it("withholds proof and cleans both stores after a damaged checkpoint", async () => {
    fail = "checkpoint";
    await expect(run(postgres)).rejects.toMatchObject({ code: 1 });
    expect(fake.requests.some(r => r.method === "GET" && r.key.includes("checkpoint-segments/"))).toBe(true);
    verifyCleanup();
    expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  }, 30_000);
}
