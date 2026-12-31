import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { appendFileSync, writeSync } from "node:fs";
import { readStorageConfig } from "../../src/config/index.js";
import { TwoPhaseLedger, StorageUnavailableError, type CacheEvent, type PrimaryDurableHook } from "../../src/ledger/wal.js";
import { B2WitnessStore, R2ObjectStore } from "../../src/storage/index.js";
import { S3Client } from "../../src/storage/s3.js";
import { requireStaging } from "../storage/staging-guard.js";

type Provider = "logA" | "witnessB";
export type Fault = {
  provider: Provider;
  method: string;
  key: string;
  action: "stop-after" | "drop";
  fired?: boolean;
};

const listings = {
  logA: { length: "absent", encoding: "absent", paged: false },
  witnessB: { length: "absent", encoding: "absent", paged: false },
};
export let failedResponse = "";
export function resetResponse() { failedResponse = ""; }

export const requests = { logA: 0, witnessB: 0, postgres: 0, vercel: 0, media: 0, edgeStorage: 0, edge: 0, print: 0 };
export const removed = { logA: 0, witnessB: 0, media: 0, edgeStorage: 0, edge: 0 };
export const started = Date.now();
const child = process.argv[2] === "writer";
const env = process.env;

export function guard() {
  requireStaging(env, env.RAPT_LIVE_STAGING === "1" ? "" : "disabled");
  assert(env.RUNNER_TEMP?.trim() && env.GITHUB_OUTPUT?.trim());
  assert.equal(env.SUITE, "all");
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
export function transport(provider: keyof typeof requests, fault?: Fault, cleanup = false) {
  return {
    fetch: async (request: Request) => {
      const match = fault && !fault.fired && fault.provider === provider && fault.method === request.method &&
        new URL(request.url).pathname.endsWith("/" + fault.key);
      const remaining = started + (cleanup ? 570_000 : 450_000) - Date.now();
      if (remaining <= 0 || requests[provider] >= (cleanup ? 1999 : child ? 300 : 1700)) {
        throw new Error("Provider budget exhausted");
      }
      requests[provider]++;
      if (child) writeSync(1, provider === "logA" ? "A" : "B");
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(remaining)]);
      const response = await fetch(request, { signal });
      const query = new URL(request.url).searchParams;
      if (response.ok && (provider === "logA" || provider === "witnessB") && query.has("prefix")) {
        const length = response.headers.get("content-length") ?? "absent";
        const encoding = response.headers.get("content-encoding") ?? "absent";
        const sample = listings[provider];
        sample.length = /^\d{1,10}$|^absent$/.test(length) ? length : "other";
        sample.encoding = ["absent", "identity", "gzip", "br", "deflate", "zstd"].includes(encoding) ? encoding : "other";
        sample.paged ||= query.has("continuation-token") || query.has("version-id-marker");
      }
      if (!response.ok && !(provider === "logA" && request.method === "GET" && response.status === 404)) {
        failedResponse = " " + provider + " HTTP " + response.status;
      }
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

export function edgeStore(prefix: string) {
  assert.equal(prefix, env.RAPT_STORE_PREFIX + "providers/drill-10/");
  assert.match(prefix, /^drills\/[1-9]\d*-[1-9]\d*\/providers\/drill-10\/$/);
  assert.match(env.R2_BUCKET_EDGE!, /-staging-[0-9a-f]{6,}$/);
  assert.notEqual(env.R2_BUCKET_EDGE, env.R2_BUCKET_WAL);
  assert.notEqual(env.R2_BUCKET_EDGE, env.R2_BUCKET_MEDIA);
  const { r2 } = readStorageConfig({ ...env, RAPT_STORE_PREFIX: prefix, R2_BUCKET_WAL: env.R2_BUCKET_EDGE });
  const runtime = transport("edge");
  return {
    store: new R2ObjectStore(r2, runtime),
    fetch: runtime.fetch,
    clear: () => emptyPrefix(new S3Client(r2, transport("edge", undefined, true)), "edge",
      Math.min(Date.now() + 45_000, started + 480_000)),
  };
}

async function clean(provider: Provider) {
  const { r2, b2 } = config();
  const versions = provider === "witnessB";
  const client = new S3Client(versions ? b2 : r2, transport(provider, undefined, true));
  await emptyPrefix(client, provider);
}

export async function emptyPrefix(client: Pick<S3Client, "list" | "request">, provider: keyof typeof removed,
  deadline = started + 570_000, pause: (ms: number) => Promise<void> = sleep) {
  const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const versions = provider === "witnessB";
  let backoff = 250;
  let lastError: unknown;
  let remaining: number | undefined;
  while (Date.now() < deadline && requests[provider] < 1999) {
    try {
      const objects = await client.list("", versions, undefined, signal);
      remaining = objects.length;
      if (!remaining) return;
      let permanent = false;
      for (const { key, versionId } of objects) {
        if (Date.now() >= deadline) break;
        if (versions && !versionId) throw new Error("Missing version");
        try {
          await client.request("DELETE", key, { signal, query: versionId ? { versionId } : {} });
          removed[provider]++;
          remaining--;
        } catch (error) {
          lastError = error;
          if (!(error instanceof StorageUnavailableError)) permanent = true;
        }
      }
      if (permanent) break;
      if (!remaining) continue;
    } catch (error) {
      lastError = error;
      if (!(error instanceof StorageUnavailableError)) break;
    }
    await pause(Math.min(backoff, Math.max(0, deadline - Date.now())));
    backoff = Math.min(2000, backoff * 2);
  }
  console.log(JSON.stringify({ provider, unconfirmed: remaining ?? "unknown" }));
  throw lastError ?? new StorageUnavailableError();
}

export async function cleanup() {
  const outcomes = await Promise.allSettled([clean("logA"), clean("witnessB")]);
  for (const result of outcomes) if (result.status === "rejected") throw result.reason;
}

export function reportListings() {
  if (env.GITHUB_STEP_SUMMARY) for (const [provider, data] of Object.entries(listings)) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${provider} last list Content-Length ${data.length}, Content-Encoding ${data.encoding}, continuation seen ${data.paged}.\n\n`);
  }
}
