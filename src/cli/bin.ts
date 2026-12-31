#!/usr/bin/env node
import { stderr, stdout } from "./quiet.js";
import { run } from "./index.js";
import { Collector, type Report } from "./report.js";

let printed = false;

// stdout carries the JSON and nothing else; stderr repeats its summary. One report, then out.
function print(report: Report) {
  if (printed) return;
  printed = true;
  process.exitCode = report.exit_code;
  // Left once both streams have taken it, so that nothing still pending can add to it.
  stderr(report.summary.join("\n") + "\n", () =>
    stdout(JSON.stringify(report) + "\n", () => process.exit(report.exit_code)));
}

// Node would print a stray error with its message and stack. Both can carry what a caller chose.
function failed() {
  const out = new Collector();
  out.unknown("internal_error");
  print(out.report(null, null));
}
process.on("uncaughtException", failed);
process.on("unhandledRejection", failed);
// Nothing left to wait for and still no report: say so rather than leave quietly.
process.on("beforeExit", failed);

run(process.argv.slice(2), process.env).then(print, failed);
