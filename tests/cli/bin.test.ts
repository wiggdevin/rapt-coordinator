/** The executable: one JSON object on stdout, its summary on stderr, and nothing a caller or provider chose. */
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

const MARKER = /CUSTOMER|at .*\.ts:|Error:/;
let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function listen(handler: Parameters<typeof createServer>[1]) {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function bin(args: string[], endpoint: string, nodeArgs: string[] = []) {
  const env = {
    PATH: process.env.PATH, RAPT_ENVIRONMENT: "local", RAPT_OPS_LOCAL_ENDPOINT: endpoint,
    RAPT_OPS_LOCAL_LOG_BUCKET: "log-local", RAPT_OPS_LOCAL_WITNESS_BUCKET: "history-local",
    RAPT_OPS_LOCAL_LOG_ACCESS_KEY_ID: "a", RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY: "b",
    RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID: "c", RAPT_OPS_LOCAL_WITNESS_SECRET_ACCESS_KEY: "d",
  };
  const child = spawn(process.execPath, [...nodeArgs, "node_modules/vite-node/vite-node.mjs", "src/cli/bin.ts", ...args],
    { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, stdout, stderr })));
}

function check({ code, stdout, stderr }: Awaited<ReturnType<typeof bin>>) {
  expect(stdout.endsWith("\n")).toBe(true);
  expect(stdout.trimEnd().split("\n")).toHaveLength(1);
  const report = JSON.parse(stdout);
  expect(stderr).toBe(report.summary.join("\n") + "\n");
  expect(code).toBe(report.exit_code);
  expect(stdout + stderr).not.toMatch(MARKER);
  return report;
}

describe("the executable", () => {
  it.each([403, 500, 200, 301])("repeats nothing from a provider that answers %i", async (status) => {
    const endpoint = await listen((_request, response) => {
      response.writeHead(status, "CUSTOMER", { "x-amz-request-id": "CUSTOMER-header", location: "/CUSTOMER" });
      response.end("<Error><Code>AccessDenied</Code><Message>CUSTOMER-body</Message></Error>");
    });
    const report = check(await bin(["freeze", "explain"], endpoint));
    expect(report.status).not.toBe("ok");
  }, 30_000);

  it("repeats nothing when the connection drops", async () => {
    const endpoint = await listen((request) => request.socket.destroy());
    const report = check(await bin(["ledger", "head"], endpoint));
    expect(report).toMatchObject({ status: "unknown", exit_code: 2 });
  }, 30_000);

  it("answers bad arguments with usage and no echo", async () => {
    const report = check(await bin(["ledger", "CUSTOMER", "--CUSTOMER"], "http://127.0.0.1:1"));
    expect(report).toMatchObject({ status: "usage", exit_code: 64 });
  }, 30_000);

  it("prints a fixed report for a stray error", async () => {
    // Thrown outside any promise the CLI waits on, after it has started.
    const stray = "globalThis.fetch = () => { queueMicrotask(() => { throw new Error('CUSTOMER'); }); " +
      "return new Promise(() => {}); };";
    const report = check(await bin(["ledger", "head"], "http://127.0.0.1:1",
      ["--import", `data:text/javascript,${encodeURIComponent(stray)}`]));
    expect(report.unknowns.rows).toEqual([{ code: "internal_error" }]);
    expect(report.exit_code).toBe(2);
  }, 30_000);
});
