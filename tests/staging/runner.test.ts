import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, symlinkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { fitsDelete } from "./worker.js";
import { started, emptyPrefix, reportListings, transport } from "./stores.js";
import { StorageUnavailableError } from "../../src/storage/s3.js";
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
let shell: FakeShell;
let disconnect: (() => Promise<void>) | undefined;
const prefix = "drills/123-2/providers/";
let fail: "storage" | "witness" | "cancel" | "checkpoint" | "abort" | "cleanup" | "both" | "slow" | "tail" | "version" | undefined;
let outageUntil = 0;
const printCalls: string[] = [];
let deletionEntry: unknown;
let edgeFault: string | undefined;
let bundleCalls = 0;
let buckets: Record<string, FakeS3>;
let fault = "";
const calls: string[] = [];
const server = createServer(async (req, res) => {
  const agent = req.headers["x-fixture-role"] === "agent";
  const url = new URL(req.url!, "http://localhost");
  if (req.headers["x-fixture-host"] && !agent &&
      (url.pathname !== "/v9/projects/prj_fixture" || url.searchParams.has("rollbackInfo"))) return shell.handle(req, res);
  const project = url.pathname.match(/^\/v(9|10|1)\/projects\/(prj_agent|prj_fixture)(?:\/(promote|rollback)\/(dpl_agent|dpl_a))?$/);
  const bucket = url.pathname.split("/")[1]!.split("-")[0]!;
  const action = project ? project[3] ?? "read" : url.searchParams.has("prefix") ? "list" : req.method!;
  const name = project ? (project[2] === "prj_agent" ? "ownProject" : "vercel") : bucket;
  const call = (agent ? "agent" : "shop") + ":" + name + ":" + action;
  calls.push(call);
  const bytes = [];
  for await (const chunk of req) bytes.push(chunk);
  if (req.method === "PUT" && bucket === "log" && url.pathname.includes("/drill-08-deletion-active-worker/log/seq-")) {
    deletionEntry = JSON.parse(Buffer.concat(bytes).toString());
  }
  if (url.pathname.startsWith("/v4.0/")) {
    const path = url.pathname;
    printCalls.push(req.method + " " + path);
    const order = { id: "fixture", merchantReference: "drill8-123-2" };
    const stage = path.endsWith("orders") || fail === "cancel" ? "InProgress" : "Cancelled";
    return res.end(JSON.stringify(path.endsWith("actions") ? { outcome: "Ok", cancel: { isAvailable: "Yes" } }
      : path.endsWith("cancel") ? { outcome: "Cancelled" }
      : { outcome: path.endsWith("orders") ? "Created" : "Ok", order: { ...order, status: { stage } } }));
  }
  const reply = (status: number, body = "") => { res.writeHead(status); res.end(body); };
  if (agent && fault === "dead:" + name) return reply(403);
  if (agent && fault === "expired:" + name && calls.includes("agent:vercel:rollback")) return reply(403);
  if (project) {
    const own = name === "ownProject";
    const active = own ? "dpl_agent" : "dpl_" + shell.target;
    if (url.searchParams.get("teamId") !== "team_fixture" ||
        project[1] !== ({ read: "9", promote: "10", rollback: "1" } as Record<string, string>)[action] ||
        req.method !== (action === "read" ? "GET" : "POST")) return reply(400);
    if (action !== "read" && (project[4] !== active || Buffer.concat(bytes).toString() !== "{}")) return reply(400);
    if (agent && !own) {
      if (fault === "vercel unavailable") return reply(503);
      if (fault.startsWith("status:" + action + ":")) return reply(Number(fault.split(":")[2]));
      return reply(fault === call ? 200 : 404);
    }
    if (agent !== own) return reply(400);
    if (action !== "read") {
      if (fault === "wrong route:" + action) return reply(404);
      const code = action === "promote" ? "conflict" : "unprocessable_entity";
      return reply(action === "promote" ? 409 : 422, JSON.stringify({ error: { code: fault === "wrong code:" + action ? "other" : code } }));
    }
    const reads = calls.filter(c => c === call).length;
    const changed = fault === "changed:" + name && reads === (own ? 4 : 2);
    return reply(200, JSON.stringify({ id: project[2], targets: { production: { id: changed ? "dpl_other" : active } } }));
  }
  const witness = bucket === "history" || bucket === "ownhistory";
  const target = buckets[bucket];
  if (!target) return reply(400);
  if (bucket === "edge" && edgeFault) {
    if (req.method === "DELETE" && (edgeFault === "delete" || edgeFault === "failure+delete")) return reply(403);
    if (req.method === "GET" && url.pathname.includes("/bundles/")) {
      bundleCalls++;
      if (edgeFault === "expired") res.setHeader("x-fixture-timeout", "481");
      if (edgeFault === "bytes") return reply(200, "wrong");
      if (edgeFault === "limited" || (edgeFault === "retry" && bundleCalls === 1)) return reply(429);
    }
  }
  const path = url.pathname.replace(/^\/[^/]+/, witness ? "/history-staging" : "/log-staging") + url.search;
  const request = new Request((witness ? "https://witness.invalid" : "https://log.invalid") + path, {
    method: req.method, headers: req.headers as Record<string, string>,
    body: req.method === "PUT" ? Buffer.concat(bytes) : undefined,
  });
  if (agent && !bucket.startsWith("own") && fault !== call) {
    if (fault === "server error" && calls.filter(c => c === call).length === 1) return reply(503);
    if (fault === "media cleanup" && bucket === "media" && action === "DELETE") return reply(503);
    if (fault === "redirect") return reply(307);
    if (fault === "disconnect") return res.destroy();
    if (fault === "changed control" && action === "DELETE") await target.fetch(request);
    if (fault === "hidden version" && bucket === "history" && action === "PUT") {
      await target.fetch(request);
      target.addVersion(prefix + "drill-09-agent-isolation-negative/new", "", true);
    }
    if (fault === "missing") return reply(404);
    if (fault === "false denial" && action === "PUT") await target.fetch(request);
    return reply(403);
  }
  if (fault === "media cleanup" && bucket === "media" && req.method === "DELETE") {
    if (calls.filter(c => c === call).length === 1) return reply(503);
  }
  if (fault === "expired clear" && call === "agent:ownlog:list" && calls.filter(c => c === call).length === 3) {
    res.setHeader("x-fixture-timeout", "481");
  }
  if (fault === "agent delete unavailable" && call === "agent:ownhistory:DELETE" &&
      calls.filter(c => c === call).length === 1) return reply(503);
  if (fail === "slow" && witness) await new Promise(resolve => setTimeout(resolve, 600));
  // Exercise the carrier cleanup loop, after the single-attempt drill 09 controls.
  if (req.method === "DELETE" && ((fail === "tail" && path.includes("drill-07")) ||
      (fail === "version" && witness && path.includes("drill-02-")))) {
    fail = undefined;
    return res.writeHead(503).end();
  }
  if (!witness && req.method === "DELETE" && outageUntil) {
    if (outageUntil === -1) outageUntil = Date.now() + 5000;
    if (Date.now() < outageUntil) return res.writeHead(503).end();
  }
  const reject = (fail === "storage" && req.method === "PUT" && /drill-01.*(forward\/log|restore)/.test(path)) ||
    (fail === "witness" && req.method === "PUT" && witness) ||
    ((fail === "abort" || fail === "both") && req.method === "PUT" && /drill-06.*decisions/.test(path)) ||
    ((fail === "cleanup" || fail === "both") && req.method === "DELETE" && witness);
  if (disconnect && req.method === "PUT" && path.includes("drill-05")) {
    const interrupt = disconnect;
    disconnect = undefined;
    await interrupt();
  }
  const response = reject ? new Response("", { status: 403 }) : await target.fetch(request);
  if (fail === "checkpoint" && req.method === "GET" && path.includes("checkpoint-segments/")) {
    res.writeHead(200, { etag: '"invalid"' });
    return res.end("corrupt");
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
});

beforeEach(async () => {
  printCalls.length = 0;
  deletionEntry = undefined;
  cwd = tmp();
  fake = new FakeS3();
  calls.length = 0;
  fault = "";
  buckets = { log: fake, history: fake, media: new FakeS3(), edge: new FakeS3(),
    ownlog: new FakeS3(), ownhistory: new FakeS3() };
  edgeFault = undefined;
  bundleCalls = 0;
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

async function run(overrides = {}, scan: boolean | "bridge" | "worker-loopback" = false) {
  const keys = generateKeyPairSync("ed25519");
  const env = {
    ...testEnv(), RAPT_LIVE_STAGING: "1", RAPT_STORE_PREFIX: "drills/123-2/",
    R2_BUCKET_WAL: "log-staging-abcdef", WITNESS_B_BUCKET: "history-staging-abcdef",
    CLOUDFLARE_ACCOUNT_ID: "synthetic", WITNESS_B_REGION: "synthetic",
    R2_BUCKET_MEDIA: "media-staging-abcdef", R2_BUCKET_EDGE: "edge-staging-abcdef",
    AGENT_R2_ACCESS_KEY_ID: "fixture-agent", AGENT_R2_SECRET_ACCESS_KEY: "fixture-agent-value",
    AGENT_WITNESS_B_ACCESS_KEY_ID: "fixture-agent", AGENT_WITNESS_B_SECRET_ACCESS_KEY: "fixture-agent-value",
    AGENT_R2_BUCKET: "ownlog-staging-abcdef", AGENT_WITNESS_B_BUCKET: "ownhistory-staging-abcdef",
    AGENT_VERCEL_TOKEN: "fixture-agent", AGENT_VERCEL_PROJECT_ID: "prj_agent",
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
  if (scan === true) {
    const fixture = join(build, "tests/staging/scan-fixture.js");
    writeFileSync(fixture, `
      import { guard, cleanup, requests, failedResponse } from "./stores.js";
      import { publishRestoredCards } from "./postgres.js";
      guard();
      try {
        const result = await publishRestoredCards();
        console.log(JSON.stringify({ result, requests, failedResponse }));
      } catch (error) {
        console.error(failedResponse);
        throw error;
      } finally { await cleanup(); }
    `);
    return promisify(execFile)(process.execPath, [
      "--import", resolve("tests/staging/loopback.mjs"), fixture,
    ], { cwd, env, timeout: 20_000 });
  }
  return promisify(execFile)(process.execPath, [
    "--import", resolve("tests/staging/loopback.mjs"), join(build, "tests/staging", scan === "worker-loopback" ? "worker-loopback.js" : "run.js"),
  ], { env, cwd: scan === "bridge" || edgeFault === "proof" || edgeFault === "failure" || edgeFault === "failure+delete" ? cwd : undefined, timeout: fail === "slow" ? 240_000 : 45_000 });
}

function verifyCleanup() {
  expect([...fake.r2.keys()]).toEqual(["drills/123-1/providers/keep"]);
  expect(fake.versions.map(v => v.key)).toEqual(["drills/123-2/storage-drill/keep"]);
  for (const store of Object.values(buckets)) {
    if (store === fake) continue;
    expect(store.r2.size).toBe(0);
    expect(store.versions).toHaveLength(0);
  }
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
  if (initial === "b") {
    shell.target = shell.served = "b";
    shell.refusal = 401;
  }
  const { stdout, stderr } = await run();
  expect(stderr).toBe("");
  const { requests, removed } = JSON.parse(stdout);
  expect(shell.refused).toEqual(["GET", "POST"]);
  expect(shell.rollbacks).toBe(1);
  expect(fake.requests.some(r => r.method === "PUT" &&
    r.key.startsWith(prefix + "drill-04-ops-offline-litmus/incompatible/"))).toBe(true);
  expect(shell.starts).toEqual([initial, initial]);
  expect(shell.conflicts).toBe(5);
  expect(shell.served).toBe("a");
  const count = (...names: string[]) => calls.filter(call => names.includes(call.split(":")[1]!)).length;
  expect(requests).toEqual({ postgres: 0, edge: 0, print: 0, logA: count("log", "ownlog"), witnessB: count("history", "ownhistory"),
    media: count("media"), edgeStorage: count("edge"), vercel: shell.calls + count("vercel", "ownProject") });
  const denied = calls.filter(call => call.startsWith("agent:") && !call.startsWith("agent:own"));
  expect(denied).toEqual([
    ...["log", "history", "media", "edge"].flatMap(name => ["list", "GET", "PUT", "DELETE"].map(op => "agent:" + name + ":" + op)),
    "agent:vercel:read", "agent:vercel:promote", "agent:vercel:rollback",
  ]);
  expect(calls.filter(call => call.startsWith("shop:vercel:"))).toEqual(["shop:vercel:read", "shop:vercel:read"]);
  const before = calls.slice(0, calls.indexOf(denied[0]!));
  const after = calls.slice(calls.indexOf("agent:vercel:rollback") + 1);
  for (const controls of [before, after]) {
    for (const name of ["ownlog", "ownhistory"]) {
      for (const op of ["PUT", "GET", "DELETE"]) expect(controls).toContain("agent:" + name + ":" + op);
    }
    expect(controls.filter(c => c.startsWith("agent:ownProject:"))).toEqual(
      ["read", "promote", "rollback", "read"].map(op => "agent:ownProject:" + op));
  }
  expect(Math.max(requests.logA, requests.witnessB)).toBeLessThan(2000);
  expect(removed.witnessB).toBe(fake.requests.filter(r => r.witness && r.method === "PUT").length + 2);
  expect(removed.media).toBe(1);
  expect(removed.edgeStorage).toBe(1);
  expect(removed.logA).toBeGreaterThan(0);
  const writes = fake.requests.filter(r => r.method === "PUT" && r.key.includes("drill-02-"));
  expect(writes.some(r => r.key.endsWith("/decisions/late.json"))).toBe(false);
  expect(writes.filter(r => r.key.includes("/log/seq-"))).toHaveLength(5);
  expect(fake.requests.filter(r => r.method === "PUT" && /drill-06.*witness\/0+3.json/.test(r.key))).toHaveLength(2);
  verifyCleanup();
  const dir = join(cwd, "provider-proofs");
  const files = readdirSync(dir).filter(name => name.startsWith("drill-")).sort();
  expect(files.map(name => name.slice(6, 8))).toEqual(["01", "02", "04", "06", "07", "09"]);
  const proofs = [];
  for (const name of files) {
    const body = readFileSync(join(dir, name), "utf8");
    expect(body).not.toMatch(/fixture|prj_|dpl_|vercel\.app|synthetic|staging|\.invalid|drills\//);
    const proof = JSON.parse(body);
    if (proof.drill === "drill-04-ops-offline-litmus") {
      expect(proof.checks).toEqual({ offline_rollback: true, incompatible_shell_refused: true });
      expect(proof.requests.vercel).toBeGreaterThan(0);
    }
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

it("drops the restore time allowance before the second shell drill", async () => {
  shell.expireAfterRestore = true;
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("drill-01-vercel-settlement") });
  expect(shell.starts).toEqual(["a", "a"]);
  expect(shell.refused).toEqual([]);
  verifyCleanup();
}, 30_000);

it.each(["a", "b"])("restores %s after losing the rollback response", async initial => {
  shell.target = shell.served = initial;
  shell.failAfterRollback = true;
  const start = Date.now();
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(shell.rollbacks).toBe(1);
  expect(Date.now() - start).toBeGreaterThanOrEqual(10_000);
  expect(shell.served).toBe(initial);
  expect(shell.target).toBe(initial);
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  verifyCleanup();
}, 30_000);

it.each([
  "expired:ownlog", "expired:ownhistory", "expired:ownProject",
  "changed:vercel", "changed:ownProject", "wrong route:promote", "wrong route:rollback",
  "wrong code:promote", "wrong code:rollback", "status:promote:409", "status:rollback:422", "status:read:429",
  "dead:ownlog", "dead:ownhistory", "dead:ownProject",
  "agent:log:list", "agent:history:PUT", "agent:media:GET", "agent:edge:DELETE",
  "agent:vercel:read", "agent:vercel:promote", "agent:vercel:rollback",
  "agent delete unavailable", "server error", "vercel unavailable", "redirect", "disconnect", "missing", "false denial", "hidden version", "changed control",
])("withholds all proofs and cleans drill 09 after %s", async reason => {
  shell.delay = 1;
  fault = reason;
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("drill-09-agent-isolation-negative") });
  if (reason.startsWith("agent:")) expect(calls).toContain(reason);
  if (reason.startsWith("dead:")) expect(calls.some(c => c.startsWith("agent:log:"))).toBe(false);
  if (reason === "server error") expect(calls.filter(c => c === "agent:log:list")).toHaveLength(1);
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  verifyCleanup();
}, 30000);

it("screens proofs before writing them or emitting a digest", async () => {
  await expect(run({ AGENT_R2_SECRET_ACCESS_KEY: "authorized_controls_passed" })).rejects.toMatchObject({ code: 1 });
  expect(calls).toContain("agent:vercel:rollback");
  expect(readdirSync(cwd)).toEqual(["provider-proofs"]);
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  verifyCleanup();
}, 30000);

it("keeps restricted settings out of the crash writer", async () => {
  // The preload aborts in the real child on any forbidden setting, including unlisted ones.
  shell.delay = 1;
  const result = await run({ AGENT_EXTRA: "fixture", VERCEL_EXTRA: "fixture" });
  expect(result.stderr).toBe("");
  expect(readdirSync(join(cwd, "provider-proofs")).some(file => file.startsWith("drill-02-"))).toBe(true);
}, 30_000);

it("retries a media cleanup DELETE after 503 even when the drill fails", async () => {
  shell.delay = 1;
  fault = "media cleanup";
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("media HTTP 503") });
  expect(calls.filter(c => c === "shop:media:DELETE")).toHaveLength(2);
  verifyCleanup();
}, 30_000);

it("skips the drill 09 cleanup list after second 480", async () => {
  shell.delay = 1;
  fault = "expired clear";
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("drill-09-agent-isolation-negative") });
  expect(calls.filter(c => c === "agent:ownlog:list")).toHaveLength(3);
  verifyCleanup();
}, 30_000);

