import { readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (report.success !== true) throw new Error("Vitest did not report success");

const required = new Set(readdirSync("tests/queue", { recursive: true })
  .filter(file => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file))
  .map(file => "tests/queue/" + file));
if (!required.size) throw new Error("No queue tests found");

const seen = new Set();
for (const { name, status, assertionResults } of report.testResults) {
  const file = relative(process.cwd(), name);
  if (seen.has(file)) throw new Error("Duplicate test results for " + file);
  seen.add(file);
  if (file.startsWith("tests/storage/live/")) continue;
  if (status !== "passed" || !Array.isArray(assertionResults) || !assertionResults.length ||
      assertionResults.some(test => test.status !== "passed")) {
    throw new Error("Empty, skipped or failing tests in " + file);
  }
  required.delete(file);
}
if (required.size) throw new Error("Missing queue results for " + [...required].join(", "));
