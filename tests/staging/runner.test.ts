import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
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
const prefix = "drills/123-2/providers/";
let fail: "abort" | "cleanup" | undefined;
let buckets: Record<string, FakeS3>;
let fault = "";
const calls: string[] = [];
const server = createServer(async (req, res) => {
  const agent = req.headers["x-fixture-role"] === "agent";
  const url = new URL(req.url!, "http://localhost");
  const project = url.pathname.match(/^\/v(9|10|1)\/projects\/(prj_\w+)(?:\/(promote|rollback)\/(dpl_fixture))?$/);
  const bucket = url.pathname.split("/")[1]!.split("-")[0]!;
  const action = project ? project[3] ?? "read" : url.searchParams.has("prefix") ? "list" : req.method!;
  const name = project ? (project[2] === "prj_agent" ? "ownProject" : "vercel") : bucket;
  const call = (agent ? "agent" : "shop") + ":" + name + ":" + action;
  calls.push(call);
  const bytes = [];
  for await (const chunk of req) bytes.push(chunk);
  const reply = (status: number, body = "") => { res.writeHead(status); res.end(body); };
  if (agent && fault === "dead:" + name) return reply(403);
  if (project) {
    if (url.searchParams.get("teamId") !== "team_fixture" || project[1] !== ({ read: "9", promote: "10", rollback: "1" } as Record<string, string>)[action] ||
        req.method !== (action === "read" ? "GET" : "POST")) return reply(400);
    if (agent && name === "vercel") {
      if (fault === "vercel unavailable") return reply(503);
      return reply(fault === call ? 200 : 404);
    }
    if (action !== "read" || agent !== (name === "ownProject")) return reply(400);
    return reply(200, JSON.stringify({ id: project[2], targets: { production: { id: "dpl_fixture" } } }));
  }
  const witness = bucket === "history" || bucket === "ownhistory";
  const target = buckets[bucket];
  if (!target) return reply(400);
  const path = url.pathname.replace(/^\/[^/]+/, witness ? "/history-staging" : "/log-staging") + url.search;
  const request = new Request((witness ? "https://witness.invalid" : "https://log.invalid") + path, {
    method: req.method, headers: req.headers as Record<string, string>,
    body: req.method === "PUT" ? Buffer.concat(bytes) : undefined,
  });
  if (agent && !bucket.startsWith("own") && fault !== call) {
    if (fault === "server error" && calls.filter(c => c === call).length === 1) return reply(503);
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
  const reject = (fail === "abort" && req.method === "PUT" && /drill-06.*decisions/.test(path)) ||
    (fail === "cleanup" && req.method === "DELETE" && witness);
  const response = reject ? new Response("", { status: 403 }) : await target.fetch(request);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(await response.text());
});

beforeEach(async () => {
  cwd = tmp();
  fake = new FakeS3();
  calls.length = 0;
  fault = "";
  buckets = { log: fake, history: fake, media: new FakeS3(), edge: new FakeS3(),
    ownlog: new FakeS3(), ownhistory: new FakeS3() };
  fail = undefined;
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

async function run(overrides = {}) {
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
    VERCEL_TOKEN: "fixture-shop", VERCEL_PROJECT_ID: "prj_shop", VERCEL_PRODUCTION_PROJECT_ID: "prj_excluded",
    VERCEL_TEAM_ID: "team_fixture",
    WAL_CHECKPOINT_LEDGER_ID: "synthetic",
    WAL_CHECKPOINT_PRIVATE_KEY_PEM: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    WAL_CHECKPOINT_PUBLIC_KEY_PEM: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    SUITE: "all", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "a".repeat(40),
    GITHUB_REF: "refs/heads/main", RUNNER_TEMP: cwd, GITHUB_OUTPUT: join(cwd, "out"),
    FAKE_PORT: String((server.address() as AddressInfo).port), ...overrides,
  };
  for (const key of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY"] as const) {
    env[key] = "synthetic";
  }
  return promisify(execFile)(process.execPath, [
    "--import", resolve("tests/staging/loopback.mjs"), join(build, "tests/staging/run.js"),
  ], { env, timeout: 20_000 });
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

it("recovers after process exit and submits the four proofs to the gate", async () => {
  const { stdout, stderr } = await run();
  expect(stderr).toBe("");
  const { requests, removed } = JSON.parse(stdout);
  const count = (...names: string[]) => calls.filter(call => names.includes(call.split(":")[1]!)).length;
  expect(requests).toEqual({ logA: count("log", "ownlog"), witnessB: count("history", "ownhistory"),
    media: count("media"), edgeStorage: count("edge"), vercel: count("vercel", "ownProject") });
  const denied = calls.filter(call => call.startsWith("agent:") && !call.startsWith("agent:own"));
  expect(denied).toEqual([
    ...["log", "history", "media", "edge"].flatMap(name => ["list", "GET", "PUT", "DELETE"].map(op => "agent:" + name + ":" + op)),
    "agent:vercel:read", "agent:vercel:promote", "agent:vercel:rollback",
  ]);
  expect(calls.filter(call => call.startsWith("shop:vercel:"))).toEqual(["shop:vercel:read", "shop:vercel:read"]);
  for (const name of ["ownlog", "ownhistory"]) {
    const before = calls.slice(0, calls.indexOf(denied[0]!));
    for (const op of ["PUT", "GET", "DELETE"]) expect(before).toContain("agent:" + name + ":" + op);
    expect(before).toContain("agent:ownProject:read");
  }
  expect(Math.max(requests.logA, requests.witnessB)).toBeLessThan(2000);
  expect(removed.witnessB).toBe(fake.requests.filter(r => r.witness && r.method === "PUT").length + 1);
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
  expect(files.map(name => name.slice(6, 8))).toEqual(["02", "06", "07", "09"]);
  const proofs = [];
  for (const name of files) {
    const body = readFileSync(join(dir, name), "utf8");
    expect(body).not.toMatch(/synthetic|fixture|prj_|staging|invalid|drills\//);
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

it.each([
  "dead:ownlog", "dead:ownhistory", "dead:ownProject",
  "agent:log:list", "agent:history:PUT", "agent:media:GET", "agent:edge:DELETE",
  "agent:vercel:read", "agent:vercel:promote", "agent:vercel:rollback",
  "server error", "vercel unavailable", "redirect", "disconnect", "missing", "false denial", "hidden version", "changed control",
])("withholds all proofs and cleans drill 09 after %s", async reason => {
  fault = reason;
  await expect(run()).rejects.toMatchObject({ code: 1 });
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

it("cleans the entire provider prefix on drill failure", async () => {
  fail = "abort";
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(fake.requests.some(req => req.witness && req.method === "DELETE")).toBe(true);
  verifyCleanup();
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
});
it("refuses proof when cleanup cannot remove versions", async () => {
  fail = "cleanup";
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(fake.versions.length).toBeGreaterThan(1);
  expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
});
it.each([
  { AGENT_R2_BUCKET: "log-staging-abcdef" }, { AGENT_WITNESS_B_BUCKET: "history-staging-abcdef" },
  { AGENT_VERCEL_TOKEN: "fixture-shop" }, { AGENT_VERCEL_PROJECT_ID: "prj_shop" },
  { VERCEL_PROJECT_ID: "prj_excluded" }, { AGENT_R2_SECRET_ACCESS_KEY: "" },
  { WITNESS_B_BUCKET: "" }, { SUITE: "chaos" },
  { RAPT_ENVIRONMENT: "production" }, { RAPT_STORE_PREFIX: "drills/123-1/" },
  { R2_BUCKET_WAL: "log-staging" }, { RAPT_LIVE_STAGING: "" },
])("refuses unsafe settings before making any requests", async settings => {
  await expect(run(settings)).rejects.toMatchObject({ code: 1 });
  expect(fake.requests).toHaveLength(0);
});
