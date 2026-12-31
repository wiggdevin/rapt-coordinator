import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, guard, removed, requests, started } from "./stores.js";
import { databaseDrills, guardPostgres } from "./postgres.js";
import { drills, writer } from "./drills.js";

const env = process.env;
const adapters = { logA: "r2", witnessB: "b2", postgres: "postgres-disposable", vercel: "vercel" };
async function run() {
  const diagnostic = env.SUITE === "providers";
  const dir = join(env.RUNNER_TEMP!, diagnostic ? "results" : "provider-proofs");
  mkdirSync(dir);
  const proofs = [];
  let success = false;
  try {
    try {
      for (const [drill, execute] of Object.entries({ ...drills, ...databaseDrills })) {
        const started_at = new Date().toISOString();
        const before = { ...requests };
        const checks = await execute();
        const counts = Object.entries(requests).map(([key, value]) =>
          [key, value - before[key as keyof typeof requests]] as const).filter(([, count]) => count > 0);
        proofs.push({
          drill, run_id: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, commit_sha: env.GITHUB_SHA,
          adapters: Object.fromEntries(counts.map(([key]) => [key, adapters[key as keyof typeof adapters]])),
          requests: Object.fromEntries(counts),
          checks, started_at, ended_at: new Date().toISOString(),
        });
      }
    } finally {
      await cleanup();
    }
    // Execution order can differ from the manifest (the crash writer runs first).
    proofs.sort((a, b) => a.drill < b.drill ? -1 : a.drill > b.drill ? 1 : 0);
    for (const proof of proofs) {
      const name = proof.drill + (diagnostic ? "-provider.json" : ".json");
      writeFileSync(join(dir, name), JSON.stringify(proof), { flag: "wx" });
    }
    const digest = createHash("sha256").update(JSON.stringify(proofs)).digest("hex");
    appendFileSync(env.GITHUB_OUTPUT!, "digest=" + digest + "\n");
    success = true;
  } finally {
    console.log(JSON.stringify({ requests, removed, duration_ms: Date.now() - started }));
    if (diagnostic) {
      writeFileSync(join(dir, "summary.json"), JSON.stringify({
        suite_requested: "providers", success, deployment_gate: false, commit_sha: env.GITHUB_SHA,
        requests, removed, completed: proofs.map(p => p.drill),
      }), { flag: "wx" });
    }
  }
}

try {
  execFileSync(process.execPath, ["docs/ops/staging-guard.mjs", "preflight"], { stdio: "ignore" });
  guard();
  if (Object.keys(databaseDrills).length) guardPostgres();
  if (process.argv[2] === "writer") await writer();
  else await run();
} catch {
  console.error("Provider drills failed. Check staging settings, guarantees and cleanup.");
  process.exitCode = 1;
}
