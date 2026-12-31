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
let fail: "witness" | "cancel" | "checkpoint" | "abort" | "cleanup" | undefined;
const printCalls: string[] = [];
let deletionEntry: unknown;
const server = createServer(async (req, res) => {
  const witness = req.url!.startsWith("/history-staging-abcdef");
  const path = req.url!.replace(/^\/(log|history)-staging-abcdef/, "/$1-staging");
  const url = (witness ? "https://witness.invalid" : "https://log.invalid") + path;
  const bytes = [];
  for await (const chunk of req) bytes.push(chunk);
  if (req.method === "PUT" && !witness && path.includes("/drill-08-deletion-active-worker/log/seq-")) {
    deletionEntry = JSON.parse(Buffer.concat(bytes).toString());
  }
  if (path.startsWith("/v4.0/")) {
    printCalls.push(req.method + " " + path);
    const order = { id: "fixture", merchantReference: "drill8-123-2" };
    const stage = path.endsWith("orders") || fail === "cancel" ? "InProgress" : "Cancelled";
    return res.end(JSON.stringify(path.endsWith("actions") ? { outcome: "Ok", cancel: { isAvailable: "Yes" } }
      : path.endsWith("cancel") ? { outcome: "Cancelled" }
      : { outcome: path.endsWith("orders") ? "Created" : "Ok", order: { ...order, status: { stage } } }));
  }
  const request = new Request(url, {
    method: req.method, headers: req.headers as Record<string, string>,
    body: req.method === "PUT" ? Buffer.concat(bytes) : undefined,
  });
  const reject = (fail === "witness" && req.method === "PUT" && witness) ||
    (fail === "abort" && req.method === "PUT" && /drill-06.*decisions/.test(path)) ||
    (fail === "cleanup" && req.method === "DELETE" && witness);
  const reply = reject ? new Response("", { status: 403 }) : await fake.fetch(request);
  if (fail === "checkpoint" && req.method === "GET" && path.includes("checkpoint-segments/")) {
    res.writeHead(200, { etag: '"invalid"' });
    return res.end("corrupt");
  }
  res.writeHead(reply.status, Object.fromEntries(reply.headers));
  res.end(await reply.text());
});

