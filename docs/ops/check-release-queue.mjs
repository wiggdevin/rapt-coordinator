import { readFileSync } from "node:fs";
import { relative } from "node:path";

const { testResults } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const required = new Set(["tests/queue/postgres.test.ts", "tests/queue/rate.test.ts", "tests/queue/recovery.test.ts"]);
for (const { name, assertionResults } of testResults) {
  const file = relative(process.cwd(), name);
  if (!file.startsWith("tests/queue/")) continue;
  if (!assertionResults.length || assertionResults.some(test => test.status !== "passed")) {
    throw new Error("Empty, skipped or failing queue tests in " + file);
  }
  required.delete(file);
}
if (required.size) throw new Error("Missing queue results for " + [...required].join(", "));
