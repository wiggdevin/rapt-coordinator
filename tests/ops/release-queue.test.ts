import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it.each(["passed", "missing", "empty", "pending", "todo", "failed"])("checks release queue results — %s", status => {
  const cwd = mkdtempSync(resolve("node_modules/.release-"));
  try {
    const testResults = ["queue/postgres", "queue/rate", "queue/recovery", "storage/live/staging"].map(file => ({
      name: join(cwd, "tests", file + ".test.ts"),
      assertionResults: [{ status: file.startsWith("queue/") ? "passed" : "pending" }],
    }));
    if (status === "missing") testResults.shift();
    else if (status === "empty") testResults[0]!.assertionResults = [];
    else testResults[0]!.assertionResults.push({ status });
    writeFileSync(join(cwd, "report.json"), JSON.stringify({ testResults }));
    const result = spawnSync(process.execPath, [resolve("docs/ops/check-release-queue.mjs"), "report.json"], {
      cwd, encoding: "utf8", env: {},
    });
    expect(result.status, result.stderr).toBe(status === "passed" ? 0 : 1);
    if (status !== "passed") expect(result.stderr).toContain("tests/queue/postgres.test.ts");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
