import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import manifest from "./drill-manifest.json" with { type: "json" };
import skips from "./allowed-skips.json" with { type: "json" };

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (report.success !== true) throw new Error("Vitest did not report success");

const required = new Set(readdirSync("tests/queue", { recursive: true })
  .filter(file => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file))
  .map(file => "tests/queue/" + file));
if (!required.size) throw new Error("No queue tests found");
// The manifest can precede the harness. Require every registered file present in this release. Live storage runs only in the staging drills.
const live = file => file.startsWith("tests/storage/live/");
for (const file of Object.keys(manifest)) if (existsSync(file) && !live(file)) required.add(file);

const seen = new Set();
for (const { name, status, assertionResults } of report.testResults) {
  const file = relative(process.cwd(), name);
  if (seen.has(file)) throw new Error("Duplicate test results for " + file);
  seen.add(file);
  if (live(file)) continue;
  // A skip applies once, to its exact test in its registered harness file.
  const allowed = new Set(Object.hasOwn(manifest, file) ? skips[file] : []);
  if (status !== "passed" || !Array.isArray(assertionResults) || !assertionResults.some(test => test.status === "passed") ||
      assertionResults.some(test => test.status !== "passed" &&
        !(["pending", "skipped"].includes(test.status) && allowed.delete(test.fullName)))) {
    throw new Error("Empty, skipped or failing tests in " + file);
  }
  required.delete(file);
}
if (required.size) throw new Error("Missing required results for " + [...required].join(", "));
