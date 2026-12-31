import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { edgeChildDiagnostic, privateDrill } from "./private.js";

const root = process.cwd();
let temp: string;
beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "private-drill-"));
  mkdirSync(join(temp, "rapt-private/dist/drills"), { recursive: true });
  process.chdir(temp);
  vi.stubEnv("SUITE", "all");
  vi.stubEnv("RAPT_ENVIRONMENT", "staging");
  for (const key of ["RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY",
    "R2_BUCKET_EDGE", "EDGE_PUBLIC_BASE_URL", "R2_BUCKET_MEDIA", "PRODIGI_API_KEY", "PRODIGI_BASE_URL",
    "GITHUB_OUTPUT", "WITNESS_B_SECRET_ACCESS_KEY"]) vi.stubEnv(key, "synthetic");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(root);
  rmSync(temp, { recursive: true, force: true });
});

it.each(["edge", "deletion"] as const)("isolates the %s child and counts its requests", async task => {
  writeFileSync("rapt-private/dist/drills/" + task + ".js", `
    const env = process.env;
    if (env.GITHUB_OUTPUT || env.WITNESS_B_SECRET_ACCESS_KEY || !env.R2_BUCKET_${task === "edge" ? "EDGE" : "MEDIA"}
        || env.${task === "edge" ? "PRODIGI_API_KEY" : "EDGE_PUBLIC_BASE_URL"}) process.exit(1);
    const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    console.log(JSON.stringify({ requests: 3, result }));
  `);
  const counts = { print: 1, edge: 1 };
  expect(await privateDrill(task, { run: 1 }, counts)).toEqual({ run: 1 });
  expect(counts).toEqual(task === "edge" ? { print: 1, edge: 4 } : { print: 4, edge: 1 });
});

it.each(["process.exit(1)", 'process.kill(process.pid, "SIGTERM")', 'console.log("x".repeat(70000))', 'console.log("private message")', "console.log(JSON.stringify({ requests: 0, result: {} }))"])(
  "rejects a failed or invalid child without exposing its output", async code => {
    writeFileSync("rapt-private/dist/drills/edge.js", code);
    const counts = {};
    await expect(privateDrill("edge", {}, counts)).rejects.toThrow(/^Private drill failed$/);
    expect(counts).toEqual({});
  });

it.each([
  "R2 get failed: 200 NoUsableETag",
  "R2 head failed: 200 IncompleteReply",
  "R2 put failed: no response NetworkError",
  "Edge publish gave up after 6 attempts: R2 put failed: 429 TooManyRequests",
  "Edge publish refused: pointer_untrusted",
  "Missing environment: R2_ACCESS_KEY_ID, R2_BUCKET_EDGE",
  "The request is not valid at: cards.0.copy_id, ledger.seq",
])("reports only a recognised edge failure (%s)", async reason => {
  writeFileSync("rapt-private/dist/drills/edge.js", `
    require("node:fs").readFileSync(0);
    process.stderr.write("Edge drill ");
    console.error("failed: " + ${JSON.stringify(reason)});
    process.exitCode = 1;
  `);
  const error = await privateDrill("edge", {}, {}).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBe("Edge drill failed: " + reason);
});

it.each([
  "private message",
  "Edge drill failed: R2 get failed: 200 UnlistedCode",
  "Edge drill failed: Missing environment: PRIVATE_SETTING",
  "Edge drill failed: The request is not valid at: cards.0.secret",
  "Edge drill failed: R2 get failed: 200 NoUsableETag\nprivate message",
  "private message\nEdge drill failed: Unexpected error",
  "Edge drill failed: Unexpected error\r::warning::private message",
  "Edge drill failed: The request is not valid at: " + "cards.0.copy_id, ".repeat(12) + "cards",
  "Edge drill failed: Unexpected error" + " ".repeat(70000),
])("discards unknown, multiline or oversized stderr (%#)", async text => {
  writeFileSync("rapt-private/dist/drills/edge.js", `
    require("node:fs").readFileSync(0);
    console.error(${JSON.stringify(text)});
    process.exitCode = 1;
  `);
  const error = await privateDrill("edge", {}, {}).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBe("Edge drill failed: unrecognised");
});

it("does not report other errors or deletion stderr as edge diagnostics", async () => {
  const diagnostic = "Edge drill failed: Unexpected error";
  expect(edgeChildDiagnostic(new Error(diagnostic))).toBeUndefined();
  writeFileSync("rapt-private/dist/drills/deletion.js", `console.error("${diagnostic}"); process.exitCode = 1;`);
  const error = await privateDrill("deletion", {}, {}).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBeUndefined();
});

it("rejects a zero exit and ends the group if a descendant holds stdout past the deadline", async () => {
  const timer = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay: number) =>
    timer(fn, delay === 60_000 ? 500 : delay)) as typeof setTimeout);
  writeFileSync("rapt-private/dist/drills/edge.js", `
    const fs = require("node:fs");
    fs.readFileSync(0);
    require("node:child_process").spawn(process.execPath, ["-e",
      "setTimeout(() => require('node:fs').writeFileSync('escaped', ''), 700)"
    ], { stdio: ["ignore", "inherit", "ignore"] }).unref();
    fs.writeFileSync(1, JSON.stringify({ requests: 1, result: {} }));
    fs.writeFileSync("exited", "");
    process.exit(0);
  `);
  const counters = {};
  const error = await privateDrill("edge", {}, counters).catch(error => error);
  expect(edgeChildDiagnostic(error)).toBe("Edge drill failed: timed out after 60 seconds");
  expect(existsSync("rapt-private/exited")).toBe(true);
  await new Promise(resolve => timer(resolve, 500));
  expect(existsSync("rapt-private/escaped")).toBe(false);
  expect(counters).toEqual({});
});

it.each([false, true])("counts one extra public read on a 429 (persistent=%s)", async persistent => {
  let calls = 0;
  const server = createServer((_req, res) => {
    calls++;
    res.writeHead(calls === 1 || persistent ? 429 : 200, { "retry-after": "0" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    vi.stubEnv("EDGE_PUBLIC_BASE_URL", "http://127.0.0.1:" + address.port);
    writeFileSync("rapt-private/dist/drills/edge.js", `
      require("node:fs").readFileSync(0);
      fetch(process.env.EDGE_PUBLIC_BASE_URL).then(response =>
        console.log(JSON.stringify({ requests: 1, result: { status: response.status } })));
    `);
    const counters = { edge: 0 };
    expect(await privateDrill("edge", {}, counters)).toEqual({ status: persistent ? 429 : 200 });
    expect(calls).toBe(2);
    expect(counters.edge).toBe(2);
  } finally {
    server.close();
    await once(server, "close");
  }
});
