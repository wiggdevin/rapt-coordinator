import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const storage = [
  "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY",
  "WAL_CHECKPOINT_LEDGER_ID", "WAL_CHECKPOINT_PUBLIC_KEY_PEM", "WAL_CHECKPOINT_PRIVATE_KEY_PEM",
  "WAL_AES_GCM_KEY_HEX", "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL",
  "WITNESS_B_ENDPOINT", "WITNESS_B_BUCKET", "WITNESS_B_REGION",
];
const vercel = ["VERCEL_TOKEN", "VERCEL_PROJECT_ID", "VERCEL_PRODUCTION_PROJECT_ID"];
const isolation = [
  "AGENT_R2_ACCESS_KEY_ID", "AGENT_R2_SECRET_ACCESS_KEY", "AGENT_R2_BUCKET",
  "AGENT_WITNESS_B_ACCESS_KEY_ID", "AGENT_WITNESS_B_SECRET_ACCESS_KEY", "AGENT_WITNESS_B_BUCKET",
  "AGENT_VERCEL_TOKEN", "AGENT_VERCEL_PROJECT_ID",
];
const settings = [
  ...isolation,
  ...storage, ...vercel, "VERCEL_TEAM_ID", "EDGE_MANIFEST_SIGNING_KEY", "EDGE_PUBLIC_BASE_URL", "R2_BUCKET_EDGE", "R2_BUCKET_MEDIA",
  "PRODIGI_API_KEY", "DATABASE_URL", "DATABASE_DIRECT_URL", "PRINT_CALLBACK_TOKEN_SECRET", "PRINT_CALLBACK_BASE_URL",
];

function reject(name) {
  console.error(name);
  process.exitCode = 1;
}

function preflight() {
  if (!["live", "all", "chaos", "load"].includes(env.SUITE)) return reject("SUITE");
  const live = env.SUITE === "live" || env.SUITE === "all";
  const required = new Set(live ? storage : []);
  if (live && env.RAPT_ENVIRONMENT !== "staging") reject("RAPT_ENVIRONMENT");
  if (vercel.some(key => env[key] !== undefined)) {
    required.add("VERCEL_TOKEN");
    const { VERCEL_PROJECT_ID: project, VERCEL_PRODUCTION_PROJECT_ID: production } = env;
    if (!/^prj_\S+$/.test(project) || project === production) reject("VERCEL_PROJECT_ID");
    if (!/^prj_\S+$/.test(production)) reject("VERCEL_PRODUCTION_PROJECT_ID");
  }
  for (const key of settings) {
    const value = env[key]?.trim();
    if (!value && !required.has(key)) continue;
    if (!value) reject(key);
    else if (value.length < 8) reject(key + " too short to scan for");
    else if (key.endsWith("_BUCKET") || key.startsWith("R2_BUCKET_")) {
      if (!/-staging-[0-9a-f]{6,}$/.test(env[key])) reject(key);
    }
  }
  if (env.PRODIGI_BASE_URL !== undefined && !/^https:\/\/api\.sandbox\.prodigi\.com\/v4\.0\/?$/.test(env.PRODIGI_BASE_URL)) {
    reject("PRODIGI_BASE_URL");
  }
}

function variants(value) {
  const parts = [value];
  if (value.startsWith("-----BEGIN ")) {
    parts.push(...value.split(/\r?\n/), JSON.stringify(value).slice(1, -1));
  }
  if (URL.canParse(value)) {
    const url = new URL(value);
    parts.push(url.host, url.hostname, url.password, decodeURIComponent(url.password));
  }
  const forms = new Set();
  for (const part of parts.filter(Boolean)) {
    const bytes = Buffer.from(part);
    const encoded = encodeURIComponent(part);
    const base64 = bytes.toString("base64");
    forms.add(part);
    forms.add(part.toLowerCase());
    forms.add(part.toUpperCase());
    forms.add(base64);
    forms.add(base64.replace(/=+$/, ""));
    forms.add(bytes.toString("base64url"));
    forms.add(base64.replaceAll("+", "-").replaceAll("/", "_"));
    forms.add(bytes.toString("hex"));
    forms.add(bytes.toString("hex").toUpperCase());
    forms.add(encoded);
    forms.add(encoded.replaceAll("%20", "+"));
    forms.add(encoded.replace(/%[A-F0-9]{2}/g, match => match.toLowerCase()));
  }
  return forms;
}

