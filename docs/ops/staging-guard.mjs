import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const required = [
  "RAPT_ENVIRONMENT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID",
  "WITNESS_B_SECRET_ACCESS_KEY", "WAL_AES_GCM_KEY_HEX", "EDGE_MANIFEST_SIGNING_KEY",
  "PRODIGI_API_KEY", "VERCEL_TOKEN", "DATABASE_URL", "DATABASE_DIRECT_URL", "PRINT_CALLBACK_TOKEN_SECRET",
  "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL", "R2_BUCKET_EDGE", "R2_BUCKET_MEDIA", "WITNESS_B_ENDPOINT",
  "WITNESS_B_BUCKET", "WITNESS_B_REGION", "PRODIGI_BASE_URL", "PRODIGI_DEFAULT_SKU", "RESEND_FROM_DOMAIN",
  "VERCEL_PROJECT_ID", "VERCEL_TEAM_ID", "PRINT_CALLBACK_BASE_URL",
];

function preflight() {
  const missing = required.filter(key => !env[key]?.trim());
  if (missing.length) {
    console.error(missing.join("\n"));
    process.exit(1);
  }
  const checks = {
    environment: env.RAPT_ENVIRONMENT === "staging",
    wal: env.R2_BUCKET_WAL.endsWith("-staging"),
    edge: env.R2_BUCKET_EDGE.endsWith("-staging"),
    media: env.R2_BUCKET_MEDIA.endsWith("-staging"),
    witness: env.WITNESS_B_BUCKET.includes("-staging-"),
    prodigi: /^https:\/\/api\.sandbox\.prodigi\.com\/v4\.0\/?$/.test(env.PRODIGI_BASE_URL),
    vercel: !env.VERCEL_PRODUCTION_PROJECT_ID ||
      env.VERCEL_PROJECT_ID.trim() !== env.VERCEL_PRODUCTION_PROJECT_ID.trim(),
  };
  for (const [name, ok] of Object.entries(checks)) {
    console.log(name + (ok ? " pass" : " fail"));
    if (!ok) process.exitCode = 1;
  }
}

// Scan the exact upload set, including filenames and JSON-escaped values. No diagnostics.
function scan() {
  const secrets = [...required, "VERCEL_PRODUCTION_PROJECT_ID"]
    .filter(key => !["RAPT_ENVIRONMENT", "PRODIGI_BASE_URL", "PRODIGI_DEFAULT_SKU", "RESEND_FROM_DOMAIN"].includes(key))
    .map(key => env[key]).filter(Boolean);
  const dir = join(env.RUNNER_TEMP, "results");
  if (!lstatSync(dir).isDirectory()) process.exit(1);
  const files = readdirSync(dir);
  if (!files.includes("summary.json")) process.exit(1);
  for (const file of files) {
    const path = join(dir, file);
    if (!/^(summary|load-metrics|drill-\d\d-[\w-]+)\.json$/.test(file) || !lstatSync(path).isFile()) process.exit(1);
    const body = readFileSync(path, "utf8");
    const check = text => {
      if (secrets.some(secret => text.includes(secret))) process.exit(1);
    };
    check(file);
    check(body);
    JSON.parse(body, (key, value) => {
      check(key);
      if (typeof value === "string") check(value);
      return value;
    });
  }
}

switch (process.argv[2]) {
  case "preflight": preflight(); break;
  case "scan": scan(); break;
  default: process.exit(1);
}
