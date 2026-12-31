import assert, { AssertionError } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { StorageAuthError, StorageResponseError, StorageUnavailableError, RecoveryFailClosedError } from "../../src/ledger/errors.js";
import { failedResponse, resetResponse } from "./stores.js";
import { cleanup, guard, removed, reportListings, requests, started } from "./stores.js";
import { databaseDrills, guardPostgres, scan } from "./postgres.js";
import { isolation, isolationName, isolationConfigured } from "./isolation.js";
import { EdgeCleanupFailure } from "./edge.js";
import { deletionName, workerDrills } from "./worker.js";
import { callDeletion, edgeChildDiagnostic } from "./private.js";
import { drills, writer } from "./drills.js";

const env = process.env;
const adapters = { logA: "r2", witnessB: "b2", postgres: "postgres-disposable", vercel: "vercel", media: "r2-media", edgeStorage: "r2-edge", edge: "edge-delivery", print: "prodigi-sandbox" };
let stage = "preflight";
function report(failure: unknown) {
  const cleanupFailed = failure instanceof EdgeCleanupFailure;
  const error = cleanupFailed ? failure.cause : failure;
  const classes = [AssertionError, StorageAuthError, StorageResponseError, StorageUnavailableError, RecoveryFailClosedError];
  const kind = classes.find(type => error instanceof type)?.name ?? "Error";
  const version = "Unsupported Node.js version for storage";
  const detail = error instanceof RecoveryFailClosedError && error.message === version
    ? version : edgeChildDiagnostic(error) ?? kind + failedResponse;
  const prefix = "Provider drill failed: " + stage + " ";
  const line = prefix + detail + "\n" + (cleanupFailed ? prefix + "edge cleanup failed\n" : "");
  // The writer's stderr is discarded. Only this fixed diagnostic reaches the parent.
  writeSync(process.argv[2] === "writer" ? 3 : 2, line);
  process.exitCode = 1;
}

async function run() {
  const manifest = JSON.parse(readFileSync("docs/ops/provider-manifest.json", "utf8"));
  const dir = join(env.RUNNER_TEMP!, "provider-proofs");
  mkdirSync(dir);
  const proofs = [];
  try {
    for (const [drill, execute] of Object.entries({ ...drills, ...databaseDrills, [isolationName]: isolation, ...workerDrills(callDeletion) })) {
      // Missing drill-specific settings leave a hole in the manifest. The gate
      // blocks deployment but can retain the remaining validated proofs.
      if (drill === isolationName && !isolationConfigured()) continue;
      if (drill === deletionName) {
        if (env.GITHUB_ACTIONS !== "true") continue;
        const missing = ["PRODIGI_API_KEY", "R2_BUCKET_MEDIA"].filter(key => !env[key]?.trim());
        if (!missing.length && !existsSync("rapt-private/dist/drills/deletion.js")) missing.push("deletion.js");
        for (const key of missing) console.error("Provider drill failed: " + drill + " missing " + key);
        if (missing.length) continue;
        env.PRINT_ASSET_ALLOWED_HOSTS = env.CLOUDFLARE_ACCOUNT_ID + ".r2.cloudflarestorage.com/" +
          env.R2_BUCKET_MEDIA + "/" + env.RAPT_STORE_PREFIX + "orders/";
      }
      if (drill === scan) {
        const missing = ["R2_BUCKET_EDGE", "EDGE_PUBLIC_BASE_URL"].filter(key => !env[key]?.trim());
        for (const key of missing) console.error("Provider drill failed: " + drill + " missing " + key);
        if (missing.length) continue;
      }
      stage = drill;
      resetResponse();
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
  } catch (error) {
    report(error);
    return;
  } finally {
    stage = "cleanup";
    resetResponse();
    try { await cleanup(); }
    finally { console.log(JSON.stringify({ requests, removed, duration_ms: Date.now() - started })); }
  }
  reportListings();
  stage = "proof";
  resetResponse();
  // The gate hashes proofs in manifest order, independent of execution order.
  proofs.sort((a, b) => a.drill < b.drill ? -1 : a.drill > b.drill ? 1 : 0);
  execFileSync(process.execPath, ["docs/ops/staging-guard.mjs", "screen"], {
    input: JSON.stringify(proofs), stdio: ["pipe", "ignore", "ignore"],
  });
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
  if (process.argv[2] === "writer") {
    stage = "drill-02-wal-takeover-crash";
    await writer();
  }
  else await run();
} catch (error) {
  report(error);
}