it("omits unexpected Content-Length values from the summary", async () => {
  const file = join(cwd, "summary");
  vi.stubEnv("GITHUB_STEP_SUMMARY", file);
  vi.stubGlobal("fetch", async () => new Response(null, { headers: { "content-length": "unexpected" } }));
  try {
    await transport("logA").fetch(new Request("https://fixture.invalid/?prefix=sample"));
    reportListings();
    expect(readFileSync(file, "utf8")).toContain("logA last list Content-Length other");
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});

it("stops a prefix clear at its own deadline and cancels the listing", async () => {
  const list = vi.fn(async (_prefix, _versions, _marker, signal) => {
    await once(signal, "abort");
    throw new StorageUnavailableError();
  });
  await expect(emptyPrefix({ list, request: vi.fn() }, "edge", Date.now() + 50)).rejects.toThrow();
  expect(list).toHaveBeenCalledTimes(1);
  expect(list.mock.calls[0]![3].aborted).toBe(true);
});

it("passes the cleanup deadline to a pending DELETE", async () => {
  const request = vi.fn(async (_method, _key, options) => {
    expect(options.signal).toBeInstanceOf(AbortSignal);
    await once(options.signal, "abort");
    throw new StorageUnavailableError();
  });
  const list = async () => [{ key: "control", deleted: false }];
  await expect(emptyPrefix({ list, request }, "edge", Date.now() + 100)).rejects.toThrow(StorageUnavailableError);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]![2].signal.aborted).toBe(true);
});

