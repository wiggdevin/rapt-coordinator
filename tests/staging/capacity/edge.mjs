import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const digest = data => createHash("sha256").update(data).digest();
const counter = () => ({ ms: [], status: {}, cache: {}, newConnections: 0 });
const increment = (map, key) => { map[key] = (map[key] ?? 0) + 1; };

function percentiles(values) {
  values.sort((a, b) => a - b);
  const at = p => values.length ? Math.ceil(values[Math.ceil(p * values.length) - 1] * 100) / 100 : null;
  return { samples: values.length, p50: at(.50), p95: at(.95), p99: at(.99) };
}

function summary({ ms, ...counters }) {
  return { ...counters, latencyMs: percentiles(ms) };
}

function parseHead(bytes) {
  // This test measures transport. No player trust decision is made from this unsigned read.
  const { payload, protected: header, signature } = JSON.parse(bytes);
  if (!header || !signature || typeof payload !== "string") throw Error();
  const { v, shard_bits: bits, shards, expires_at } = JSON.parse(Buffer.from(payload, "base64url"));
  if (v !== 2 || !Number.isInteger(bits) || bits < 0 || bits > 8 ||
      !Array.isArray(shards) || shards.length !== 2 ** bits || !(Date.parse(expires_at) > Date.now()) ||
      !shards.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))) throw Error();
  return { bits, shards };
}

export async function edge(base, path = "v2/head.json", smoke = false) {
  const root = new URL(base);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(root.hostname);
  if (root.username || root.password || root.search || root.hash ||
      !(root.protocol === "https:" || loopback && root.protocol === "http:") ||
      !/^[\w./-]+$/.test(path) || path.includes("..") || (smoke && !loopback)) throw Error();
  const headUrl = new URL(root.href.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, ""));
  const transport = root.protocol === "https:" ? https : http;
  const shared = new transport.Agent({ keepAlive: true, maxSockets: 512 });
  const target = smoke ? 100 : 100_000;
  const duration = smoke ? 1500 : 890_000;
  const limits = { scans: target, elapsedMs: smoke ? 8000 : 900_000, pairP95UnderMs: 200, throttled: 0, errors: 0 };
  const head = counter(), shard = counter(), pairs = [];
  let errors = 0, throttled = 0, cold = 0, peakInFlight = 0, skipped = 0;
  const pending = new Set();
  const start = performance.now();

  async function get(url, stats, agent) {
    const began = performance.now();
    const isHead = stats === head;
    const response = await new Promise((resolve, reject) => {
      const request = transport.get(url, {
        agent, signal: AbortSignal.timeout(smoke ? 3000 : 8000),
        headers: isHead ? { "Cache-Control": "no-cache" } : {},
      }, res => {
        if (!request.reusedSocket) stats.newConnections++;
        resolve(res);
      });
      request.on("error", reject);
    });
    const status = response.statusCode;
    increment(stats.status, status);
    const cache = String(response.headers["cf-cache-status"] ?? response.headers["x-cache"] ?? "").toUpperCase();
    const known = ["HIT", "MISS", "BYPASS", "STALE", "EXPIRED", "REVALIDATED", "DYNAMIC", "UPDATING"];
    increment(stats.cache, known.includes(cache) ? cache : "OTHER");
    const limited = status === 429 || response.headers["retry-after"] !== undefined;
    if (limited) throttled++;
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > (isHead ? 128 * 1024 : 4 * 1024 * 1024)) throw Error();
      chunks.push(chunk);
    }
    stats.ms.push(performance.now() - began);
    if (limited || status !== 200 || !response.complete) throw Error();
    return Buffer.concat(chunks);
  }

  async function scan(i, due) {
    // A separate agent starts a fresh connection, reused within this pair only.
    const fresh = i % 10 === 0;
    const agent = fresh ? new transport.Agent({ keepAlive: true, maxSockets: 1 }) : shared;
    if (fresh) cold++;
    try {
      const { bits, shards } = parseHead(await get(headUrl, head, agent));
      // Four in five scans are repeat editions. The remaining tail spans 2,000 editions.
      const edition = i % 5 ? Math.floor(i / 5) % 20 : 20 + Math.floor(i / 5) % 2000;
      const hash = shards[digest("edition-" + edition)[0] >> (8 - bits)];
      const url = new URL("shards/" + hash + ".json", headUrl);
      const bytes = await get(url, shard, agent);
      if (digest(bytes).toString("hex") !== hash || !JSON.parse(bytes).editions) throw Error();
      pairs.push(performance.now() - due);
    } finally {
      if (fresh) agent.destroy();
    }
  }

  try {
    for (let i = 0; i < target; i++) {
      const due = start + duration * i / target;
      const delay = due - performance.now();
      if (delay > 0) await sleep(Math.ceil(delay));
      if (performance.now() >= start + limits.elapsedMs) { skipped += target - i; break; }
      if (pending.size >= 512) { skipped++; continue; }
      const work = scan(i, due).catch(() => errors++).finally(() => pending.delete(work));
      pending.add(work);
      peakInFlight = Math.max(peakInFlight, pending.size);
    }
    await Promise.all(pending);
  } finally {
    shared.destroy();
  }
  const elapsedMs = Math.ceil(performance.now() - start);
  const pairMs = percentiles(pairs);
  const metLimits = pairs.length === target && !errors && !throttled && !skipped &&
    elapsedMs <= limits.elapsedMs && pairMs.p95 < limits.pairP95UnderMs;
  return { simulated: loopback, harnessOnly: loopback, smoke, metLimits,
    passed: !loopback && metLimits, limits, elapsedMs, completed: pairs.length,
    errors, skipped, throttled, cold, peakInFlight, head: summary(head), shard: summary(shard), pairMs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await edge(process.env.EDGE_BASE_URL, process.argv[3])
    .catch(() => ({ simulated: true, passed: false, metLimits: false, errors: 1 }));
  await writeFile(process.argv[2], JSON.stringify({ edge: result }) + "\n");
  if (!result.metLimits) process.exitCode = 1;
}
