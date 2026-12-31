import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { PostgresPrintQueue } from "../../../dist/queue/index.js";
import { PrintRouter, printHandler, PRODIGI_SKU_US_BLANK_ENVELOPE } from "../../../dist/print/index.js";
import { vendor } from "./vendor.mjs";

const minute = 60_000;
const task = orderId => ({ type: "print.submit", generation: 1, orderId, vendor: "prodigi" });

function submission(ref) {
  return {
    artworkExpiresAt: new Date(Date.now() + 48 * 60 * minute),
    job: {
      client_order_id: ref, edition_id: "fixture", copies: 1, sku: PRODIGI_SKU_US_BLANK_ENVELOPE,
      fulfillment_mode: "ship_to_buyer_blank_envelope",
      artwork_url: "https://example.invalid/print/art", artwork_sha256: "0".repeat(64),
      recipient: { name: "fixture", city: "fixture", line1: "fixture", state: "CA", postal_code: "00000", country_code: "US" },
    },
  };
}

function latency(values) {
  values.sort((a, b) => a - b);
  const at = p => values.length ? Math.ceil(values[Math.ceil(p * values.length) - 1]) : null;
  return { p50: at(.5), p95: at(.95), p99: at(.99), samples: values.length };
}

export async function orders(smoke = false) {
  const url = new URL(process.env.DATABASE_DIRECT_URL);
  if (!["127.0.0.1", "localhost"].includes(url.hostname) || url.search || url.password || url.hash) throw Error();
  process.env.PRINT_ASSET_ALLOWED_HOSTS = "example.invalid/print";
  const schema = "cap_" + randomUUID().replaceAll("-", "");
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  const saved = new Map(), planned = new Map(), accepted = [], ready = new Map();
  const offsets = smoke ? Array.from({ length: 10 }, (_, i) => i * 75) : [
    ...Array.from({ length: 375 }, (_, i) => i * 2400),
    ...Array.from({ length: 625 }, (_, i) => 15 * minute + i * 480),
  ];
  const duration = smoke ? 750 : 20 * minute;
  const drainLimit = smoke ? 25_000 : 19 * minute;
  let queue, service, errors = 0;
  const error = () => { errors++; };
  db.on("error", error);
  await db.connect();
  try {
    queue = await PostgresPrintQueue.open({
      schema, onError: error,
      ...(smoke && { limits: { prodigi: { concurrency: 4, requestsPerHour: 180_000 } } }),
    });
    service = await vendor(queue, db, schema, ready, smoke);
    const handler = printHandler(new PrintRouter(service.adapter), {
      clientOrderId: async t => t.orderId,
      loadForSubmission: async t => submission(t.orderId),
      canSubmit: async () => true,
      order: async t => saved.get(t.orderId) ?? null,
      async recordOrder(t, order) {
        if (!saved.has(t.orderId)) accepted.push(performance.now() - planned.get(t.orderId));
        const binding = { order, disposition: "active", acceptedAt: new Date() };
        saved.set(t.orderId, binding);
        return binding;
      },
    }, queue);
    await queue.work(async (task, ...args) => {
      const next = await handler(task, ...args);
      // A terminal notification can now withdraw the scheduled one-hour poll.
      if (task.type === "print.submit" && saved.has(task.orderId)) ready.set(task.orderId, saved.get(task.orderId));
      return next;
    });
    // Read the effective defaults from the pinned implementation, including the pg-boss pool.
    const pool = queue.boss.getDb().pool;
    const { prodigi, cardly } = queue.limits;
    const { rows: [config] } = await db.query(`SELECT current_setting('max_connections')::int AS connections,
      current_setting('server_version_num')::int / 10000 AS version`);
    const sampleMs = smoke ? 50 : 250;
    let peakPool = pool.totalCount, peakWaiting = 0, peakConnections = 0, peakDepth = 0;
    const observePool = () => {
      peakPool = Math.max(peakPool, pool.totalCount);
      peakWaiting = Math.max(peakWaiting, pool.waitingCount);
    };
    pool.on("connect", observePool);
    let enqueued = 0, lateMs = 0, remaining = offsets.length;
    const start = performance.now();
    const end = start + duration;
    // All timers are armed before the first INSERT. Nothing waits for a worker or an earlier arrival.
    const arrivals = offsets.map((offset, index) => {
      const ref = String(index);
      planned.set(ref, start + offset);
      return sleep(Math.max(0, Math.ceil(start + offset - performance.now()))).then(async () => {
        lateMs = Math.max(lateMs, performance.now() - start - offset);
        if (await queue.enqueue(task(ref))) enqueued++;
        else errors++;
      }).catch(error).finally(() => remaining--);
    });
    let stats, drained = false, drainMs = null;
    do {
      observePool();
      const { rows: [sample] } = await db.query("SELECT count(*)::int AS used FROM pg_stat_activity WHERE backend_type='client backend'");
      peakConnections = Math.max(peakConnections, sample.used);
      stats = await queue.stats();
      const depth = stats.pending + stats.active + stats.retrying;
      peakDepth = Math.max(peakDepth, depth);
      const elapsed = performance.now() - end;
      if (elapsed >= 0 && !remaining && !depth && !service.pending.size) {
        drainMs = Math.ceil(elapsed);
        drained = drainMs <= drainLimit;
        break;
      }
      await sleep(sampleMs);
    } while (performance.now() < end + drainLimit);
    await Promise.all(arrivals);
    const result = await service.report();
    const unfinished = offsets.length - result.terminal;
    const phases = smoke ? [{ count: 10, spacingMs: 75 }] : [
      { count: 375, perHour: 1500, durationMs: 15 * minute },
      { count: 625, perHour: 7500, durationMs: 5 * minute },
    ];
    const limits = { planned: offsets.length, durationMs: duration, drainMs: drainLimit,
      maxConnections: config.connections, poolMax: pool.options.max, duplicateOrders: 0, eventsLost: 0,
      unfinished: 0, errors: 0, dead: 0, stuck: 0 };
    const passed = drained && !errors && !stats.dead && !stats.stuck && peakConnections < limits.maxConnections &&
      !unfinished && !result.errors && !result.eventsLost && !result.duplicateOrders &&
      enqueued === offsets.length && accepted.length === offsets.length &&
      (!smoke || (result.reversed && result.lostReplies && result.rateLimited && result.unavailable));
    return {
      simulated: true, smoke, harnessOnly: smoke, passed: Boolean(passed), limits, postgresMajor: config.version,
      workers: { prodigi, cardly, localConcurrency: prodigi.concurrency + cardly.concurrency },
      phases, enqueued, maxArrivalLagMs: Math.ceil(lateMs),
      acceptanceMs: latency(accepted), sampleMs, peakDepth, peakPool, peakWaiting, peakConnections,
      drained, drainMs, outstanding: stats.pending + stats.active + stats.retrying,
      dead: stats.dead, stuck: stats.stuck, unfinished, errors, vendor: result,
    };
  } finally {
    try { await queue?.stop(); }
    finally {
      await service?.close();
      if (queue) await db.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.end();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await orders(process.argv.includes("--smoke")).catch(() => ({ simulated: true, passed: false, errors: 1 }));
  await writeFile(process.argv[2], JSON.stringify({ orders: report }) + "\n");
  if (!report.passed) process.exitCode = 1;
}
