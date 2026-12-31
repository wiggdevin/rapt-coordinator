import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { PostgresPrintQueue } from "../../../dist/queue/index.js";
import { PrintRouter, printHandler, PRODIGI_SKU_US_BLANK_ENVELOPE } from "../../../dist/print/index.js";
import { vendor, vendorCeiling, vendorWindowMs } from "./vendor.mjs";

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

function failed(smoke) {
  return { simulated: true, smoke, passed: false, metLimits: false, errors: 1, sustained_1500_per_hour: false };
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
  const observationMs = smoke ? 25_000 : 5 * minute;
  const enqueueMs = [], callMs = [];
  let queue, service, workerStopTimedOut = false, errors = 0;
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
        if (!saved.has(t.orderId)) {
          const at = performance.now();
          accepted.push({ at, ms: at - planned.get(t.orderId) });
        }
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
    const windowStart = start + (smoke ? 0 : 10 * minute);
    const cutoff = end + observationMs;
    // All timers are armed before the first INSERT. Nothing waits for a worker or an earlier arrival.
    const arrivals = offsets.map((offset, index) => {
      const ref = String(index);
      planned.set(ref, start + offset);
      return sleep(Math.max(0, Math.ceil(start + offset - performance.now()))).then(async () => {
        const began = performance.now();
        lateMs = Math.max(lateMs, began - start - offset);
        if (!await queue.enqueue(task(ref))) return errors++;
        const at = performance.now();
        enqueued++;
        enqueueMs.push(at - start - offset);
        callMs.push(at - began);
      }).catch(error).finally(() => remaining--);
    });
    let stats, drainMs = null, backlogSamples = 0, samples = 0;
    do {
      observePool();
      const { rows: [sample] } = await db.query(`SELECT
        (SELECT count(*)::int FROM pg_stat_activity WHERE backend_type='client backend') AS used,
        count(*)::int AS backlog FROM ${schema}.job WHERE name='print_work'
        AND state IN ('created','active','retry') AND data->>'type'='print.submit'`);
      peakConnections = Math.max(peakConnections, sample.used);
      stats = await queue.stats();
      const depth = stats.pending + stats.active + stats.retrying;
      peakDepth = Math.max(peakDepth, depth);
      const now = performance.now();
      if (now >= windowStart && now < cutoff) {
        samples++;
        if (sample.backlog) backlogSamples++;
      }
      if (now >= end && !remaining && !depth && !service.pending.size) {
        drainMs ??= Math.ceil(now - end);
        if (smoke) break;
      }
      await sleep(sampleMs);
    } while (performance.now() < cutoff);
    await Promise.all(arrivals);
    const stop = Math.min(performance.now(), cutoff);
    // Wait for active workers while leaving the database and callback gate available.
    const workerStopTimeoutMs = smoke ? 5000 : 45_000;
    workerStopTimedOut = await Promise.race([
      queue.boss.offWork("print_work", { wait: true }).then(() => false),
      sleep(workerStopTimeoutMs, true, { ref: false }),
    ]);
    if (workerStopTimedOut) return { ...failed(smoke), workerStopTimedOut, workerStopTimeoutMs };
    // Allow a terminal callback that just started to reach the inbox.
    const grace = performance.now() + 2000;
    while (service.pending.size && performance.now() < grace) await sleep(50);
    if (service.pending.size) error();
    stats = await queue.stats();
    const result = await service.report();
    // Count each initial durable job once. A retry may have a new physical id.
    const { rows } = await db.query(`SELECT data->>'orderId' AS ref,
      count(*) FILTER (WHERE replace(id::text,'-','')=left(singleton_key,32) AND data->>'type'='print.submit')::int AS originals,
      bool_or(state IN ('created','retry','active') AND data->>'type'='print.submit'
        AND start_after <= now() + interval '1 hour') AS queued,
      bool_or(state IN ('created','retry','active') AND data->>'type'='print.submit'
        AND start_after > now() + interval '1 hour') AS overdue,
      count(*) FILTER (WHERE state IN ('created','retry') AND data->>'type'='print.reconcile'
        AND start_after > now())::int AS polls
      FROM ${schema}.job WHERE name='print_work' GROUP BY 1`);
    const durable = new Set(rows.filter(r => r.originals).map(r => r.ref));
    const backlog = new Set(rows.filter(r => r.queued).map(r => r.ref));
    const futurePolls = rows.reduce((n,r) => n + r.polls, 0);
    const duplicate = rows.filter(r => r.originals > 1).length;
    const missing = [...planned.keys()].filter(ref => !durable.has(ref)).length;
    const overdue = new Set(rows.filter(r => r.overdue).map(r => r.ref));
    const unaccounted = [...planned.keys()].filter(ref => overdue.has(ref) ||
      (!backlog.has(ref) && !service.shipped.has(ref))).length;
    const perHour = times => smoke ? null : times.filter(t => t >= windowStart && t < stop).length * 3600000 / (stop - windowStart);
    const achieved = perHour(service.fulfilled);
    const ceiling = smoke ? null : vendorCeiling;
    const minimumPerHour = smoke ? null : ceiling * .92;
    const maxWorkerRequestsPerHour = smoke ? null : ceiling * 1.01;
    const workerRequestsPerHour = perHour(service.requests);
    const vendorRequestsPerHour = perHour(service.vendorRequests);
    const clearSeconds = rate => rate ? Math.ceil(1500 * 3600 / rate) : null;
    // Keep the observed request mix and never project faster than the measured drain.
    const ordersPerHourCountingAllRequests = vendorRequestsPerHour > 0
      ? achieved * Math.min(1, ceiling / vendorRequestsPerHour) : null;
    const secondsFor1500CountingAllRequests = clearSeconds(ordersPerHourCountingAllRequests);
    const plannedPhases = smoke ? [{ count: 10, spacingMs: 75 }] : [
      { count: 375, perHour: 1500, durationMs: 15 * minute },
      { count: 625, perHour: 7500, durationMs: 5 * minute },
    ];
    const limits = { planned: offsets.length, durationMs: duration, observationMs,
      maxConnections: config.connections, poolMax: pool.options.max, duplicateOrders: 0, syntheticEventsLost: 0,
      plannedToAcceptP99Ms: 1000, breaches: 0,
      missing: 0, duplicate: 0, unaccounted: 0, errors: 0, dead: 0, stuck: 0 };
    const plannedToAcceptMs = latency(enqueueMs);
    const intakeMet = !missing && !duplicate && enqueued === offsets.length && durable.size === offsets.length &&
      !errors && peakConnections < limits.maxConnections && plannedToAcceptMs.p99 !== null &&
      plannedToAcceptMs.p99 <= limits.plannedToAcceptP99Ms;
    const intake = {
      passed: !smoke && intakeMet, metLimits: intakeMet,
      plannedPhases, enqueued, durable: durable.size, missing, duplicate, maxArrivalLagMs: Math.ceil(lateMs),
      plannedToAcceptMs, acceptCallMs: latency(callMs),
    };
    const drainMet = smoke ? drainMs !== null && drainMs <= observationMs :
      prodigi.requestsPerHour === ceiling && workerRequestsPerHour <= maxWorkerRequestsPerHour &&
      !result.breaches && samples > 0 && backlogSamples === samples && achieved >= minimumPerHour;
    const drain = {
      sustained_1500_per_hour: false, backlog: backlog.size, futurePolls, drainMs,
      windowMs: Math.round(stop - windowStart), samples, backlogSamples, ceiling, minimumPerHour,
      ordersPerHour: achieved, workerRequestsPerHour, maxWorkerRequestsPerHour, vendorRequestsPerHour,
      ordersPerHourCountingAllRequests, secondsFor1500CountingAllRequests,
      secondsFor1500IfConfirmationReadsAreFree: clearSeconds(achieved),
      secondsAfterPeakHour: secondsFor1500CountingAllRequests === null ? null :
        Math.max(0, secondsFor1500CountingAllRequests - 3600),
      passed: !smoke && drainMet, metLimits: drainMet,
    };
    const metLimits = Boolean(intakeMet && drainMet && !stats.dead && !stats.stuck && !unaccounted &&
      !result.errors && !result.syntheticEventsLost && !result.duplicateOrders &&
      (!smoke || (result.reversed && result.lostReplies && result.rateLimited && result.unavailable)));
    const observed = accepted.filter(a => a.at < stop).map(a => a.ms);
    const limitsFor = vendor => smoke ? { ...vendor, requestsPerHour: null } : vendor;
    return {
      simulated: true, smoke, harnessOnly: smoke, passed: !smoke && metLimits, metLimits, limits, postgresMajor: config.version,
      workers: { prodigi: limitsFor(prodigi), cardly: limitsFor(cardly), localConcurrency: prodigi.concurrency + cardly.concurrency },
      intake, drain, vendorAcceptanceMs: { ...latency(observed), rightCensored: true, observed: observed.length },
      sampleMs, peakDepth, peakPool, peakWaiting, peakConnections,
      dead: stats.dead, stuck: stats.stuck, unfinished: offsets.length - result.terminal,
      unaccounted, errors, vendor: result,
      limitations: { deployedWebhookIngressUntested: true, productionDatabasePoolUntested: true,
        vendorWindowMs, runShorterThanVendorWindow: stop - start < vendorWindowMs,
        breachesCoverObservedTimeOnly: true },
    };
  } finally {
    // Stopping the pool or dropping the schema can wait on the same blocked worker.
    if (!workerStopTimedOut) {
      try { await queue?.stop(); }
      finally {
        await service?.close();
        if (queue) await db.query(`DROP SCHEMA ${schema} CASCADE`);
        await db.end();
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const smoke = process.argv.includes("--smoke");
  const runTimeoutMs = smoke ? 45_000 : 28 * minute;
  const deadline = performance.now() + runTimeoutMs;
  const timeout = { ...failed(smoke), runTimedOut: true, runTimeoutMs };
  // Include setup, sampling, final accounting and cleanup, any of which can block on Postgres.
  let report = await Promise.race([
    orders(smoke).catch(() => failed(smoke)),
    sleep(runTimeoutMs, timeout),
  ]);
  // A delayed timer must not let a late completion win.
  if (performance.now() >= deadline) report = timeout;
  const save = () => writeFile(process.argv[2], JSON.stringify({ orders: report }) + "\n", { flush: true });
  await save();
  if (report.metLimits && performance.now() >= deadline) {
    report = timeout;
    await save();
  }
  if (report.runTimedOut || report.workerStopTimedOut) {
    const message = report.runTimedOut
      ? `Order run exceeded the overall deadline of ${runTimeoutMs} ms.\n`
      : `Print workers did not stop within ${report.workerStopTimeoutMs} ms. Final accounting failed.\n`;
    await new Promise(resolve => process.stderr.write(message, resolve));
  }
  process.exit(report.metLimits ? 0 : 1);
}
