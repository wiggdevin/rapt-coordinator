import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, guard, removed, requests, started } from "./stores.js";
import { databaseDrills, guardPostgres } from "./postgres.js";
import { drills, writer } from "./drills.js";

const env = process.env;
const adapters = { logA: "r2", witnessB: "b2", postgres: "postgres-disposable", vercel: "vercel" };
async function run() {
  const manifest = JSON.parse(readFileSync("docs/ops/provider-manifest.json", "utf8"));
  const dir = join(env.RUNNER_TEMP!, "provider-proofs");
  mkdirSync(dir);
  const proofs = [];
  try {
    for (const [drill, execute] of Object.entries({ ...drills, ...databaseDrills })) {
      const started_at = new Date().toISOString();
      const before = { ...requests };
      const checks = await execute();
      const counts = Object.entries(requests).map(([key, value]) =>
        [key, value - before[key as keyof typeof requests]] as const).filter(([, count]) => count > 0);
      const attempts = Object.fromEntries(counts);
      for (const provider of manifest[drill].providers) assert(attempts[provider]! > 0);
      proofs.push({
        drill, run_id: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, commit_sha: env.GITHUB_SHA,
        adapters: Object.fromEntries(counts.map(([key]) => [key, adapters[key as keyof typeof adapters]])),
        requests: attempts,
        checks, started_at, ended_at: new Date().toISOString(),
      });
    }
  } finally {
    try { await cleanup(); }
    finally { console.log(JSON.stringify({ requests, removed, duration_ms: Date.now() - started })); }
  }
  // The gate hashes proofs in manifest order, independent of execution order.
  proofs.sort((a, b) => a.drill < b.drill ? -1 : a.drill > b.drill ? 1 : 0);
  for (const proof of proofs) {
    writeFileSync(join(dir, proof.drill + ".json"), JSON.stringify(proof), { flag: "wx" });
  }
  const digest = createHash("sha256").update(JSON.stringify(proofs)).digest("hex");
  appendFileSync(env.GITHUB_OUTPUT!, "digest=" + digest + "\n");
}

try {
  execFileSync(process.execPath, ["docs/ops/staging-guard.mjs", process.argv[2] === "writer" ? "preflight" : "preflight-providers"], { stdio: "ignore" });
  guard();
  if (Object.keys(databaseDrills).length) guardPostgres();
  if (process.argv[2] === "writer") await writer();
  else await run();
} catch {
  console.error("Provider drills failed. Check staging settings, guarantees and cleanup.");
  process.exitCode = 1;
}