it("backs off across cleanup passes until all versions are confirmed absent", async () => {
  const waits: number[] = [];
  const versions = Array.from({ length: 11 }, (_, i) => ({ key: "control", versionId: String(i), deleted: false }));
  await emptyPrefix({
    async list() { return [...versions]; },
    async request(_method, _key, options) {
      if (waits.reduce((sum, n) => sum + n, 0) < 3000) throw new StorageUnavailableError();
      versions.splice(versions.findIndex(item => item.versionId === options?.query?.versionId), 1);
      return { status: 204, headers: new Headers(), body: "" };
    },
  }, "witnessB", undefined, async ms => { waits.push(ms); });
  expect(waits).toEqual([250, 500, 1000, 2000]);
  expect(versions).toHaveLength(0);
});

it.each(["AGENT_R2_ACCESS_KEY_ID", "AGENT_R2_SECRET_ACCESS_KEY", "AGENT_R2_BUCKET",
  "AGENT_WITNESS_B_ACCESS_KEY_ID", "AGENT_WITNESS_B_SECRET_ACCESS_KEY", "AGENT_WITNESS_B_BUCKET",
  "AGENT_VERCEL_TOKEN", "AGENT_VERCEL_PROJECT_ID",
  "R2_BUCKET_MEDIA", "R2_BUCKET_EDGE"])("only drill 09 fails for missing %s", async key => {
  shell.delay = 1;
  const { stderr } = await run({ [key]: "" });
  expect(stderr.trim()).toBe("Provider drill failed: drill-09-agent-isolation-negative missing " + key);
  expect(calls.some(c => c.startsWith("agent:"))).toBe(false);
  const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
  const result = providerEvidence(cwd, {
    GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "a".repeat(40),
    PROVIDERS_OUTCOME: "success", PROVIDER_DIGEST: readFileSync(join(cwd, "out"), "utf8").trim().slice(7),
  }, () => {});
  expect(result.accepted.map((name: string) => name.slice(6, 8))).toEqual(["01", "02", "04", "06", "07"]);
  expect(result.issues).toContainEqual({ drill: "drill-09-agent-isolation-negative", reason: "missing proof" });
  verifyCleanup();
}, 30_000);

