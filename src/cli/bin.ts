#!/usr/bin/env node
import { run } from "./index.js";
import { Collector, type Report } from "./report.js";

// stdout carries the JSON and nothing else; stderr repeats its summary.
function print(report: Report) {
  process.stderr.write(report.summary.join("\n") + "\n");
  process.stdout.write(JSON.stringify(report) + "\n");
  process.exitCode = report.exit_code;
}

// Node would print a stray error with its message and stack. Both can carry what a caller chose.
function failed() {
  const out = new Collector();
  out.unknown("internal_error");
  print(out.report(null, null));
  process.exit();
}
process.on("uncaughtException", failed);
process.on("unhandledRejection", failed);

print(await run(process.argv.slice(2), process.env));
