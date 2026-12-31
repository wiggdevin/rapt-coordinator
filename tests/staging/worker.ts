import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import { z } from "zod";
import { toWitness } from "../../src/ledger/protocol.js";
import { printHandler, PrintRouter, ProdigiFulfillmentAdapter, type PrintStore, type StoredOrder } from "../../src/print/index.js";
import { PostgresPrintQueue } from "../../src/queue/index.js";
import { job } from "../print/fixtures.js";
import { FailedDelete } from "./private.js";
import { guardPostgres } from "./postgres.js";
import { guard, open, requests, started } from "./stores.js";

export const deletionName = "drill-08-deletion-active-worker";
const sandbox = "https://api.sandbox.prodigi.com";
const env = process.env;
type Restriction = { seq: number; headHash: string };
type ChildRequest = { orderId: string; generation: number } & (
  { op: "prepare" | "begin" | "cleanup" } | { op: "delete"; vendor: "prodigi"; vendorOrderId: string; ledger: Restriction }
);
type CallDeletion = (request: ChildRequest) => Promise<unknown>;
const count = z.number().int().safe().nonnegative();
const answer = z.object({ requests: z.object({ logA: count, postgres: count }).strict(), result: z.unknown() }).strict();
const artwork = z.object({
  artworkUrl: z.string().url(), artworkSha256: z.string().regex(/^[a-f0-9]{64}$/), artworkExpiresAt: z.string().datetime(),
}).strict();
const ticket = z.object({
  ticketId: z.string().trim().min(1), expectedCompletionDays: count.positive(),
  objects_and_versions_absent: z.literal(true), receipt_provisional_while_vendor_outstanding: z.literal(true),
}).strict();

const listing = z.object({ objects: count.positive(), uploads: count, objectPages: count.min(3), uploadPages: count.min(3) }).strict();
const deadline = started + 440_000;
export function fitsDelete(now: number, postgres: number, storage: number) {
  // A child gets 60s. Leave 5s for settlement, then 30s for queue stop and
  // 60s for media cleanup before the shared storage deadline at 570s.
  return now + 65_000 <= deadline && postgres < 1500 && storage < 1600;
}

