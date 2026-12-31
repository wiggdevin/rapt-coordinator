import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { ProdigiFulfillmentAdapter } from "../../../dist/print/index.js";

// Independent of the queue configuration. Count all vendor calls, including confirmations.
export const vendorCeiling = 700;
export const vendorWindowMs = 3_600_000;
export function slidingHour(requests, now) {
  requests.push(now);
  if (!(requests.at(-vendorCeiling - 1) > now - vendorWindowMs)) return 0;
  // Refusals count too. Leave room for the next request.
  return Math.ceil((requests.at(-vendorCeiling) + vendorWindowMs - now) / 1000);
}

// No caller-controlled destination, provider settings, redirects or real artwork.
export async function vendor(queue, db, schema, saved, smoke) {
  const created = new Map(), attempted = new Set(), expected = new Set(), shipped = new Set();
  const pending = new Set(), terminalNotice = new Map(), requests = [], vendorRequests = [], fulfilled = [];
  const metrics = { posts: 0, duplicateOrders: 0, rateLimited: 0, breaches: 0, unavailable: 0,
    lostReplies: 0, callbacks: 0, reversed: 0, errors: 0 };
  const table = schema + ".inbox";
  await db.query(`CREATE TABLE ${table} (ref text, seq int, primary key(ref, seq))`);

  async function receive(payload) {
    const { data: { order }, seq, token } = payload;
    const ref = order.merchantReference;
    if (created.get(ref)?.token !== token) throw Error();
    await db.query(`INSERT INTO ${table} VALUES ($1,$2) ON CONFLICT DO NOTHING`, [ref, seq]);
    if (seq === 2) terminalNotice.set(ref, payload);
    metrics.callbacks++;
  }

  // The vendor owns the expected set, independent of the application's acceptance record.
  async function deliver(order, token, index) {
    const reversed = index % 5 === 0;
    if (reversed) metrics.reversed++;
    const ref = order.merchantReference;
    const sequence = reversed ? [2, 1, 2, 1] : [2];
    for (const seq of sequence) expected.add(ref + ":" + seq);
    await sleep(smoke ? 20 : 500);
    for (const seq of sequence) {
      const notice = seq === 2 ? { ...order, status: { stage: "Complete" } } : order;
      const res = await fetch(origin + "/callback", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ data: { order: notice }, seq, token }),
      });
      await res.arrayBuffer();
      if (!res.ok) metrics.errors++;
    }
    // Store first, then coalesce notifications by binding. The real verifier fetches the
    // current vendor state, including when an old event follows the terminal event.
    while (!saved.has(ref) && !stopping) await sleep(50);
    if (stopping) return;
    const payload = terminalNotice.get(ref);
    if (!payload) throw Error();
    const event = await adapter.verifyWebhook(JSON.stringify(payload), payload.token);
    if (event.status !== "shipped" || event.client_order_id !== ref) throw Error();
    shipped.add(ref);
    await queue.cancel({ orderId: ref, type: "print.reconcile", generation: 1, vendor: "prodigi" });
  }

  async function serve(req, res) {
    const { pathname, searchParams } = new URL(req.url, origin);
    const send = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let bytes = "";
    for await (const chunk of req) bytes += chunk;
    if (pathname === "/callback") {
      await receive(JSON.parse(bytes));
      return send({});
    }
    const input = bytes ? JSON.parse(bytes) : {};
    const ref = input.merchantReference ?? searchParams.get("merchantReferences") ?? pathname.split("/").at(-1);
    const index = Number(ref);
    const now = performance.now();
    if (pathname.endsWith("/orders")) requests.push(now);
    const retry = slidingHour(vendorRequests, now);
    if (!smoke && retry) {
      metrics.breaches++;
      res.setHeader("Retry-After", String(retry));
      return send({}, 429);
    }
    await sleep(smoke ? 15 : 120 + (index * 137) % 480);
    const existing = created.get(ref)?.order;
    if (req.method === "GET") {
      if (searchParams.has("merchantReferences")) return send({ outcome: "Ok", orders: existing ? [existing] : [] });
      if (!existing) return send({}, 404);
      return send({ outcome: "Ok", order: { ...existing, status: { stage: "Complete" },
        shipments: [{ status: "Shipped" }], lastUpdated: new Date().toISOString() } });
    }

    metrics.posts++;
    const first = !attempted.has(ref);
    attempted.add(ref);
    if (existing) {
      metrics.duplicateOrders++;
      return send({ outcome: "AlreadyExists", order: existing });
    }
    if (first && index % 100 === 0) {
      metrics.rateLimited++;
      res.setHeader("Retry-After", "1");
      return send({}, 429);
    }
    if (first && index % 100 === 1) {
      metrics.unavailable++;
      return send({}, 503);
    }
    const order = { id: ref, merchantReference: ref, status: { stage: "InProgress" } };
    const token = new URL(input.callbackUrl).searchParams.get("token");
    created.set(ref, { order, token });
    fulfilled.push(performance.now());
    const delivery = deliver(order, token, index).catch(() => metrics.errors++).finally(() => pending.delete(delivery));
    pending.add(delivery);
    if (first && index % 100 === 2) {
      metrics.lostReplies++;
      return res.destroy();
    }
    send({ outcome: "Created", order }, 201);
  }

  let stopping = false;
  const server = createServer((req, res) => serve(req, res).catch(() => { metrics.errors++; res.destroy(); }));
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const adapter = new ProdigiFulfillmentAdapter({
    baseUrl: "https://api.sandbox.prodigi.com/v4.0", apiKey: "loopback", timeoutMs: 5000,
    callbackBaseUrl: "https://example.invalid/callback", webhookSecret: randomBytes(32).toString("hex"),
    callbackBinding: async ref => ({ generation: 1, vendorOrderId: saved.get(ref)?.order.vendorOrderId ?? null }),
    claimCallback: id => queue.claimCallback(id),
    fetchImpl(url, init) {
      const { pathname, search } = new URL(url);
      return fetch(origin + pathname + search, { ...init, redirect: "error" });
    },
  });
  return {
    adapter, pending, requests, vendorRequests, fulfilled, shipped,
    async report() {
      const inbox = await db.query(`SELECT ref, seq FROM ${table}`);
      const received = new Set(inbox.rows.map(row => row.ref + ":" + row.seq));
      return { ...metrics, created: created.size, terminal: shipped.size, expectedEvents: expected.size,
        receivedEvents: received.size, syntheticEventsLost: [...expected].filter(id => !received.has(id)).length };
    },
    async close() {
      stopping = true;
      await Promise.allSettled(pending);
      await new Promise(resolve => server.close(resolve));
    },
  };
}