beforeEach(async () => {
  printCalls.length = 0;
  deletionEntry = undefined;
  cwd = tmp();
  fake = new FakeS3();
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

async function run(overrides = {}, entry = "run") {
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
    FAKE_PORT: String((server.address() as AddressInfo).port), ...overrides,
  };
  for (const key of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY"] as const) {
    env[key] = "synthetic";
  }
  return promisify(execFile)(process.execPath, [
    "--import", resolve("tests/staging/loopback.mjs"), join(build, "tests/staging", entry + ".js"),
  ], { env, timeout: 20_000 });
}

function verifyCleanup() {
  expect([...fake.r2.keys()]).toEqual(["drills/123-1/providers/keep"]);
  expect(fake.versions.map(v => v.key)).toEqual(["drills/123-2/storage-drill/keep"]);
  for (const req of fake.requests.filter(r => r.method !== "GET")) {
    expect(req.key.startsWith(prefix)).toBe(true);
    if (req.witness && req.method === "DELETE") expect(req.versionId).toBeTruthy();
  }
}

it("recovers after process exit and submits the three proofs to the gate", async () => {
  const { stdout, stderr } = await run();
  expect(stderr).toBe("");
  const { requests, removed } = JSON.parse(stdout);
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
  expect(files.map(name => name.slice(6, 8))).toEqual(["02", "06", "07"]);
  const proofs = [];
  for (const name of files) {
    const body = readFileSync(join(dir, name), "utf8");
    expect(body).not.toMatch(/synthetic|staging|invalid|drills\//);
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
  { WITNESS_B_BUCKET: "" }, { SUITE: "chaos" },
  { RAPT_ENVIRONMENT: "production" }, { RAPT_STORE_PREFIX: "drills/123-1/" },
  { R2_BUCKET_WAL: "log-staging" }, { RAPT_LIVE_STAGING: "" },
])("refuses unsafe settings before making any requests", async settings => {
  await expect(run(settings)).rejects.toMatchObject({ code: 1 });
  expect(fake.requests).toHaveLength(0);
});

it.each([{ PGHOST: "remote.invalid" }, { GITHUB_ACTIONS: "true" }])("requires job-local Postgres", async settings => {
  await expect(run(settings)).rejects.toMatchObject({ code: 1 });
  expect(fake.requests).toHaveLength(0);
});

const pgPort = process.env.RAPT_TEST_PG_PORT;
if (!pgPort) console.warn("Skipping loopback Postgres drills 03, 05 and 08 without RAPT_TEST_PG_PORT");
if (pgPort) {
  const postgres = { PGHOST: "127.0.0.1", PGPORT: pgPort, PGDATABASE: "drills", PGUSER: "postgres" };
  const media = "synthetic.r2.cloudflarestorage.com/media-staging-abcdef/";
  const worker = (settings = {}) => run({ ...postgres, PRODIGI_API_KEY: "synthetic", R2_BUCKET_MEDIA: "media-staging-abcdef",
    PRINT_ASSET_ALLOWED_HOSTS: media + "drills/123-2/orders/", GITHUB_STEP_SUMMARY: join(cwd, "summary"), ...settings }, "worker-loopback");
  it("fences a paused submit and cancels the accepted order through pg-boss", async () => {
    const { stdout } = await worker();
    const { checks, requests, calls } = JSON.parse(stdout);
    expect(checks).toEqual({ worker_fenced: true, delete_restriction_witnessed: true,
      objects_and_versions_absent: true, receipt_provisional_while_vendor_outstanding: true });
    expect(calls).toEqual(["prepare", "begin", "delete", "cleanup"]);
    expect(deletionEntry).toMatchObject({ op_type: "DELETE_ORDER", payload: { order_id: "drill8-123-2", generation: 2 } });
    expect(printCalls).toEqual(["POST /v4.0/orders", "GET /v4.0/orders/fixture/actions",
      "POST /v4.0/orders/fixture/actions/cancel", "GET /v4.0/orders/fixture"]);
    expect(readFileSync(join(cwd, "summary"), "utf8")).toContain("limits shortened for the drill, no upload link was issued");
    expect(requests.print).toBe(printCalls.length);
    expect(requests.postgres).toBeGreaterThan(50);
    expect(requests.logA).toBe(fake.requests.filter(r => !r.witness).length + 6);
    expect(requests.witnessB).toBe(fake.requests.filter(r => r.witness).length);
    verifyCleanup();
  }, 30_000);
  it("reuses the witnessed deletion sequence and hash after a later ledger entry", async () => {
    const { stdout } = await worker({ LATER_HEAD: "1" });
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
  it("rejects a non-sandbox endpoint before placing an order", async () => {
    await expect(worker({ PRODIGI_BASE_URL: "https://api.prodigi.com/v4.0" })).rejects.toMatchObject({ code: 1 });
    expect(printCalls).toEqual([]);
  });
  it.each(["receipt", "witness", "cancel", "prepare", "begin", "generation", "delete", "cleanup"] as const)(
    "withholds proof and cleans up on failed %s", async failure => {
      if (failure === "witness" || failure === "cancel") fail = failure;
      await expect(worker(failure === "receipt" ? { FAIL_RECEIPT: "1" } : { FAIL_CHILD: failure }))
        .rejects.toMatchObject({ code: 1, stdout: "" });
      const ops = readFileSync(join(cwd, "ops"), "utf8").trim().split("\n");
      expect(ops.at(-1)).toBe("cleanup");
      expect(readdirSync(cwd)).not.toContain("summary");
      if (failure === "begin" || failure === "generation") {
        expect(fake.requests.some(r => r.method === "PUT")).toBe(false);
        expect(ops).not.toContain("delete");
      }
      if (failure === "witness") expect(ops).not.toContain("delete");
      if (failure === "prepare") expect(printCalls).toEqual([]);
      else expect(printCalls).toContain("POST /v4.0/orders/fixture/actions/cancel");
      verifyCleanup();
    }, 30_000);

  it("proves withdrawal and restoration with local Postgres", async () => {
    const { stdout } = await run(postgres);
    const { requests } = JSON.parse(stdout);
    expect(Math.max(...Object.values<number>(requests))).toBeLessThan(2000);
    verifyCleanup();
    const dir = join(cwd, "provider-proofs");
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

  it("withholds proof and cleans both stores after a damaged checkpoint", async () => {
    fail = "checkpoint";
    await expect(run(postgres)).rejects.toMatchObject({ code: 1 });
    expect(fake.requests.some(r => r.method === "GET" && r.key.includes("checkpoint-segments/"))).toBe(true);
    verifyCleanup();
    expect(readdirSync(join(cwd, "provider-proofs"))).toEqual([]);
  }, 30_000);
}