it.each([[403, "GET"], [403, "POST"], [401, "POST"]] as const)("rejects an unrelated %i for %s", async (status, method) => {
  shell.refusal = status;
  shell.missingInvalidToken = method;
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("drill-01-vercel-settlement") });
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  expect(shell.refused).toContain(method);
  expect(shell.served).toBe("a");
  verifyCleanup();
}, 30_000);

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
}, 30_000);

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
  { AGENT_R2_BUCKET: "log-staging-abcdef" }, { AGENT_WITNESS_B_BUCKET: "history-staging-abcdef" },
  { AGENT_VERCEL_TOKEN: "synthetic" }, { AGENT_VERCEL_PROJECT_ID: "prj_fixture" },
  { AGENT_VERCEL_PROJECT_ID: "prj_other" },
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

it("reserves settlement and cleanup time even with two full delete attempts", () => {
  expect(fitsDelete(started + 315_000, 1250, 1520)).toBe(true);
  expect(fitsDelete(started + 375_000, 1499, 1599)).toBe(true);
  expect(fitsDelete(started + 375_001, 1499, 1599)).toBe(false);
  expect(fitsDelete(started, 1500, 0)).toBe(false);
  expect(fitsDelete(started, 0, 1600)).toBe(false);
});

const pgPort = process.env.RAPT_TEST_PG_PORT;
if (!pgPort) console.warn("Skipping loopback Postgres drills 03, 05 and 08 without RAPT_TEST_PG_PORT");
if (pgPort) {
  const postgres = { PGHOST: "127.0.0.1", PGPORT: pgPort, PGDATABASE: "drills", PGUSER: "postgres" };
  const media = "synthetic.r2.cloudflarestorage.com/media-staging-abcdef/";
  const worker = (settings = {}) => run({ ...postgres, PRODIGI_API_KEY: "synthetic", R2_BUCKET_MEDIA: "media-staging-abcdef",
    PRINT_ASSET_ALLOWED_HOSTS: media + "drills/123-2/orders/", GITHUB_STEP_SUMMARY: join(cwd, "summary"), ...settings }, "worker-loopback");
  it("fences a paused submit and cancels the accepted order through pg-boss", async () => {
    const client = new Client({ host: postgres.PGHOST, port: Number(pgPort), database: "drills", user: "postgres" });
    await client.connect();
    const { stdout } = await (async () => {
      try {
        await client.query(`CREATE TABLE drill_deletion_runs (order_id text primary key, listing jsonb)`);
        try {
          await client.query(`INSERT INTO drill_deletion_runs VALUES ('drill8-123-2',
            '{"uploads":1,"objects":2,"uploadPages":3,"objectPages":4}')`);
          return await worker();
        } finally { await client.query("DROP TABLE drill_deletion_runs"); }
      } finally { await client.end(); }
    })();
    const { checks, requests, calls } = JSON.parse(stdout);
    expect(checks).toEqual({ worker_fenced: true, delete_restriction_witnessed: true,
      objects_and_versions_absent: true, receipt_provisional_while_vendor_outstanding: true });
    expect(calls).toEqual(["prepare", "begin", "delete", "cleanup"]);
    expect(deletionEntry).toMatchObject({ op_type: "DELETE_ORDER", payload: { order_id: "drill8-123-2", generation: 2 } });
    expect(printCalls).toEqual(["POST /v4.0/orders", "GET /v4.0/orders/fixture/actions",
      "POST /v4.0/orders/fixture/actions/cancel", "GET /v4.0/orders/fixture"]);
    expect(readFileSync(join(cwd, "summary"), "utf8")).toContain("limits shortened for the drill, no upload link was issued");
    expect(requests.print).toBe(printCalls.length);
    expect(readFileSync(join(cwd, "summary"), "utf8")).toContain("uploads 1 on 3 pages, objects 2 on 4 pages");
    expect(requests.postgres).toBeGreaterThan(50);
    expect(requests.logA).toBe(fake.requests.filter(r => !r.witness).length + 6);
    expect(requests.witnessB).toBe(fake.requests.filter(r => r.witness).length);
    verifyCleanup();
  }, 30_000);
  it("repeats a failed delete once and counts both attempts", async () => {
    const { stdout } = await worker({ FAIL_CHILD: "once", GITHUB_STEP_SUMMARY: "", LATER_HEAD: "1" });
    const { calls, requests } = JSON.parse(stdout);
    expect(calls).toEqual(["prepare", "begin", "delete", "delete", "cleanup"]);
    expect(requests.logA).toBe(fake.requests.filter(r => !r.witness).length + 6 + 38);
    expect(requests.postgres).toBeGreaterThan(200);
    expect(requests.postgres).toBeLessThan(1900);
    verifyCleanup();
  }, 30_000);
  it("reuses the witnessed deletion sequence and hash after a later ledger entry", async () => {
    const { stdout } = await worker({ LATER_HEAD: "1", GITHUB_STEP_SUMMARY: "" });
    expect(JSON.parse(stdout).checks.delete_restriction_witnessed).toBe(true);
    expect(fake.requests.some(r => r.method === "PUT" && /drill-08.*log\/seq-0+2.json/.test(r.key))).toBe(true);
    verifyCleanup();
  }, 30_000);
  it.each(["", "drills/123-1/orders/"])("rejects a missing run scope before preparing media (%s)", async folder => {
    await expect(worker({ PRINT_ASSET_ALLOWED_HOSTS: media + folder })).rejects.toMatchObject({ code: 1 });
    expect(readdirSync(cwd)).not.toContain("ops");
    expect(printCalls).toEqual([]);
  }, 15_000);
  it("runs media cleanup when Postgres refuses the connection before prepare", async () => {
    await expect(worker({ PGOPTIONS: "-c invalid_drill_setting=1" })).rejects.toMatchObject({ code: 1, stdout: "" });
    expect(readFileSync(join(cwd, "ops"), "utf8")).toBe("cleanup\n");
    expect(printCalls).toEqual([]);
  }, 15_000);
  it("cleans up without submitting another order's artwork in the same run", async () => {
    await expect(worker({ WRONG_ORDER: "1" })).rejects.toMatchObject({ code: 1, stdout: "" });
    expect(readFileSync(join(cwd, "ops"), "utf8")).toBe("prepare\ncleanup\n");
    expect(printCalls).toEqual([]);
  }, 15_000);
  it("refuses a callback before uploading or printing", async () => {
    await expect(worker({ PRINT_CALLBACK_BASE_URL: "https://fixture.invalid" })).rejects.toMatchObject({ code: 1 });
    expect(readdirSync(cwd)).not.toContain("ops");
    expect(printCalls).toEqual([]);
  });
  it("rejects a non-sandbox endpoint before placing an order", async () => {
    await expect(worker({ PRODIGI_BASE_URL: "https://api.prodigi.com/v4.0" })).rejects.toMatchObject({ code: 1 });
    expect(printCalls).toEqual([]);
  });
  it.each(["receipt", "witness", "unwitnessed", "late", "budget", "db", "writer", "cancel", "prepare", "begin", "generation", "delete", "cleanup"] as const)(
    "withholds proof and cleans up on failed %s", async failure => {
      if (failure === "witness" || failure === "cancel") fail = failure;
      // The fault alone must withhold proof, even without the optional listing summary.
      const result = worker({
        FAIL_CHILD: failure, FAIL_RECEIPT: failure === "receipt" ? "1" : "",
        ...(["late", "unwitnessed", "db", "writer"].includes(failure) && { GITHUB_STEP_SUMMARY: "" }),
      });
      await expect(result).rejects.toMatchObject({ code: 1, stdout: "" });
      await expect(result).rejects.toMatchObject({ stderr: expect.not.stringContaining("sensitive connection detail") });
      const opsByFailure: Record<string, string> = { receipt: "delete", generation: "begin", budget: "delete" };
      const operation = opsByFailure[failure] ?? failure;
      if (["prepare", "begin", "delete", "cleanup"].includes(operation)) {
        await expect(result).rejects.toMatchObject({ stderr: expect.stringContaining("private " + operation + "\n") });
      }
      const ops = readFileSync(join(cwd, "ops"), "utf8").trim().split("\n");
      expect(ops.at(-1)).toBe("cleanup");
      if (failure === "budget") expect(ops).toEqual(["prepare", "begin", "delete", "cleanup"]);
      if (failure === "delete") expect(ops).toEqual(["prepare", "begin", "delete", "delete", "cleanup"]);
      for (const op of ["prepare", "begin", "cleanup"]) expect(ops.filter(x => x === op).length).toBeLessThanOrEqual(1);
      expect(readdirSync(cwd)).not.toContain("summary");
      if (failure === "begin" || failure === "generation") {
        expect(fake.requests.some(r => r.method === "PUT")).toBe(false);
        expect(ops).not.toContain("delete");
      }
      if (failure === "witness" || failure === "unwitnessed") expect(ops).not.toContain("delete");
      if (failure === "prepare") expect(printCalls).toEqual([]);
      else expect(printCalls).toContain("POST /v4.0/orders/fixture/actions/cancel");
      verifyCleanup();
    }, 30_000);

  it.each([true, false])("retains nine proofs and counts each delta once with private deletion child present=%s", async present => {
    symlinkSync(resolve("docs"), join(cwd, "docs"), "dir");
    mkdirSync(join(cwd, "rapt-private/dist/drills"), { recursive: true });
    writeFileSync(join(cwd, "rapt-private/dist/drills/edge.js"), `
      const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const cards = input.cards.map(({ copy_id, edition_id, state, bundle_sha256 }) => ({
        copy_id, edition_id, allowed: state === "allowed", detail: null, requests: 2,
        reason: state === "allowed" ? "active" : state,
        bundle_sha256: state === "allowed" ? bundle_sha256 : null,
        generation: input.generation, ledger: input.ledger,
      }));
      console.log(JSON.stringify({ requests: 9, result: { warnings: {}, cards } }));
    `);
    if (present) writeFileSync(join(cwd, "rapt-private/dist/drills/deletion.js"), `
      const fs = require("node:fs");
      const { op, ledger, vendor, vendorOrderId, generation, orderId } = JSON.parse(fs.readFileSync(0, "utf8"));
      if (orderId !== "drill8-123-2" || generation !== 1 || process.env.PRODIGI_API_KEY || !process.env.PGHOST) process.exit(1);
      if (op === "delete" && (vendor !== "prodigi" || vendorOrderId !== "fixture" || ledger.seq !== 1 || !ledger.headHash)) process.exit(1);
      fs.appendFileSync("operations", op + " ");
      const result = op === "prepare" ? {
        artworkUrl: "https://synthetic.r2.cloudflarestorage.com/media-staging-abcdef/drills/123-2/orders/drill8-123-2/artwork.jpg", artworkSha256: "a".repeat(64),
        artworkExpiresAt: new Date(Date.now() + 172800000).toISOString(),
      } : op === "begin" ? { generation: 2 } : op === "cleanup" ? {} : {
        ticketId: "fixture", expectedCompletionDays: 30, objects_and_versions_absent: true,
        receipt_provisional_while_vendor_outstanding: true,
      };
      console.log(JSON.stringify({ requests: { logA: op === "begin" ? 0 : 2, postgres: op === "cleanup" ? 0 : 3 }, result }));
    `);
    const { stdout, stderr } = await run({ ...postgres, GITHUB_ACTIONS: "true", PRODIGI_API_KEY: "synthetic",
      EDGE_PUBLIC_BASE_URL: "https://delivery.invalid/" }, "bridge");
    expect(stderr).toBe(present ? "" : "Provider drill failed: drill-08-deletion-active-worker missing deletion.js\n");
    if (present) {
      expect(readFileSync(join(cwd, "rapt-private/operations"), "utf8")).toBe("prepare begin delete cleanup ");
    } else expect(printCalls).toEqual([]);
    const { requests } = JSON.parse(stdout);
    expect(requests.logA).toBe(calls.filter(call => ["log", "ownlog"].includes(call.split(":")[1]!)).length + (present ? 6 : 0));
    expect(requests.print).toBe(printCalls.length);
    const { providerEvidence } = await import(/* @vite-ignore */ resolve("docs/ops/provider-evidence.mjs"));
    const result = providerEvidence(cwd, {
      GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "a".repeat(40),
      PROVIDERS_OUTCOME: "success", PROVIDER_DIGEST: readFileSync(join(cwd, "out"), "utf8").trim().slice(7),
    }, () => {});
    expect(result.accepted.map((name: string) => name.slice(6, 8))).toEqual(
      ["01", "02", "03", "04", "05", "06", "07", ...(present ? ["08"] : []), "09", "10"]);
    expect(result.issues).toEqual(present ? [] : [{ drill: "drill-08-deletion-active-worker", reason: "missing proof" }]);
    verifyCleanup();
  }, 45_000);

  it("proves withdrawal and restoration with local Postgres", async () => {
    const { stdout } = await run({ ...postgres, GITHUB_STEP_SUMMARY: join(cwd, "summary") });
    const summary = readFileSync(join(cwd, "summary"), "utf8");
    for (const provider of ["logA", "witnessB"]) expect(summary).toContain(provider + " last list Content-Length");
    expect(summary).not.toContain("drills/");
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
    expect(result.accepted.map((name: string) => name.slice(6, 8))).toEqual(["01", "02", "03", "04", "05", "06", "07", "09"]);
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

  it("retains other proofs when the public address is missing", async () => {
    shell.delay = 1;
    const { stderr } = await run({ ...postgres, GITHUB_ACTIONS: "true", EDGE_PUBLIC_BASE_URL: "" });
    expect(stderr.trim().split("\n")).toEqual([
      "Provider drill failed: drill-10-scan-matrix-dr-restore missing EDGE_PUBLIC_BASE_URL",
      "Provider drill failed: drill-08-deletion-active-worker missing PRODIGI_API_KEY",
    ]);
    expect(readdirSync(join(cwd, "provider-proofs")).map(name => name.slice(6, 8)).sort())
      .toEqual(["01", "02", "03", "04", "05", "06", "07", "09"]);
    verifyCleanup();
  }, 30_000);

  it.each(["ok", "retry", "limited", "expired", "proof", "undercount", "under-retry", "checkpoint", "occupied", "failure", "failure+delete", "warnings", "unavailable", "hash", "ledger", "generation", "bytes", "delete"])(
    "verifies the restored edge matrix and cleans only this attempt (%s)", async fault => {
      edgeFault = fault;
      const edge = buckets.edge!;
      edge.r2.set("drills/123-1/providers/drill-10/keep", { body: "", etag: '"keep"' });
      const childFailure = fault === "failure" || fault === "failure+delete";
      const deleteFailure = fault === "expired" || fault === "delete" || fault === "failure+delete";
      const fullRunner = fault === "proof" || childFailure;
      if (fullRunner) symlinkSync(resolve("docs"), join(cwd, "docs"), "dir");
      const current = prefix + "drill-10/";
      if (fault === "checkpoint") fail = "checkpoint";
      if (fault === "occupied") edge.r2.set(current + "head", { body: "", etag: '"old"' });
      mkdirSync(join(cwd, "rapt-private/dist/drills"), { recursive: true });
      writeFileSync(join(cwd, "rapt-private/dist/drills/edge.js"), `
        const fs = require("node:fs");
        const input = JSON.parse(fs.readFileSync(0, "utf8"));
        fs.writeFileSync("called", JSON.stringify(input));
        const fault = ${JSON.stringify(fault)};
        if (${childFailure}) {
          console.error("Edge drill failed: R2 get failed: 200 NoUsableETag");
          process.exit(1);
        }
        const cards = input.cards.map(({ copy_id, edition_id, state, bundle_sha256 }) => ({
          copy_id, edition_id, allowed: state === "allowed", detail: null, requests: 2,
          reason: state === "allowed" ? "active" : state,
          bundle_sha256: state === "allowed" ? bundle_sha256 : null,
          generation: input.generation, ledger: input.ledger,
        }));
        if (fault === "unavailable") cards[1].reason = "unavailable";
        if (fault === "hash") cards[0].bundle_sha256 = cards[1].bundle_sha256;
        if (fault === "ledger") cards[1].ledger.seq--;
        if (fault === "generation") cards[0].generation++;
        const warnings = fault === "warnings" ? { rejected: 1 } : {};
        if (fault === "under-retry") fs.writeSync(3, "R");
        console.log(JSON.stringify({ requests: fault.startsWith("under") ? 8 : 9, result: { warnings, cards } }));
      `);
      const child = run({ ...postgres, R2_BUCKET_EDGE: "edge-staging-abcdef", EDGE_PUBLIC_BASE_URL: "https://delivery.invalid/" }, !fullRunner);
      if (fault === "proof") {
        const { stdout } = await child;
        const proof = JSON.parse(readFileSync(join(cwd, "provider-proofs/drill-10-scan-matrix-dr-restore.json"), "utf8"));
        expect(proof.adapters.edge).toBe("edge-delivery");
        expect(proof.checks).toEqual({ restored_restrictions_enforced: true, allowed_scan_resolves: true });
        expect(proof.requests.edge).toBe(JSON.parse(stdout).requests.edge);
        expect(proof.requests.edge).toBeGreaterThan(9);
      } else if (childFailure) {
        await expect(child).rejects.toMatchObject({
          code: 1,
          stderr: "Provider drill failed: drill-10-scan-matrix-dr-restore Edge drill failed: R2 get failed: 200 NoUsableETag\n" +
            (deleteFailure ? "Provider drill failed: drill-10-scan-matrix-dr-restore edge cleanup failed\n" : ""),
        });
        expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
      } else if (["ok", "occupied", "retry"].includes(fault)) {
        const { stdout } = await child;
        const { result, requests, failedResponse } = JSON.parse(stdout);
        if (fault === "retry") expect(failedResponse).toBe("");
        const input = JSON.parse(readFileSync(join(cwd, "rapt-private/called"), "utf8"));
        expect(input).toMatchObject({ prefix: current, ledger: { epoch: 1, seq: 20 }, generation: 1 });
        expect(input.cards).toMatchObject(["before", "late"].map(id => ({
          edition_id: id, copy_id: createHash("sha256").update("card-" + id).digest("hex"),
          bundle_sha256: createHash("sha256").update(id).digest("hex"),
          state: ["early", "late"].includes(id) ? "withdrawn_edition" : "allowed",
          bundle_url: "https://delivery.invalid/" + current + "bundles/" + id,
        })));
        expect(result).toEqual({ restored_restrictions_enforced: true, allowed_scan_resolves: true });
        expect(requests.edge).toBe(9 + calls.filter(call => call.startsWith("shop:edge:")).length);
        expect(bundleCalls).toBe(fault === "retry" ? 2 : 1);
        for (const key of ["logA", "witnessB", "postgres"]) expect(requests[key]).toBeGreaterThan(0);
      } else {
        await expect(child).rejects.toMatchObject({ code: 1 });
      }
      if (fault === "checkpoint") expect(readdirSync(join(cwd, "rapt-private"))).not.toContain("called");
      if (fault === "limited") {
        expect(bundleCalls).toBe(2);
        await expect(child).rejects.toMatchObject({ stderr: expect.stringContaining("edge HTTP 429") });
      }
      if (fault === "expired") {
        expect(bundleCalls).toBe(1);
        expect(calls.filter(c => c === "shop:edge:list")).toHaveLength(1);
      }
      if (deleteFailure) expect(edge.r2.has(current + "bundles/before")).toBe(true);
      else expect([...edge.r2.keys()]).toEqual(["drills/123-1/providers/drill-10/keep"]);
      expect(fake.requests.some(r => r.key.includes("drill-10-") && r.key.includes("checkpoint-segments/"))).toBe(true);
      edge.r2.delete("drills/123-1/providers/drill-10/keep");
      if (!deleteFailure) verifyCleanup();
    }, 30_000);

  it("withholds proof and cleans both stores after a damaged checkpoint", async () => {
    fail = "checkpoint";
    await expect(run(postgres)).rejects.toMatchObject({ code: 1 });
    expect(fake.requests.some(r => r.method === "GET" && r.key.includes("checkpoint-segments/"))).toBe(true);
    verifyCleanup();
    expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  }, 30_000);
}
