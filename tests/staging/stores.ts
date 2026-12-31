import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { readStorageConfig } from "../../src/config/index.js";
import { TwoPhaseLedger, type CacheEvent, type PrimaryDurableHook } from "../../src/ledger/wal.js";
import { B2WitnessStore, R2ObjectStore } from "../../src/storage/index.js";
import { S3Client } from "../../src/storage/s3.js";
import { requireStaging } from "../storage/staging-guard.js";

type Provider = "logA" | "witnessB";
export type Fault = {
  provider: Provider;
  method: string;
  key: string;
  action: "stop-before" | "stop-after" | "drop";
  fired?: boolean;
};

export const requests = { logA: 0, witnessB: 0, vercel: 0, postgres: 0 };
export const removed = { logA: 0, witnessB: 0 };
export const started = Date.now();
const child = process.argv[2] === "writer";
const env = process.env;

export function guard() {
  requireStaging(env, env.RAPT_LIVE_STAGING === "1" ? "" : "disabled");
  assert(["all", "providers"].includes(env.SUITE!));
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.match(env.GITHUB_SHA!, /^[0-9a-f]{40}$/);
  assert.match(env.GITHUB_RUN_ID!, /^[1-9]\d*$/);
  assert.match(env.GITHUB_RUN_ATTEMPT!, /^[1-9]\d*$/);
  assert.equal(env.RAPT_STORE_PREFIX, "drills/" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT + "/");
  assert(readStorageConfig(env).checkpoints.privateKey);
}

function config(drill = "") {
  const prefix = env.RAPT_STORE_PREFIX + "providers/" + (drill ? drill + "/" : "");
  return readStorageConfig({ ...env, RAPT_STORE_PREFIX: prefix });
}

// Count every actual attempt including retries. The child emits one byte
// synchronously per fetch so even a deliberate process exit preserves counts.
function transport(provider: Provider, fault?: Fault, cleanup = false) {
  return {
    fetch: async (request: Request) => {
      const match = fault && !fault.fired && fault.provider === provider && fault.method === request.method &&
        new URL(request.url).pathname.endsWith("/" + fault.key);
      if (match && fault.action === "stop-before") stop();
      const remaining = started + (cleanup ? 570_000 : 450_000) - Date.now();
      if (remaining <= 0 || requests[provider] >= (cleanup ? 1999 : child ? 300 : 1700)) {
        throw new Error("Provider budget exhausted");
      }
      requests[provider]++;
      if (child) writeSync(1, provider === "logA" ? "A" : "B");
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(remaining)]);
      const response = await fetch(request, { signal });
      if (match && response.ok) {
        fault.fired = true;
        if (fault.action === "stop-after") stop();
        await response.body?.cancel();
        throw new Error("Lost response");
      }
      return response;
    },
  };
}

function stop(): never {
  if (!child) throw new Error("Only the writer may exit");
  process.exit(86);
}

export function open(drill: string, fault?: Fault, options: {
  primaryHook?: PrimaryDurableHook; readOnly?: boolean; onCacheEvent?: (event: CacheEvent) => void;
} = {}) {
  const { r2, b2, cipher, checkpoints } = config(drill);
  const logA = new R2ObjectStore(r2, transport("logA", fault));
  const witnessB = new B2WitnessStore(b2, transport("witnessB", fault));
  const ledger = new TwoPhaseLedger(logA, witnessB, {
    cipher, checkpoints: options.readOnly ? { ...checkpoints, privateKey: undefined } : checkpoints,
    primaryHook: options.primaryHook, onCacheEvent: options.onCacheEvent,
  });
  return { logA, witnessB, ledger };
}

async function clean(provider: Provider) {
  const { r2, b2 } = config();
  const versions = provider === "witnessB";
  const client = new S3Client(versions ? b2 : r2, transport(provider, undefined, true));
  const objects = await client.list("", versions);
  let failed = false;
  for (const { key, versionId } of objects) {
    try {
      if (versions && !versionId) throw new Error("Missing version");
      await client.request("DELETE", key, { query: versionId ? { versionId } : {} });
      removed[provider]++;
    } catch { failed = true; }
  }
  assert.equal((await client.list("", versions)).length, 0);
  assert(!failed);
}

export async function cleanup() {
  const outcomes = await Promise.allSettled([clean("logA"), clean("witnessB")]);
  assert(outcomes.every(result => result.status === "fulfilled"));
}