function scan(mode = "results") {
  const patterns = settings.filter(key => env[key]?.trim()).map(key => [key, variants(env[key].trim())]);
  // The private file is gone. Screen for the PEM markers and the common
  // Ed25519 PKCS#8 header (the first 12 bytes precede all key material).
  for (const marker of ["-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----", "MC4CAQAwBQYDK2Vw"]) {
    patterns.push(["WAL_CHECKPOINT_PRIVATE_KEY_PEM", variants(marker)]);
  }
  function check(text) {
    for (const [key, forms] of patterns) {
      for (const form of forms) if (text.includes(form)) {
        reject(key);
        process.exit(1);
      }
    }
  }
  function checkJson(body) {
    check(body);
    JSON.parse(body, (key, value) => {
      check(key);
      if (typeof value === "string") check(value);
      return value;
    });
  }
  if (mode === "screen") return checkJson(readFileSync(0, "utf8"));
  const dir = join(env.RUNNER_TEMP, mode);
  if (!lstatSync(dir).isDirectory()) process.exit(1);
  const files = readdirSync(dir);
  if (mode === "results" && !files.includes("summary.json")) process.exit(1);
  for (const file of files) {
    const path = join(dir, file);
    if (!/^(summary|load-metrics|ledger-metrics|drill-\d\d-[\w-]+)\.json$/.test(file) || !lstatSync(path).isFile()) process.exit(1);
    const body = readFileSync(path, "utf8");
    check(file);
    checkJson(body);
  }
}

try {
  switch (process.argv[2]) {
    case "preflight": preflight(); break;
    case "screen": scan("screen"); break;
    case "scan-providers": scan(env.SUITE === "all" ? "provider-proofs" : "results"); break;
    case "preflight-providers":
      if (env.EDGE_PUBLIC_BASE_URL?.trim()) {
        const base = URL.canParse(env.EDGE_PUBLIC_BASE_URL) && new URL(env.EDGE_PUBLIC_BASE_URL);
        if (!base || base.protocol !== "https:" || base.username || base.password || /[?#\s]/.test(env.EDGE_PUBLIC_BASE_URL)) {
          reject("EDGE_PUBLIC_BASE_URL");
        }
      }
      for (const name of [...vercel, "VERCEL_TEAM_ID"]) if (!env[name]?.trim()) reject(name);
      if (!/^prj_[A-Za-z0-9]+$/.test(env.VERCEL_PROJECT_ID)) reject("VERCEL_PROJECT_ID");
      if (!/^prj_[A-Za-z0-9]+$/.test(env.VERCEL_PRODUCTION_PROJECT_ID)) reject("VERCEL_PRODUCTION_PROJECT_ID");
      for (const key of [...isolation, "R2_BUCKET_MEDIA", "R2_BUCKET_EDGE", ...vercel, "VERCEL_TEAM_ID"]) {
        if (env[key]?.trim() && /\s/.test(env[key])) reject(key);
      }
      for (const key of isolation) if (env[key] && env[key] === env[key.slice(6)]) reject(key);
      const buckets = [env.R2_BUCKET_WAL, env.R2_BUCKET_MEDIA, env.R2_BUCKET_EDGE, env.AGENT_R2_BUCKET].filter(Boolean);
      if (new Set(buckets).size !== buckets.length) reject("R2 buckets");
      if (env.AGENT_VERCEL_PROJECT_ID?.trim() && (!/^prj_[A-Za-z0-9]+$/.test(env.AGENT_VERCEL_PROJECT_ID) ||
          env.AGENT_VERCEL_PROJECT_ID === env.VERCEL_PRODUCTION_PROJECT_ID)) reject("AGENT_VERCEL_PROJECT_ID");
      preflight();
      break;
    case "scan": scan(); break;
    default: process.exit(1);
  }
} catch {
  // Parser errors can contain evidence or configuration values.
  process.exitCode = 1;
}
