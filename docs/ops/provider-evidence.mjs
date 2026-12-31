import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import requirements from "./provider-manifest.json" with { type: "json" };

const adapters = {
  logA: "r2", witnessB: "b2", postgres: "postgres-disposable", vercel: "vercel",
  print: "prodigi-sandbox", edge: "edge-delivery", media: "r2-media", edgeStorage: "r2-edge",
};
const fields = [
  "drill", "run_id", "attempt", "commit_sha", "adapters", "requests", "checks", "started_at", "ended_at",
];

function exact(record, keys) {
  return record && typeof record === "object" && !Array.isArray(record) &&
    Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key));
}

function timestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function validate(proof, drill, env, now) {
  const { providers, checks } = requirements[drill];
  if (!exact(proof, fields) || proof.drill !== drill) return ["invalid schema or drill"];
  const errors = [];
  for (const [key, expected] of [["run_id", env.GITHUB_RUN_ID], ["attempt", env.GITHUB_RUN_ATTEMPT]]) {
    if (!/^[1-9]\d*$/.test(expected) || proof[key] !== expected) errors.push("invalid " + key);
  }
  if (!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) || proof.commit_sha !== env.GITHUB_SHA) errors.push("invalid commit");
  if (!timestamp(proof.started_at) || !timestamp(proof.ended_at) ||
      Date.parse(proof.started_at) < now - 6 * 3_600_000 || Date.parse(proof.ended_at) > now + 60_000 ||
      Date.parse(proof.ended_at) < Date.parse(proof.started_at)) errors.push("invalid interval");
  if (!exact(proof.adapters, providers) || !exact(proof.requests, providers) ||
      !exact(proof.checks, checks)) errors.push("invalid provider or check set");
  for (const provider of providers) {
    if (!adapters[provider] || proof.adapters?.[provider] !== adapters[provider]) errors.push(provider + " adapter");
    const count = proof.requests?.[provider];
    if (!Number.isSafeInteger(count) || count <= 0) errors.push(provider + " requests");
  }
  for (const check of checks) if (proof.checks?.[check] !== true) errors.push(check);
  return errors;
}

// Only manifest names and fixed reason strings reach diagnostics. Never copy
// arbitrary files, reporter text, targets or provider responses into results.
export function providerEvidence(temp, env, retain) {
  const now = Date.now();
  const dir = join(temp, "provider-proofs");
  const issues = [];
  const accepted = [];
  const proofs = [];
  const drills = Object.keys(requirements).sort();
  if (drills.length !== 10) issues.push({ reason: "incomplete provider manifest" });
  let files = new Set();
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error();
    files = new Set(readdirSync(dir));
  } catch {
    // Report each missing drill below even if the entire step was skipped.
  }
  for (const drill of drills) {
    const name = drill + ".json";
    if (!files.delete(name)) {
      issues.push({ drill, reason: "missing proof" });
      continue;
    }
    try {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 16384) throw new Error();
      const raw = readFileSync(path, "utf8");
      const proof = JSON.parse(raw);
      // A compact round trip also rejects duplicate JSON keys.
      if (raw !== JSON.stringify(proof)) throw new Error();
      const errors = validate(proof, drill, env, now);
      for (const reason of errors) issues.push({ drill, reason });
      proofs.push(proof);
    } catch {
      issues.push({ drill, reason: "invalid proof file" });
    }
  }
  if (files.size) issues.push({ reason: "unexpected or repeated proof file" });
  if (env.PROVIDERS_OUTCOME !== "success") issues.push({ reason: "provider step did not succeed" });
  // The credentialed step commits to the exact set before simulated tests run.
  const digest = createHash("sha256").update(JSON.stringify(proofs)).digest("hex");
  if (env.PROVIDER_DIGEST !== digest) issues.push({ reason: "provider step digest mismatch" });
  // Missing drills are expected during rollout. A partial set still has
  // to match the successful step byte for byte before any proof is kept.
  if (issues.every(issue => issue.reason === "missing proof")) {
    for (const proof of proofs) {
      try {
        retain(proof.drill + "-provider", proof);
        accepted.push(proof.drill);
      } catch {
        issues.push({ drill: proof.drill, reason: "could not retain proof" });
      }
    }
  }
  return { accepted, issues };
}
