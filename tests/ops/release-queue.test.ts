import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const workflow = readFileSync(".github/workflows/release.yml", "utf8");
const verify = workflow.split("\n  verify:\n")[1]!.split("\n  publish:")[0]!;

it("runs release verification with disposable Postgres and both database URLs", () => {
  expect(verify).toMatch(/^    services:\n      postgres:\n        image: postgres:16\./m);
  expect(verify).toContain("        ports:\n          - 127.0.0.1:5432:5432\n");
  for (const key of ["DATABASE_URL", "DATABASE_DIRECT_URL"]) {
    expect(verify.split("\n")).toContain("      " + key + ": postgresql://postgres@localhost:5432/print_test");
  }
});

it("requires the release JSON report and checks it before packaging", () => {
  const lines = verify.split("\n");
  const test = lines.indexOf('      - run: npm test -- --exclude="rapt-private/**" --reporter=default --reporter=github-actions --reporter=json --outputFile.json="$RUNNER_TEMP/release-tests.json"');
  const check = lines.indexOf('        run: node docs/ops/check-release-queue.mjs "$RUNNER_TEMP/release-tests.json"');
  expect(test).toBeGreaterThan(-1);
  expect(check).toBeGreaterThan(test);
  const step = verify.split("\n      - ").find(block => block.includes("node docs/ops/check-release-queue.mjs"));
  expect(step).not.toMatch(/^\s*["']?if["']?\s*:/m);
  expect(lines.indexOf("      - run: npm run build")).toBeGreaterThan(check);
  expect(workflow).not.toContain("continue-on-error");
});

it("pins the only allowed skips to the registered load file", () => {
  const manifest = JSON.parse(readFileSync("docs/ops/drill-manifest.json", "utf8"));
  const skips = JSON.parse(readFileSync("docs/ops/allowed-skips.json", "utf8"));
  const file = "tests/load/load-1k.test.ts";
  expect(Object.hasOwn(manifest, file)).toBe(true);
  expect(skips).toEqual({
    [file]: [
      "load: burst (LOAD_BURST=1) 5000 customers keep every invariant",
      "load: burst (LOAD_BURST=1) 10000 customers keep every invariant",
    ],
  });
});

const queue = ["queue/postgres", "queue/rate", "queue/recovery"];
it.each(["passed", "empty", "pending", "todo", "failed", "file failure", "report failure", "duplicate",
  "missing queue/postgres", "missing queue/rate", "missing queue/recovery", "no queue", "new queue file", "nested queue file",
  "extra pending queue", "outside database skip", "missing load report", "allowed bursts", "only skipped bursts", "unlisted burst", "duplicate burst",
  "burst in queue", "failed burst", "todo burst"])("checks release queue results — %s", scenario => {
  // Child processes resolve symlinked node_modules in scratch checkouts.
  const cwd = realpathSync(mkdtempSync(resolve("node_modules/.release-")));
  try {
    const path = (file: string) => join(cwd, "tests", file + ".test.ts");
    mkdirSync(join(cwd, "tests/queue"), { recursive: true });
    if (scenario === "missing load report") {
      mkdirSync(join(cwd, "tests/load"));
      writeFileSync(path("load/load-1k"), "");
    }
    const files = scenario === "no queue" ? [] : queue;
    for (const file of files) writeFileSync(path(file), "");
    if (scenario === "new queue file") writeFileSync(path("queue/extra"), "");
    if (scenario === "nested queue file") {
      mkdirSync(join(cwd, "tests/queue/sub"));
      writeFileSync(path("queue/sub/extra"), "");
    }

    const resultFor = (file: string, status = "passed", fullName = "sample") => ({
      name: path(file), status: "passed", assertionResults: [{ status, fullName }],
    });
    const testResults = files.filter(file => scenario !== "missing " + file).map(file => resultFor(file));
    // In the checkout and in the manifest, and sits out here.
    mkdirSync(join(cwd, "tests/storage/live"), { recursive: true });
    writeFileSync(path("storage/live/staging"), "");
    testResults.push(resultFor("storage/live/staging", "pending"));
    const first = testResults[0]!;
    if (scenario === "empty") first.assertionResults = [];
    if (["pending", "todo", "failed"].includes(scenario)) first.assertionResults.push({ status: scenario, fullName: "other" });
    if (scenario === "file failure") first.status = "failed";
    if (scenario === "duplicate") testResults.push(first);
    if (scenario === "extra pending queue") testResults.push(resultFor("queue/extra", "pending"));
    if (scenario === "outside database skip") testResults.push(resultFor("database/orders", "pending"));

    const burst = (count: number) => "load: burst (LOAD_BURST=1) " + count + " customers keep every invariant";
    if (scenario === "burst in queue") {
      first.assertionResults.push({ status: "pending", fullName: burst(5000) });
    } else if (scenario.includes("burst")) {
      const load = resultFor("load/load-1k");
      if (scenario === "only skipped bursts") load.assertionResults = [];
      const status = scenario === "failed burst" ? "failed" : scenario === "todo burst" ? "todo" : "pending";
      const count = scenario === "unlisted burst" ? 5001 : scenario === "duplicate burst" ? 5000 : 10000;
      load.assertionResults.push({ status, fullName: burst(5000) }, { status: "skipped", fullName: burst(count) });
      testResults.push(load);
    }

    writeFileSync(join(cwd, "report.json"), JSON.stringify({ success: scenario !== "report failure", testResults }));
    const result = spawnSync(process.execPath, [resolve("docs/ops/check-release-queue.mjs"), "report.json"], {
      cwd, encoding: "utf8", env: {},
    });
    expect(result.status, result.stderr).toBe(scenario === "passed" || scenario === "allowed bursts" ? 0 : 1);
    if (scenario.startsWith("missing queue/")) expect(result.stderr).toContain("tests/" + scenario.slice(8) + ".test.ts");
    if (scenario === "missing load report") expect(result.stderr).toContain("tests/load/load-1k.test.ts");
    if (scenario === "nested queue file") expect(result.stderr).toContain("tests/queue/sub/extra.test.ts");
    if (scenario === "new queue file") expect(result.stderr).toContain("tests/queue/extra.test.ts");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
