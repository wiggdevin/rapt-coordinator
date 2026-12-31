import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";
import http from "node:http";
import https from "node:https";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const digest = data => createHash("sha256").update(data).digest();
const counter = () => ({ ms: [], failed: [], timedOut: [], status: {}, cache: {}, newConnections: 0 });
const increment = (map, key) => { map[key] = (map[key] ?? 0) + 1; };

function percentiles(values) {
  values.sort((a, b) => a - b);
  const at = p => values.length ? Math.ceil(values[Math.ceil(p * values.length) - 1] * 100) / 100 : null;
  return { samples: values.length, p50: at(.50), p95: at(.95), p99: at(.99) };
}

function summary({ ms, failed, timedOut, ...counters }) {
  return { ...counters, latencyMs: percentiles(ms),
    failedMs: percentiles(failed), timedOutMs: percentiles(timedOut) };
}

function parseHead(bytes, minimum) {
  // This test measures transport. No player trust decision is made from this unsigned read.
  const { payload, protected: header, signature } = JSON.parse(bytes);
  if (!header || !signature || typeof payload !== "string") throw Error();
  const { v, shard_bits: bits, shards, generation, expires_at } = JSON.parse(Buffer.from(payload, "base64url"));
  if (!Number.isSafeInteger(generation) || generation < minimum ||
      v !== 2 || !Number.isInteger(bits) || bits < 0 || bits > 8 ||
      !Array.isArray(shards) || shards.length !== 2 ** bits || !(Date.parse(expires_at) > Date.now()) ||
      !shards.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))) throw Error();
  return { bits, shards, generation };
}

export async function stagingTarget(root, resolve = lookup) {
  const host = root.hostname.replace(/\.+$/, "").replace(/^\[|\]$/g, "");
  if (process.env.RAPT_ENVIRONMENT !== "staging" || root.protocol !== "https:" ||
      host === "raptcards.com" || host.endsWith(".raptcards.com")) throw Error();
  const blocked = new BlockList();
  for (const [network, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10],
    ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) {
    blocked.addSubnet(network, bits);
  }
  blocked.addSubnet("::", 96, "ipv6");
  blocked.addSubnet("fc00::", 7, "ipv6");
  blocked.addSubnet("fe80::", 10, "ipv6");
  const answers = await resolve(host, { all: true });
  if (!answers.length || answers.some(a => blocked.check(a.address, a.family === 6 ? "ipv6" : "ipv4"))) throw Error();
  // Reuse only a validated address for every connection, keeping the URL host for TLS.
  const { address, family } = answers[0];
  return { autoSelectFamily: false, lookup: (_host, _options, done) => done(null, address, family) };
}

export async function edge(base, path = "v2/head.json", smoke = false) {
  const root = new URL(base);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(root.hostname);
  if (root.username || root.password || root.search || root.hash ||
      !(root.protocol === "https:" || loopback && root.protocol === "http:") ||
      !/^[\w./-]+$/.test(path) || path.includes("..") || (smoke && !loopback)) throw Error();
  const network = smoke ? {} : await stagingTarget(root);
  const headUrl = new URL(root.href.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, ""));
  const transport = root.protocol === "https:" ? https : http;
  const shared = new transport.Agent({ keepAlive: true, maxSockets: 512 });
  const target = smoke ? 100 : 100_000;
  const duration = smoke ? 1500 : 890_000;
  const limits = { scans: target, elapsedMs: smoke ? 8000 : 900_000, pairP95UnderMs: 200, throttled: 0, errors: 0 };
  const head = counter(), shard = counter(), pairs = [];
  let highest = 0, completed = 0;
  let errors = 0, throttled = 0, cold = 0, peakInFlight = 0, skipped = 0;
  const pending = new Set();
  const start = performance.now();

  async function get(url, stats, agent, validate) {
    const began = performance.now();
    const signal = AbortSignal.timeout(smoke ? 3000 : 8000);
    try {
      const value = validate(await read(url, stats, agent, signal));
      stats.ms.push(performance.now() - began);
      return value;
    } catch (error) {
      (signal.aborted ? stats.timedOut : stats.failed).push(performance.now() - began);
      throw error;
    }
  }

  async function read(url, stats, agent, signal) {
    const isHead = stats === head;
    const response = await new Promise((resolve, reject) => {
      const request = transport.get(url, {
        ...network, agent, signal,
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
    if (limited || status !== 200 || !response.complete) throw Error();
    return Buffer.concat(chunks);
  }

  async function scan(i, due) {
    // A separate agent starts a fresh connection, reused within this pair only.
    const fresh = i % 10 === 0;
    const agent = fresh ? new transport.Agent({ keepAlive: true, maxSockets: 1 }) : shared;
    if (fresh) cold++;
    try {
      const minimum = highest;
      const { bits, shards } = await get(headUrl, head, agent, bytes => {
        const manifest = parseHead(bytes, minimum);
        highest = Math.max(highest, manifest.generation);
        return manifest;
      });
      if (throttled) { skipped++; return; }
      // Four in five scans are repeat editions. The remaining tail spans 2,000 editions.
      const edition = i % 5 ? Math.floor(i / 5) % 20 : 20 + Math.floor(i / 5) % 2000;
      const hash = shards[digest("edition-" + edition)[0] >> (8 - bits)];
      const url = new URL("shards/" + hash + ".json", headUrl);
      await get(url, shard, agent, bytes => {
        if (digest(bytes).toString("hex") !== hash || !JSON.parse(bytes).editions) throw Error();
      });
      completed++;
    } catch {
      errors++;
    } finally {
      if (fresh) agent.destroy();
    }
    pairs.push(performance.now() - due);
  }

  try {
    for (let i = 0; i < target; i++) {
      const due = start + duration * i / target;
      const delay = due - performance.now();
      if (delay > 0) await sleep(Math.ceil(delay));
      if (throttled || performance.now() >= start + limits.elapsedMs) { skipped += target - i; break; }
      if (pending.size >= 512) { skipped++; continue; }
      const work = scan(i, due).finally(() => pending.delete(work));
      pending.add(work);
      peakInFlight = Math.max(peakInFlight, pending.size);
    }
    await Promise.all(pending);
  } finally {
    shared.destroy();
  }
  const elapsedMs = Math.ceil(performance.now() - start);
  const pairMs = percentiles(pairs);
  const metLimits = completed === target && !errors && !throttled && !skipped &&
    elapsedMs <= limits.elapsedMs && pairMs.p95 < limits.pairP95UnderMs;
  return { simulated: loopback, harnessOnly: loopback, smoke, metLimits,
    passed: !loopback && metLimits, limits, elapsedMs, completed,
    errors, skipped, throttled, cold, peakInFlight, head: summary(head), shard: summary(shard), pairMs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await edge(process.env.EDGE_BASE_URL, process.argv[3])
    .catch(() => ({ simulated: true, passed: false, metLimits: false, errors: 1 }));
  await writeFile(process.argv[2], JSON.stringify({ edge: result }) + "\n");
  if (!result.passed) process.exitCode = 1;
}
