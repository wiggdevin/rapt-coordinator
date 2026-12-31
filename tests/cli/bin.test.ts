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

function bin(args: string[], endpoint: string, nodeArgs: string[] = [], extra: Record<string, string> = {}) {
  const env = {
    PATH: process.env.PATH, RAPT_ENVIRONMENT: "local", RAPT_OPS_LOCAL_ENDPOINT: endpoint,
    RAPT_OPS_LOCAL_LOG_BUCKET: "log-local", RAPT_OPS_LOCAL_WITNESS_BUCKET: "history-local",
    RAPT_OPS_LOCAL_LOG_ACCESS_KEY_ID: "a", RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY: "b",
    RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID: "c", RAPT_OPS_LOCAL_WITNESS_SECRET_ACCESS_KEY: "d",
    ...extra,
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

  /** Runs before the executable, inside its process. */
  const preload = (source: string) => ["--import", `data:text/javascript,${encodeURIComponent(source)}`];

  it("prints a fixed report for a rejection nothing handles", async () => {
    const stray = "globalThis.fetch = () => { Promise.reject(new Error('CUSTOMER')); return new Promise(() => {}); };";
    // With no handler of its own, Node would now do nothing at all and the run would hang.
    const report = check(await bin(["ledger", "head"], "http://127.0.0.1:1",
      ["--unhandled-rejections=none", ...preload(stray)]));
    expect(report.unknowns.rows).toEqual([{ code: "internal_error" }]);
    expect(report.exit_code).toBe(2);
  }, 30_000);

  it("prints one report when something fails after it", async () => {
    // Thrown inside the first write of the report, after the bytes are on their way.
    const stray = "const write = process.stdout.write.bind(process.stdout); let thrown = false; " +
      "process.stdout.write = (chunk, ...rest) => { const sent = write(chunk, ...rest); " +
      "if (!thrown && String(chunk).includes('rapt-ops')) { thrown = true; throw new Error('CUSTOMER'); } " +
      "return sent; };";
    const report = check(await bin(["ledger", "CUSTOMER"], "http://127.0.0.1:1", preload(stray)));
    expect(report).toMatchObject({ status: "usage", exit_code: 64 });
  }, 30_000);

  it("lets no warning onto stderr", async () => {
    const warns = "globalThis.fetch = () => { process.emitWarning('CUSTOMER'); " +
      "return Promise.reject(new TypeError('CUSTOMER')); };";
    const report = check(await bin(["ledger", "head"], "http://127.0.0.1:1", ["--trace-warnings", ...preload(warns)]));
    expect(report.status).toBe("unknown");
  }, 30_000);

  it.each([["NODE_DEBUG", "http,net"], ["NODE_DEBUG_NATIVE", "inspector"], ["NODE_TLS_REJECT_UNAUTHORIZED", "0"]])(
    "refuses to run with %s=%s", async (name, value) => {
      let hits = 0;
      const endpoint = await listen((_request, response) => (hits++, response.end()));
      const { code, stdout, stderr } = await bin(["ledger", "head"], endpoint, [], { [name]: value });
      const report = JSON.parse(stdout);
      // Node writes its own debug lines while the test loader starts, before any of this tool's code.
      expect(stderr).toContain(report.summary.join("\n") + "\n");
      expect(report.summary.join("\n")).toContain(`Unset ${name}`);
      expect(code).toBe(64);
      expect(hits).toBe(0);
    }, 30_000);

  it("follows no redirect over plain HTTP", async () => {
    let followed = 0;
    const other = createServer((_request, response) => (followed++, response.end("{}")));
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    try {
      const port = (other.address() as { port: number }).port;
      let asked = 0;
      const endpoint = await listen((_request, response) => {
        asked++;
        response.writeHead(302, { location: `http://127.0.0.1:${port}/elsewhere` });
        response.end();
      });
      check(await bin(["ledger", "head"], endpoint));
      expect(asked).toBeGreaterThan(0);
      expect(followed).toBe(0);
    } finally {
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  }, 30_000);
});