// The provider runner executes serially. Observe statement boundaries on all
// its pg sessions, including multi-statement pg-boss migrations and refusals.
async function worker(callDeletion: CallDeletion) {
  guard();
  guardPostgres();
  assert(env.PRODIGI_API_KEY?.trim() && env.R2_BUCKET_MEDIA?.trim() && !env.PRINT_CALLBACK_BASE_URL);
  const scope = `${env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_MEDIA}/${env.RAPT_STORE_PREFIX}orders/`;
  assert(env.PRINT_ASSET_ALLOWED_HOSTS?.split(",").some(rule => rule.trim() === scope));
  assert(!env.PRODIGI_BASE_URL || env.PRODIGI_BASE_URL === sandbox + "/v4.0");
  const orderId = "drill8-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT;
  assert(orderId.length <= 64);
  const identity = { orderId, generation: 1 };
  const schema = "d8_" + randomUUID().replaceAll("-", "");
  const database = "postgres://postgres@127.0.0.1:" + env.PGPORT + "/drills";
  const previous = env.DATABASE_DIRECT_URL;
  const connect = Client.prototype.connect;
  const increment = () => { requests.postgres++; };
  Client.prototype.connect = new Proxy(connect, {
    apply(target, client: Client, args) {
      client.connection.on("commandComplete", increment).on("errorMessage", increment);
      return Reflect.apply(target, client, args);
    },
  });
  env.DATABASE_DIRECT_URL = database;
  const db = new Client({ connectionString: database });
  const writer = new Client({ connectionString: database });
  let disconnected = false;
  for (const client of [db, writer]) client.on("error", () => { disconnected = true; });
  let queue: PostgresPrintQueue | undefined;
  let restriction: Restriction | undefined;
  let privateChecks: Pick<z.infer<typeof ticket>, "objects_and_versions_absent" | "receipt_provisional_while_vendor_outstanding"> | undefined;
  let saved: StoredOrder | null = null;
  let childFailed = false, submitted = false, fenced = false;
  let cancelled = false, outstanding = false, cancelSent = false;
  const invoked = new Set<string>();
  async function attempt(input: ChildRequest) {
    // pg-boss can redeliver a task. Only this loop may repeat a private operation.
    assert(!invoked.has(input.op));
    invoked.add(input.op);
    for (let tries = 0; ; tries++) {
      if (input.op === "delete") assert(fitsDelete(Date.now(), requests.postgres, requests.logA));
      try { return await callDeletion(input); }
      catch (error) {
        if (input.op !== "delete" || !(error instanceof FailedDelete)) throw error;
        requests.logA += error.requests.logA;
        requests.postgres += error.requests.postgres;
        if (tries) throw error;
      }
    }
  }
  async function child<T>(input: ChildRequest, schema: z.ZodType<T>) {
    try {
      const { requests: delta, result } = answer.parse(await attempt(input));
      requests.logA += delta.logA;
      requests.postgres += delta.postgres;
      if (input.op === "begin") assert(delta.postgres > 0);
      if (input.op === "delete") assert(delta.logA > 0 && delta.postgres > 0);
      return schema.parse(result);
    } catch {
      // The queue can catch this error. Report only the fixed operation, never child output.
      console.error("Provider drill failed: " + deletionName + " private " + input.op);
      childFailed = true;
      throw new Error("Deletion bridge failed");
    }
  }
  try {
    await db.connect();
    await writer.connect();
    queue = await PostgresPrintQueue.open({ schema, retryLimit: 1,
      limits: { prodigi: { concurrency: 1, requestsPerHour: 3600 } } });
    const table = schema + ".orders";
    await db.query(`CREATE TABLE ${table} (id text PRIMARY KEY, generation int, state text)`);
    await db.query(`INSERT INTO ${table} VALUES ($1,1,'working')`, [orderId]);
    const complete = (state: string) => writer.query(
      `UPDATE ${table} SET state=$3 WHERE id=$1 AND generation=$2 AND state='working'`, [orderId, identity.generation, state]);
    const art = await child({ ...identity, op: "prepare" }, artwork);
    assert(new URL(art.artworkUrl).href.startsWith(`https://${scope}${orderId}/`));
    const vendor = new ProdigiFulfillmentAdapter({
      sandbox: true, timeoutMs: 15000,
      fetchImpl(input, init) {
        const url = new URL(input instanceof Request ? input.url : input);
        assert(url.origin === sandbox && init?.redirect === "manual" && requests.print < 12);
        if (init.method === "POST" && url.pathname === "/v4.0/orders") submitted = true;
        if (init.method === "POST" && url.pathname.endsWith("/actions/cancel")) cancelSent = true;
        requests.print++;
        return fetch(input, init);
      },
      deletionDispatcher: {
        async dispatchDeletionTicket(vendorOrderId) {
          assert(restriction);
          const { ticketId, expectedCompletionDays, ...checks } = await child(
            { ...identity, op: "delete", vendor: "prodigi", vendorOrderId, ledger: restriction }, ticket);
          privateChecks = checks;
          return { ticketId, expectedCompletionDays };
        },
      },
    });
    const store: PrintStore = {
      clientOrderId: async () => orderId, order: async () => saved,
      canSubmit: async () => (await complete("working")).rowCount === 1,
      loadForSubmission: async () => ({
        job: { ...job, client_order_id: orderId, artwork_url: art.artworkUrl, artwork_sha256: art.artworkSha256 },
        artworkExpiresAt: new Date(art.artworkExpiresAt),
      }),
      async recordOrder(_, order) {
        // Pause after acceptance. A failed witness check must still trigger cancellation.
        saved = { order, acceptedAt: new Date(), disposition: "cleanup" };
        try {
          assert.equal((await queue?.stats())?.active, 1);
          const { generation } = await child({ ...identity, op: "begin" },
            z.object({ generation: z.literal(identity.generation + 1) }).strict());
          assert.equal((await db.query(`UPDATE ${table} SET state='DELETING', generation=$2
            WHERE id=$1 AND state='working'`, [orderId, generation])).rowCount, 1);
          const { entry, witnessed } = await open(deletionName).ledger.recordRestriction({
            epoch: 1, op_id: "delete", op_type: "DELETE_ORDER", payload: { order_id: orderId, generation },
          });
          assert(witnessed);
          const cold = open(deletionName);
          assert.deepEqual(await cold.witnessB.getRecord(entry.seq), toWitness(entry));
          assert((await cold.ledger.audit()).deletedOrders.has(orderId));
          restriction = { seq: entry.seq, headHash: entry.entry_hash };
          assert.equal((await complete("completed")).rowCount, 0);
          assert.deepEqual((await writer.query(`SELECT generation,state FROM ${table} WHERE id=$1`, [orderId])).rows,
            [{ generation, state: "DELETING" }]);
          fenced = order.status === "accepted" || order.status === "in_production";
        } catch { fenced = false; }
        return saved;
      },
      async recordCancellation(_, result) { cancelled = result.cancelled; },
      async recordDeletion(_, record) { outstanding = record.status === "outstanding"; },
    };
    await queue.work(printHandler(new PrintRouter(vendor), store, queue));
    assert(await queue.enqueue({ ...identity, type: "print.submit", vendor: "prodigi" }));
    for (;;) {
      const stats = await queue.stats();
      if (!stats.active && !stats.pending && !stats.retrying) {
        assert(!disconnected && !stats.dead && !childFailed && submitted && fenced && cancelSent && cancelled && outstanding && privateChecks);
        if (env.GITHUB_STEP_SUMMARY) {
          const { rows } = await db.query("SELECT listing FROM drill_deletion_runs WHERE order_id=$1", [orderId]);
          const data = listing.parse(rows[0]?.listing);
          appendFileSync(env.GITHUB_STEP_SUMMARY, `Media listing counts, objects ${data.objects} on ${data.objectPages} pages, ` +
            `uploads ${data.uploads} on ${data.uploadPages} pages.\n\n`);
        }
        assert(Date.now() < deadline && requests.postgres < 1900);
        return { worker_fenced: true, delete_restriction_witnessed: true, ...privateChecks };
      }
      assert(Date.now() < deadline && requests.postgres < 1900);
      await sleep(500);
    }
  } finally {
    try {
      try { await queue?.stop(); }
      finally { await child({ ...identity, op: "cleanup" }, z.object({}).strict()); }
    } finally {
      try { if (queue) await db.query(`DROP SCHEMA ${schema} CASCADE`); }
      finally {
        Client.prototype.connect = connect;
        if (previous === undefined) delete env.DATABASE_DIRECT_URL;
        else env.DATABASE_DIRECT_URL = previous;
        await Promise.all([writer.end(), db.end()]);
        assert(!disconnected);
      }
    }
  }
}

export const workerDrills = (callDeletion: CallDeletion) => ({
  async [deletionName]() {
    const checks = await worker(callDeletion);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY,
      "### Drill 08 provider checks passed\n\nlimits shortened for the drill, no upload link was issued\n\n" +
      "The three-second window includes one second each for link lifetime, upload and transaction, with zero job time and clock difference.\n");
    return checks;
  },
});
