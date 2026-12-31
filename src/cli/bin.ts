#!/usr/bin/env node
import { run } from "./index.js";

// stdout carries the JSON and nothing else; stderr repeats its summary.
const report = await run(process.argv.slice(2), process.env);
process.stderr.write(report.summary.join("\n") + "\n");
process.stdout.write(JSON.stringify(report) + "\n");
process.exitCode = report.exit_code;
