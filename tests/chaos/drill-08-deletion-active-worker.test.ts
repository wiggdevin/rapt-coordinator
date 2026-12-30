/**
 * Chaos Drill 8 (Target Architecture v2.7 §6):
 *   "Deletion during active Mode B worker + PROVISIONAL -> FINAL external digital copy
 *    receipt verification."
 *
 * What this file exercises, and what it does not:
 *
 * REAL code under test (this repository):
 *   - TwoPhaseLedger.recordRestriction(DELETE_ORDER): durable, wins over every grant for the
 *     order, restricts with Witness B down, survives loss of the primary DB and a checkpoint.
 *   - ProdigiFulfillmentAdapter: cancel, requestDeletion, submit, lookup, verifyWebhook.
 *   - DeletionReceiptSchema.
 *
 * REFERENCE MODEL (test-local, clearly not production code):
 *   - The DELETING fence, the Mode B worker and the deletion orchestration below are a small
 *     reference model of the contract in repository rule 5 ("single-key staging grants
 *     staging/<order>/<gen>/<attempt>, deleted via terminal DELETING fence"). The production
 *     worker and deletion worker live in rapt-private. Passing here proves the contract is
 *     implementable race-free on conditional-write object storage and that the pieces this
 *     repository owns behave correctly inside it. It does not prove rapt-private implements it.
 *
 * A precise statement of the race the model closes. A conditional write on the fence object
 * cannot be made atomic with a write to a different key, so one upload whose single-key grant
 * was issued just before the fence flipped can still land after DELETING. No ordering of
 * conditional writes removes that window; only bounding the grant does. The model therefore
 * asserts the strongest property that is actually achievable:
 *   1. After DELETING no fence re-check succeeds: no claim, no new grant, no publish.
 *   2. The only object that can appear under the order prefix after DELETING is a key whose
 *      grant was issued before DELETING, and only before that grant expires.
 *   3. The deletion worker does not verify the prefix empty (and so cannot issue any receipt)
 *      until every pre-fence grant has expired; after that point nothing is ever written and
 *      the prefix is empty.
 * A negative control shows that a deletion worker which skips step 3 leaves an orphan, so the
 * harness can detect the race.
 *
 * NOT covered here (needs staging evidence): the real R2/B2 buckets and presigned-grant expiry,
 * the real rapt-private workers, a real Prodigi deletion ticket being closed by the vendor,
 * and the AI vendor's deletion confirmation.
 */
import { createHmac, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DeletionReceipt,
  DeletionReceiptSchema,
  GrantingOpTypeSchema,
  PrintEventSchema,
} from "../../src/contract/jan-v1-contract.js";
import { PreconditionFailedError, RecoveryFailClosedError, TwoPhaseLedger, sha256Hex } from "../../src/ledger/wal.js";
import { ProdigiFulfillmentAdapter } from "../../src/print/prodigi.js";
import {
  ChaosObjectStore,
  ChaosWorld,
  auditLedger,
  auditViolations,
  grant,
  makePrintJob,
  makeWorld,
  pointerPayload,
  readLog,
  recordEvidence,
  resolvePlay,
  seededRandom,
  stateDigest,
} from "./support/index.js";

const DRILL = "drill-08-deletion-active-worker";
const ORDER = "order-fixture-8";
const EDITION = "edition-fixture-8";
const PRODIGI_BASE = "https://prodigi.example.test/v4.0";
const GRANT_TTL_MS = 60_000;
const ARTIFACTS_PER_JOB = 3;

let savedProdigiBaseUrl: string | undefined;
beforeEach(() => {
  savedProdigiBaseUrl = process.env.PRODIGI_BASE_URL;
  delete process.env.PRODIGI_BASE_URL;
});
afterEach(() => {
  if (savedProdigiBaseUrl === undefined) delete process.env.PRODIGI_BASE_URL;
  else process.env.PRODIGI_BASE_URL = savedProdigiBaseUrl;
  vi.useRealTimers();
});

const evidence: Record<string, unknown> = {};
afterAll(() => {
  recordEvidence(DRILL, {
    status: "automated_layer_passed_requires_staging_evidence",
    automated: evidence,
    requires_staging_evidence: [
      "rapt-private Mode B worker and deletion worker run this race against real R2/B2 buckets",
      "single-key staging grant expiry is enforced by the storage provider",
      "a real Prodigi deletion ticket is closed and the receipt moves PROVISIONAL -> FINAL",
      "AI vendor deletion confirmation for the same order",
    ],
  });
});

// ---------------------------------------------------------------------------------------------
// Synthetic Prodigi vendor (fetchImpl stub). Captures requests; never records the API key.
// ---------------------------------------------------------------------------------------------

interface CapturedRequest {
  method: string;
  path: string;
  query: string;
  idempotencyHeader: string | null;
  rawBody: string | null;
}

type VendorFault =
  | { kind: "timeout_before" }
  | { kind: "timeout_after" }
  | { kind: "status"; status: number }
  | { kind: "missing_order_id" };

interface VendorOrder {
  id: string;
  merchantReference: string;
  stage: string;
  idempotencyKey: string | null;
}

class FakeProdigiVendor {
  readonly requests: CapturedRequest[] = [];
  readonly orders = new Map<string, VendorOrder>();
  cancelOutcome = "Cancelled";
  private readonly faults: VendorFault[] = [];
  private counter = 0;

  constructor(private readonly expectedApiKey: string) {}

  failNext(...faults: VendorFault[]): void {
    for (const f of faults) this.faults.push(f);
  }

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  private route(method: string, url: URL, headers: Headers, rawBody: string | null): Response {
    const path = url.pathname.replace(/^\/v4\.0/, "");
    if (method === "POST" && path === "/quotes") {
      return this.json(200, {
        quotes: [{ costSummary: { items: { amount: "3.00" }, shipping: { amount: "4.00" } } }],
      });
    }
    if (method === "POST" && path === "/orders") {
      const body = JSON.parse(rawBody ?? "{}") as { merchantReference?: string };
      const idem = headers.get("idempotency-key");
      const existing = [...this.orders.values()].find((o) => idem !== null && o.idempotencyKey === idem);
      if (existing) return this.json(200, { outcome: "AlreadyExists", order: { id: existing.id } });
      this.counter += 1;
      const order: VendorOrder = {
        id: `vendor-order-fixture-${this.counter}`,
        merchantReference: body.merchantReference ?? "",
        stage: "InProgress",
        idempotencyKey: idem,
      };
      this.orders.set(order.id, order);
      return this.json(200, { outcome: "Created", order: { id: order.id } });
    }
    if (method === "GET" && path === "/orders") {
      const ref = url.searchParams.get("merchantReferences") ?? "";
      // Deliberately loose (prefix) matching, so the adapter's own exact match is exercised.
      const orders = [...this.orders.values()]
        .filter((o) => o.merchantReference.startsWith(ref))
        .map((o) => ({ id: o.id, merchantReference: o.merchantReference, status: { stage: o.stage } }));
      return this.json(200, { outcome: "Ok", orders });
    }
    const cancel = /^\/orders\/([^/]+)\/actions\/cancel$/.exec(path);
    if (method === "POST" && cancel) {
      const order = this.orders.get(decodeURIComponent(cancel[1] ?? ""));
      if (!order) return this.json(404, {});
      if (this.cancelOutcome === "Cancelled") order.stage = "Cancelled";
      return this.json(200, { outcome: this.cancelOutcome });
    }
    return this.json(404, {});
  }

  readonly fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers as Record<string, string> | undefined);
    const rawBody = typeof init?.body === "string" ? init.body : null;
    this.requests.push({
      method,
      path: url.pathname.replace(/^\/v4\.0/, ""),
      query: url.search,
      idempotencyHeader: headers.get("idempotency-key"),
      rawBody,
    });
    if (headers.get("x-api-key") !== this.expectedApiKey) return this.json(401, {});
    const fault = this.faults.shift();
    if (fault?.kind === "timeout_before") throw new Error("synthetic network timeout (request lost)");
    if (fault?.kind === "status") return this.json(fault.status, {});
    const response = this.route(method, url, headers, rawBody);
    if (fault?.kind === "timeout_after") throw new Error("synthetic network timeout (response lost)");
    if (fault?.kind === "missing_order_id") return this.json(200, { outcome: "Created", order: {} });
    return response;
  }) as typeof fetch;
}

function makeProdigi(options: { withDispatcher?: boolean; withWebhookSecret?: boolean } = {}) {
  const apiKey = randomBytes(24).toString("hex");
  const webhookSecret = randomBytes(32).toString("hex");
  const vendor = new FakeProdigiVendor(apiKey);
  const tickets: string[] = [];
  const adapter = new ProdigiFulfillmentAdapter({
    apiKey,
    baseUrl: PRODIGI_BASE,
    fetchImpl: vendor.fetchImpl,
    webhookSecret: options.withWebhookSecret === false ? undefined : webhookSecret,
    deletionDispatcher:
      options.withDispatcher === false
        ? undefined
        : {
            async dispatchDeletionTicket(vendorOrderId: string) {
              tickets.push(vendorOrderId);
              return { ticketId: `ticket-fixture-${tickets.length}`, expectedCompletionDays: 30 };
            },
          },
  });
  return { adapter, vendor, tickets, webhookSecret };
}

// ---------------------------------------------------------------------------------------------
// Receipt contract (test-local reference). DeletionReceiptSchema only checks structure.
// ---------------------------------------------------------------------------------------------

type ExternalCopies = DeletionReceipt["external_copies"];

function anyOutstanding(external: ExternalCopies): boolean {
  return Object.values(external).some((s) => s === "outstanding");
}

/** The receipt rules from the drill text, as an explicit check. Empty list means compliant. */
function receiptContractViolations(r: DeletionReceipt): string[] {
  const out: string[] = [];
  if (r.status === "FINAL" && anyOutstanding(r.external_copies)) out.push("FINAL while an external copy is outstanding");
  if (r.status === "FINAL" && !r.finalized_at) out.push("FINAL without finalized_at");
  if (r.status === "PROVISIONAL" && r.finalized_at) out.push("PROVISIONAL with finalized_at");
  if (r.finalized_at && Date.parse(r.finalized_at) < Date.parse(r.internal_prefix_empty_verified_at)) {
    out.push("finalized before the internal prefix was verified empty");
  }
  return out;
}

function buildProvisionalReceipt(params: {
  orderId: string;
  generation: number;
  verifiedEmptyAt: Date;
  issuedAt: Date;
  external: ExternalCopies;
}): DeletionReceipt {
  return DeletionReceiptSchema.parse({
    receipt_id: `receipt-${params.orderId}-g${params.generation}`,
    order_id: params.orderId,
    order_generation: params.generation,
    status: "PROVISIONAL",
    internal_prefix_empty_verified_at: params.verifiedEmptyAt.toISOString(),
    external_copies: params.external,
    issued_at: params.issuedAt.toISOString(),
  });
}

/** PROVISIONAL -> FINAL. Refuses while any external copy is still outstanding. */
function finalizeReceipt(receipt: DeletionReceipt, external: ExternalCopies, now: Date): DeletionReceipt {
  if (anyOutstanding(external)) {
    throw new Error("cannot finalize: an external copy is still outstanding");
  }
  return DeletionReceiptSchema.parse({
    ...receipt,
    status: "FINAL",
    external_copies: external,
    finalized_at: now.toISOString(),
  });
}

// ---------------------------------------------------------------------------------------------
// REFERENCE MODEL of the DELETING fence (not the production worker; see header).
// One fence object per order, advanced only with conditional writes. Every generator yields
// after each storage or provider operation, so the scheduler can interleave actors between
// any two operations, which is exactly where real races live.
// ---------------------------------------------------------------------------------------------

interface StagingGrant {
  key: string;
  attempt: number;
  expires_at_ms: number;
}

interface OrderFence {
  order_id: string;
  state: "ACTIVE" | "DELETING";
  generation: number;
  claim: { worker_id: string } | null;
  next_attempt: number;
  grants: StagingGrant[];
  published: string[];
  deletion_id?: string;
  grant_horizon_ms?: number;
}

interface Trace {
  seq: number;
  writes: Array<{ key: string; seq: number; clockMs: number }>;
  fence: null | { seq: number; grants: StagingGrant[]; horizonMs: number };
  verified: null | { seq: number; clockMs: number };
}

interface Env {
  world: ChaosWorld;
  media: ChaosObjectStore;
  prodigi: ReturnType<typeof makeProdigi>;
  vendorOrderId: string;
  trace: Trace;
}

class GrantExpiredError extends Error {
  constructor(key: string) {
    super(`staging grant expired for ${key}`);
    this.name = "GrantExpiredError";
  }
}

const fenceKey = (orderId: string) => `orders/${orderId}/fence.json`;
const receiptKey = (orderId: string) => `receipts/${orderId}.json`;
const mediaPrefix = (orderId: string) => `staging/${orderId}/`;
const nowMs = (env: Env) => env.world.clock.now().getTime();

async function readFence(env: Env): Promise<{ fence: OrderFence; etag: string }> {
  const obj = await env.media.get(fenceKey(ORDER));
  if (!obj) throw new Error("fence object missing");
  return { fence: JSON.parse(obj.body) as OrderFence, etag: obj.etag };
}

/** If-Match write of the fence. Returns false on 412 (someone else advanced it). */
async function casFence(env: Env, next: OrderFence, etag: string): Promise<boolean> {
  try {
    await env.media.putIfMatch(fenceKey(ORDER), JSON.stringify(next), etag);
    return true;
  } catch (err) {
    if (err instanceof PreconditionFailedError) return false;
    throw err;
  }
}

/**
 * Models the storage provider accepting an upload made with a single-key staging grant: the
 * provider rejects an expired grant, and the grant names exactly one key (If-None-Match: *).
 */
async function uploadWithGrant(env: Env, g: StagingGrant, body: string): Promise<void> {
  if (nowMs(env) >= g.expires_at_ms) throw new GrantExpiredError(g.key);
  await env.media.putIfAbsent(g.key, body);
  env.trace.writes.push({ key: g.key, seq: ++env.trace.seq, clockMs: nowMs(env) });
}

type Step = "ran" | "blocked";

interface WorkerOutcome {
  status: "completed" | "lost_fence" | "grant_expired";
  published: number;
}

function holdsFence(f: OrderFence, workerId: string, generation: number): boolean {
  return f.state === "ACTIVE" && f.generation === generation && f.claim?.worker_id === workerId;
}

/** Reference Mode B worker: claim the generation, then per artifact: fence re-check -> upload -> publish. */
async function* modeBWorker(
  env: Env,
  workerId: string,
  artifacts = ARTIFACTS_PER_JOB,
): AsyncGenerator<Step, WorkerOutcome> {
  let published = 0;
  let generation = 0;
  for (;;) {
    const cur = await readFence(env);
    yield "ran";
    if (cur.fence.state !== "ACTIVE") return { status: "lost_fence", published };
    generation = cur.fence.generation;
    const ok = await casFence(env, { ...cur.fence, claim: { worker_id: workerId } }, cur.etag);
    yield "ran";
    if (ok) break;
  }
  for (let i = 0; i < artifacts; i++) {
    // Fence re-check with If-Match. Success issues the single-key grant for this attempt.
    let issued: StagingGrant | null = null;
    while (!issued) {
      const cur = await readFence(env);
      yield "ran";
      if (!holdsFence(cur.fence, workerId, generation)) return { status: "lost_fence", published };
      const attempt = cur.fence.next_attempt;
      const g: StagingGrant = {
        key: `${mediaPrefix(ORDER)}${generation}/${attempt}`,
        attempt,
        expires_at_ms: nowMs(env) + GRANT_TTL_MS,
      };
      const ok = await casFence(
        env,
        { ...cur.fence, next_attempt: attempt + 1, grants: [...cur.fence.grants, g] },
        cur.etag,
      );
      yield "ran";
      if (ok) issued = g;
    }
    try {
      await uploadWithGrant(env, issued, `synthetic-media-bytes:${issued.key}`);
    } catch (err) {
      if (err instanceof GrantExpiredError) return { status: "grant_expired", published };
      throw err;
    }
    yield "ran";
    // Publish is itself a conditional write on the fence, so a worker that lost it cannot publish.
    for (;;) {
      const cur = await readFence(env);
      yield "ran";
      if (!holdsFence(cur.fence, workerId, generation)) return { status: "lost_fence", published };
      const ok = await casFence(env, { ...cur.fence, published: [...cur.fence.published, issued.key] }, cur.etag);
      yield "ran";
      if (ok) break;
    }
    published += 1;
  }
  return { status: "completed", published };
}

async function* sweepPrefix(env: Env): AsyncGenerator<Step, number> {
  const keys = await env.media.list(mediaPrefix(ORDER));
  yield "ran";
  let deleted = 0;
  for (const key of keys) {
    const obj = await env.media.get(key);
    yield "ran";
    if (!obj) continue;
    try {
      await env.media.deleteIfMatch(key, obj.etag);
      deleted += 1;
    } catch (err) {
      if (!(err instanceof PreconditionFailedError)) throw err;
    }
    yield "ran";
  }
  return deleted;
}

type DeletionOutcome =
  | { duplicate: true; deletion_id: string }
  | { duplicate: false; deletion_id: string; receipt: DeletionReceipt; witnessed: boolean; cancelled: boolean };

/**
 * Reference deletion orchestration. Steps 2 and 4 call the REAL ledger and the REAL Prodigi
 * adapter. `waitForGrantHorizon: false` is the deliberately broken variant used as the
 * negative control.
 */
async function* deletionWorker(
  env: Env,
  options: { waitForGrantHorizon: boolean },
): AsyncGenerator<Step, DeletionOutcome> {
  // 1. Terminal fence. The If-Match winner owns the deletion; everyone else is a duplicate.
  let fence: OrderFence | null = null;
  while (!fence) {
    const cur = await readFence(env);
    yield "ran";
    if (cur.fence.state === "DELETING") {
      return { duplicate: true, deletion_id: cur.fence.deletion_id ?? "" };
    }
    const horizon = Math.max(nowMs(env), ...cur.fence.grants.map((g) => g.expires_at_ms));
    const next: OrderFence = {
      ...cur.fence,
      state: "DELETING",
      claim: null,
      published: [],
      deletion_id: `delete-${ORDER}-g${cur.fence.generation}`,
      grant_horizon_ms: horizon,
    };
    const ok = await casFence(env, next, cur.etag);
    if (ok) {
      fence = next;
      env.trace.fence = { seq: ++env.trace.seq, grants: next.grants, horizonMs: horizon };
    }
    yield "ran";
  }
  const deletionId = fence.deletion_id ?? "";
  const horizonMs = fence.grant_horizon_ms ?? 0;

  // 2. REAL: durable playback restriction in the two-phase ledger.
  const restriction = await env.world.ledger.recordRestriction({
    epoch: 1,
    op_id: deletionId,
    op_type: "DELETE_ORDER",
    payload: { order_id: ORDER, order_generation: fence.generation },
  });
  yield "ran";

  // 3. First sweep (best effort; an in-flight granted upload may still land after it).
  yield* sweepPrefix(env);

  // 4. REAL: stop the print and open the vendor's deletion ticket.
  const cancel = await env.prodigi.adapter.cancel(env.vendorOrderId);
  yield "ran";
  const vendorDeletion = await env.prodigi.adapter.requestDeletion(env.vendorOrderId);
  yield "ran";

  // 5. Wait until every grant issued before the fence has expired.
  if (options.waitForGrantHorizon) {
    while (nowMs(env) < horizonMs) yield "blocked";
  }

  // 6. Final sweep, then verify the prefix is empty with a fresh listing.
  for (;;) {
    yield* sweepPrefix(env);
    const left = await env.media.list(mediaPrefix(ORDER));
    yield "ran";
    if (left.length === 0) break;
  }
  env.trace.verified = { seq: ++env.trace.seq, clockMs: nowMs(env) };

  // 7. Receipt. PROVISIONAL because the print vendor's copy is still outstanding.
  const receipt = buildProvisionalReceipt({
    orderId: ORDER,
    generation: fence.generation,
    verifiedEmptyAt: env.world.clock.now(),
    issuedAt: env.world.clock.now(),
    external: {
      ai_vendor: "not_applicable",
      downloaded_print_composite: "confirmed",
      print_vendor: vendorDeletion.status,
    },
  });
  await env.media.putIfAbsent(receiptKey(ORDER), JSON.stringify(receipt));
  yield "ran";
  return {
    duplicate: false,
    deletion_id: deletionId,
    receipt,
    witnessed: restriction.witnessed,
    cancelled: cancel.cancelled,
  };
}

async function* clockTicker(env: Env, ticks: number, stepMs: number): AsyncGenerator<Step, null> {
  for (let i = 0; i < ticks; i++) {
    env.world.clock.advance(stepMs);
    yield "ran";
  }
  return null;
}

interface Actor {
  name: string;
  gen: AsyncGenerator<Step, unknown>;
  done: boolean;
  blockedAtMs: number | null;
  steps: number;
  result: unknown;
}

function actor(name: string, gen: AsyncGenerator<Step, unknown>): Actor {
  return { name, gen, done: false, blockedAtMs: null, steps: 0, result: undefined };
}

type Picker = (runnable: Actor[], all: Actor[], tick: number) => Actor;

/** Deterministic cooperative scheduler: one actor advances one operation per tick. */
async function runSchedule(env: Env, actors: Actor[], pick: Picker): Promise<void> {
  for (let tick = 0; ; tick++) {
    if (tick > 5000) throw new Error("schedule did not terminate");
    const live = actors.filter((a) => !a.done);
    if (live.length === 0) return;
    const runnable = live.filter((a) => a.blockedAtMs === null || nowMs(env) > a.blockedAtMs);
    if (runnable.length === 0) {
      // Everyone left is waiting for time to pass.
      env.world.clock.advance(GRANT_TTL_MS);
      continue;
    }
    const chosen = pick(runnable, actors, tick);
    const r = await chosen.gen.next();
    if (r.done) {
      chosen.done = true;
      chosen.result = r.value;
    } else {
      chosen.steps += 1;
      chosen.blockedAtMs = r.value === "blocked" ? nowMs(env) : null;
    }
  }
}

const first = (list: Actor[]): Actor => {
  const a = list[0];
  if (!a) throw new Error("no runnable actor");
  return a;
};

const randomPicker = (random: () => number): Picker => (runnable) =>
  runnable[Math.floor(random() * runnable.length)] ?? first(runnable);

/** Hold the deletion back until the worker has done exactly `k` operations, then apply a priority. */
function injectAtPicker(k: number, priority: "deleter" | "worker" | "alternate"): Picker {
  return (runnable, all, tick) => {
    const worker = all.find((a) => a.name === "worker");
    const released = !worker || worker.done || worker.steps >= k;
    const eligible = released ? runnable : runnable.filter((a) => a.name === "worker");
    const pool = eligible.length > 0 ? eligible : runnable;
    const want = priority === "alternate" ? (tick % 2 === 0 ? "deleter" : "worker") : priority;
    return pool.find((a) => a.name === want) ?? first(pool);
  };
}

async function makeEnv(): Promise<Env> {
  const world = makeWorld();
  const media = new ChaosObjectStore();
  const prodigi = makeProdigi();
  // A live edition and a personalised copy mapped to the order, so the order starts playable.
  await grant(world.ledger, `publish-${EDITION}`, "EDITION_POINTER_SET", pointerPayload(EDITION));
  await grant(world.ledger, `map-${ORDER}`, "CREDENTIAL_MAPPED", {
    credential_hash: sha256Hex(`credential-${ORDER}`),
    order_id: ORDER,
    edition_id: EDITION,
    copy_id: `copy-${ORDER}`,
  });
  const submitted = await prodigi.adapter.submit(makePrintJob({ client_order_id: ORDER }), `print-${ORDER}`);
  const fence: OrderFence = {
    order_id: ORDER,
    state: "ACTIVE",
    generation: 1,
    claim: null,
    next_attempt: 1,
    grants: [],
    published: [],
  };
  await media.putIfAbsent(fenceKey(ORDER), JSON.stringify(fence));
  return {
    world,
    media,
    prodigi,
    vendorOrderId: submitted.vendorOrderId,
    trace: { seq: 0, writes: [], fence: null, verified: null },
  };
}

function peekFence(env: Env): OrderFence {
  const obj = env.media.peek(fenceKey(ORDER));
  if (!obj) throw new Error("fence object missing");
  return JSON.parse(obj.body) as OrderFence;
}

async function drain<T>(gen: AsyncGenerator<Step, T>, env: Env): Promise<T> {
  for (let i = 0; i < 5000; i++) {
    const r = await gen.next();
    if (r.done) return r.value;
    if (r.value === "blocked") env.world.clock.advance(GRANT_TTL_MS);
  }
  throw new Error("generator did not terminate");
}

interface RunSummary {
  workerStatus: WorkerOutcome["status"];
  writesAfterFence: number;
  duplicates: number;
}

/** Every invariant of the drill, checked after one complete schedule. */
async function assertDeletionInvariants(env: Env, actors: Actor[], label: string): Promise<RunSummary> {
  const trace = env.trace;
  const fenceAt = trace.fence;
  const verified = trace.verified;
  expect(fenceAt, `${label}: fence was set`).not.toBeNull();
  expect(verified, `${label}: prefix was verified`).not.toBeNull();
  if (!fenceAt || !verified) throw new Error("unreachable");

  // Terminal fence: nothing re-checked the fence successfully after DELETING.
  const finalFence = peekFence(env);
  expect(finalFence.state, label).toBe("DELETING");
  expect(finalFence.claim, `${label}: no claim after DELETING`).toBeNull();
  expect(finalFence.published, `${label}: nothing published after DELETING`).toEqual([]);
  expect(finalFence.grants, `${label}: no grant issued after DELETING`).toEqual(fenceAt.grants);

  // The only writes after DELETING are pre-fence grants, inside their expiry, before verification.
  const late = trace.writes.filter((w) => w.seq > fenceAt.seq);
  for (const w of late) {
    const g = fenceAt.grants.find((x) => x.key === w.key);
    expect(g, `${label}: late write ${w.key} had a pre-fence grant`).toBeDefined();
    expect(w.clockMs, `${label}: late write inside grant expiry`).toBeLessThan(g?.expires_at_ms ?? 0);
    expect(w.seq, `${label}: late write precedes verification`).toBeLessThan(verified.seq);
  }
  expect(verified.clockMs, `${label}: verified only after the grant horizon`).toBeGreaterThanOrEqual(fenceAt.horizonMs);
  for (const g of fenceAt.grants) expect(g.expires_at_ms, label).toBeLessThanOrEqual(fenceAt.horizonMs);

  // The prefix ends empty.
  expect(env.media.keys(mediaPrefix(ORDER)), `${label}: order prefix is empty`).toEqual([]);

  // Exactly one deletion ran; every other request was a duplicate with the same id.
  const outcomes = actors
    .filter((a) => a.name.startsWith("deleter"))
    .map((a) => a.result as DeletionOutcome);
  const owners = outcomes.filter((o) => !o.duplicate);
  expect(owners.length, `${label}: exactly one deletion owner`).toBe(1);
  const owner = owners[0];
  if (!owner || owner.duplicate) throw new Error("unreachable");
  for (const o of outcomes) expect(o.deletion_id, label).toBe(owner.deletion_id);
  expect(env.prodigi.tickets, `${label}: one vendor deletion ticket`).toEqual([env.vendorOrderId]);
  expect(owner.cancelled, label).toBe(true);

  // Receipt: stored once, PROVISIONAL while the print vendor is outstanding.
  const stored = DeletionReceiptSchema.parse(JSON.parse(env.media.peek(receiptKey(ORDER))?.body ?? "null"));
  expect(stored, label).toEqual(owner.receipt);
  expect(stored.status, label).toBe("PROVISIONAL");
  expect(stored.external_copies.print_vendor, label).toBe("outstanding");
  expect(stored.finalized_at, label).toBeUndefined();
  expect(receiptContractViolations(stored), label).toEqual([]);

  // REAL ledger: one DELETE_ORDER restriction, clean audit, order not playable.
  const restricts = readLog(env.world.logA).filter(
    (e) => e.kind === "RESTRICT" && e.op_type === "DELETE_ORDER" && e.payload?.order_id === ORDER,
  );
  expect(restricts.length, `${label}: exactly one DELETE_ORDER entry`).toBe(1);
  expect(auditViolations(auditLedger(env.world.logA, env.world.witness.peekHead())), label).toEqual([]);
  const scan = { editionId: EDITION, copyId: `copy-${ORDER}`, orderId: ORDER };
  const state = await env.world.newLedger().reconstruct();
  expect(resolvePlay(state, scan), label).toEqual({ allowed: false, reason: "deleted_order" });
  expect(env.world.primary.deletedOrders.has(ORDER), label).toBe(true);

  // A late CREDENTIAL_MAPPED and a pointer re-publish for the deleted order change nothing.
  await grant(env.world.ledger, `late-map-${ORDER}`, "CREDENTIAL_MAPPED", {
    credential_hash: sha256Hex(`late-credential-${ORDER}`),
    order_id: ORDER,
    edition_id: EDITION,
    copy_id: `copy-${ORDER}`,
  });
  await grant(
    env.world.ledger,
    `late-publish-${EDITION}`,
    "EDITION_POINTER_SET",
    pointerPayload(EDITION, { publication_rev: 2 }),
  );
  const after = await env.world.newLedger().reconstruct();
  expect(after.deletedOrders.has(ORDER), label).toBe(true);
  expect(resolvePlay(after, scan), `${label}: late grant cannot revive`).toEqual({
    allowed: false,
    reason: "deleted_order",
  });

  // A duplicate deletion request after the fact is a no-op.
  const logBefore = env.world.logA.keys().length;
  const mediaBefore = [...env.media.snapshot()];
  const requestsBefore = env.prodigi.vendor.requests.length;
  const dup = await drain(deletionWorker(env, { waitForGrantHorizon: true }), env);
  expect(dup, `${label}: sequential duplicate`).toEqual({ duplicate: true, deletion_id: owner.deletion_id });
  expect(env.world.logA.keys().length, label).toBe(logBefore);
  expect([...env.media.snapshot()], label).toEqual(mediaBefore);
  expect(env.prodigi.vendor.requests.length, label).toBe(requestsBefore);
  expect(env.prodigi.tickets.length, label).toBe(1);

  const worker = actors.find((a) => a.name === "worker");
  const workerOutcome = worker?.result as WorkerOutcome | undefined;
  return {
    workerStatus: workerOutcome?.status ?? "lost_fence",
    writesAfterFence: late.length,
    duplicates: outcomes.length - 1,
  };
}

async function workerStepCount(): Promise<number> {
  const env = await makeEnv();
  const w = actor("worker", modeBWorker(env, "worker-fixture-1"));
  await runSchedule(env, [w], (runnable) => first(runnable));
  expect((w.result as WorkerOutcome).status).toBe("completed");
  expect(env.media.keys(mediaPrefix(ORDER)).length).toBe(ARTIFACTS_PER_JOB);
  return w.steps;
}

describe("Drill 8: DELETING fence reference model raced against an active Mode B worker", () => {
  it("DELETING is terminal: no claim, grant, publish or regeneration succeeds afterwards", async () => {
    const env = await makeEnv();
    // A worker claims and stages one artifact, then is superseded by a newer generation.
    const zombie = modeBWorker(env, "worker-fixture-old", 2);
    for (let i = 0; i < 4; i++) await zombie.next(); // claim (2 ops) + first fence re-check (2 ops)
    const before = await readFence(env);
    expect(before.fence.grants.length).toBe(1);
    expect(
      await casFence(env, { ...before.fence, generation: before.fence.generation + 1, claim: null }, before.etag),
    ).toBe(true);
    // The superseded worker still holds an unexpired single-key grant, so its one upload lands...
    await zombie.next();
    expect(env.media.keys(mediaPrefix(ORDER))).toEqual([`${mediaPrefix(ORDER)}1/1`]);
    // ...but it lost the fence, so it can never publish it or get another grant.
    const zombieOutcome = await drain(zombie, env);
    expect(zombieOutcome).toEqual({ status: "lost_fence", published: 0 });
    expect(peekFence(env).published).toEqual([]);

    const outcome = await drain(deletionWorker(env, { waitForGrantHorizon: true }), env);
    expect(outcome.duplicate).toBe(false);
    expect(env.media.keys(mediaPrefix(ORDER))).toEqual([]);

    // After DELETING a fresh worker cannot even claim.
    const lateWorker = await drain(modeBWorker(env, "worker-fixture-late"), env);
    expect(lateWorker).toEqual({ status: "lost_fence", published: 0 });
    // A stale If-Match (the etag from before the fence) cannot flip the order back to ACTIVE.
    expect(await casFence(env, { ...before.fence, state: "ACTIVE" }, before.etag)).toBe(false);
    expect(peekFence(env).state).toBe("DELETING");
    expect(env.media.keys(mediaPrefix(ORDER))).toEqual([]);
    // An expired grant is refused by the storage layer.
    const expired = peekFence(env).grants[0];
    if (!expired) throw new Error("expected the pre-fence grant to be recorded");
    env.world.clock.advance(GRANT_TTL_MS);
    await expect(uploadWithGrant(env, expired, "synthetic")).rejects.toBeInstanceOf(GrantExpiredError);
    expect(env.media.keys(mediaPrefix(ORDER))).toEqual([]);
  });

  it("holds every invariant when deletion lands at every worker step, under three priorities", async () => {
    const steps = await workerStepCount();
    expect(steps).toBeGreaterThan(ARTIFACTS_PER_JOB * 3);
    const statuses = new Map<string, number>();
    let schedules = 0;
    let schedulesWithLateWrite = 0;
    for (const priority of ["deleter", "worker", "alternate"] as const) {
      for (let k = 0; k <= steps; k++) {
        const env = await makeEnv();
        const actors = [
          actor("worker", modeBWorker(env, "worker-fixture-1")),
          actor("deleter", deletionWorker(env, { waitForGrantHorizon: true })),
        ];
        await runSchedule(env, actors, injectAtPicker(k, priority));
        const summary = await assertDeletionInvariants(env, actors, `inject@${k}/${priority}`);
        statuses.set(summary.workerStatus, (statuses.get(summary.workerStatus) ?? 0) + 1);
        schedules += 1;
        if (summary.writesAfterFence > 0) schedulesWithLateWrite += 1;
      }
    }
    // The sweep really covered both ends: a worker that finished first and one that was cut off,
    // and it really hit the in-flight upload window the grant horizon exists for.
    expect(statuses.get("completed") ?? 0).toBeGreaterThan(0);
    expect(statuses.get("lost_fence") ?? 0).toBeGreaterThan(0);
    expect(schedulesWithLateWrite).toBeGreaterThan(0);
    evidence.exhaustive = {
      worker_steps: steps,
      schedules,
      worker_outcomes: Object.fromEntries(statuses),
      schedules_with_in_flight_upload_after_fence: schedulesWithLateWrite,
    };
  });

  it("holds every invariant under seeded random interleaving with duplicate requests and clock skew", async () => {
    const seeds = Array.from({ length: 40 }, (_, i) => 8000 + i);
    let duplicates = 0;
    let expiredGrants = 0;
    let lateWrites = 0;
    for (const seed of seeds) {
      const random = seededRandom(seed);
      const env = await makeEnv();
      const actors = [
        actor("worker", modeBWorker(env, "worker-fixture-1")),
        actor("deleter-1", deletionWorker(env, { waitForGrantHorizon: true })),
      ];
      if (seed % 2 === 0) actors.push(actor("deleter-2", deletionWorker(env, { waitForGrantHorizon: true })));
      if (seed % 3 === 0) actors.push(actor("deleter-3", deletionWorker(env, { waitForGrantHorizon: true })));
      if (seed % 4 === 0) actors.push(actor("clock", clockTicker(env, 3, GRANT_TTL_MS / 2)));
      await runSchedule(env, actors, randomPicker(random));
      const summary = await assertDeletionInvariants(env, actors, `seed ${seed}`);
      duplicates += summary.duplicates;
      if (summary.workerStatus === "grant_expired") expiredGrants += 1;
      lateWrites += summary.writesAfterFence;
    }
    expect(duplicates).toBeGreaterThan(0);
    evidence.seeded = {
      seeds: seeds.length,
      first_seed: seeds[0],
      concurrent_duplicate_requests: duplicates,
      workers_stopped_by_grant_expiry: expiredGrants,
      in_flight_uploads_after_fence: lateWrites,
    };
  });

  it("negative control: a deletion worker that skips the grant horizon leaves an orphan", async () => {
    const steps = await workerStepCount();
    const orphanSchedules: number[] = [];
    for (let k = 0; k <= steps; k++) {
      const env = await makeEnv();
      const actors = [
        actor("worker", modeBWorker(env, "worker-fixture-1")),
        actor("deleter", deletionWorker(env, { waitForGrantHorizon: false })),
      ];
      await runSchedule(env, actors, injectAtPicker(k, "deleter"));
      if (env.media.keys(mediaPrefix(ORDER)).length > 0) orphanSchedules.push(k);
    }
    // The broken variant issued a "verified empty" receipt and customer media still appeared.
    // This is what the invariants above would catch in a real implementation.
    expect(orphanSchedules.length).toBeGreaterThan(0);
    evidence.negative_control = { orphan_schedules: orphanSchedules.length, of: steps + 1 };
  });
});

describe("Drill 8: TwoPhaseLedger DELETE_ORDER is durable and wins over every grant", () => {
  const scan = { editionId: EDITION, copyId: `copy-${ORDER}`, orderId: ORDER };

  async function publishedWorld(): Promise<ChaosWorld> {
    const w = makeWorld();
    await grant(w.ledger, `publish-${EDITION}`, "EDITION_POINTER_SET", pointerPayload(EDITION));
    await grant(w.ledger, `map-${ORDER}`, "CREDENTIAL_MAPPED", {
      credential_hash: sha256Hex(`credential-${ORDER}`),
      order_id: ORDER,
      edition_id: EDITION,
      copy_id: `copy-${ORDER}`,
    });
    return w;
  }

  const deleteOrder = (w: ChaosWorld, opId = `delete-${ORDER}`) =>
    w.ledger.recordRestriction({ epoch: 1, op_id: opId, op_type: "DELETE_ORDER", payload: { order_id: ORDER } });

  it("blocks play for the order and no later grant can revive it", async () => {
    const w = await publishedWorld();
    expect(resolvePlay(await w.ledger.reconstruct(), scan)).toEqual({ allowed: true, reason: "active" });

    const res = await deleteOrder(w);
    expect(res.witnessed).toBe(true);
    expect(resolvePlay(await w.ledger.reconstruct(), scan)).toEqual({ allowed: false, reason: "deleted_order" });

    await grant(w.ledger, "late-map", "CREDENTIAL_MAPPED", {
      credential_hash: sha256Hex("late-credential"),
      order_id: ORDER,
      edition_id: EDITION,
      copy_id: `copy-${ORDER}`,
    });
    await grant(w.ledger, "late-publish", "EDITION_POINTER_SET", pointerPayload(EDITION, { publication_rev: 2 }));
    await grant(w.ledger, "late-reinstate-edition", "REINSTATE_EDITION", { edition_id: EDITION });
    await grant(w.ledger, "late-reinstate-copy", "REINSTATE_COPY", { copy_id: `copy-${ORDER}` });
    const state = await w.newLedger().reconstruct();
    expect(state.deletedOrders.has(ORDER)).toBe(true);
    expect(resolvePlay(state, scan)).toEqual({ allowed: false, reason: "deleted_order" });
    // Another order on the same edition is unaffected.
    expect(resolvePlay(state, { editionId: EDITION, orderId: "order-fixture-other" }).allowed).toBe(true);
    // The contract has no granting operation that names an order: deletion cannot be undone.
    expect(GrantingOpTypeSchema.options.filter((op) => op.includes("ORDER"))).toEqual([]);
    expect(auditViolations(auditLedger(w.logA, w.witness.peekHead()))).toEqual([]);
  });

  it("still restricts with Witness B down, and recovery fails closed until the witness returns", async () => {
    const w = await publishedWorld();
    w.witness.unavailable = true;
    const res = await deleteOrder(w);
    expect(res.witnessed).toBe(false);
    expect(res.entry.kind).toBe("RESTRICT");
    // The primary blocked playback before Log A was written and is still PENDING_DURABLE.
    expect(w.primary.deletedOrders.has(ORDER)).toBe(true);
    expect(w.primary.pendingDurable.has(`DELETE_ORDER:${ORDER}`)).toBe(true);
    // With the witness unreachable nothing can be reconstructed, so nothing is served.
    await expect(w.newLedger().reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);

    w.witness.unavailable = false;
    const state = await w.newLedger().reconstruct();
    expect(state.logASeq).toBeGreaterThan(state.witnessedSeq); // the restriction is unwitnessed...
    expect(state.deletedOrders.has(ORDER)).toBe(true); // ...and restricts anyway.
    expect(resolvePlay(state, scan)).toEqual({ allowed: false, reason: "deleted_order" });
  });

  it("survives total loss of the primary DB, a replica restore and a baseline checkpoint", async () => {
    const w = await publishedWorld();
    await deleteOrder(w);
    const truth = stateDigest(await w.ledger.reconstruct());
    w.primary.destroy();

    const recovered = new TwoPhaseLedger(w.logA, w.witness, { now: w.clock.now });
    const state = await recovered.reconstruct();
    expect(stateDigest(state)).toBe(truth);
    expect(state.deletedOrders.has(ORDER)).toBe(true);
    w.primary.restoreFrom(state);
    expect(w.primary.deletedOrders.has(ORDER)).toBe(true);

    const checkpoint = await recovered.writeBaselineCheckpoint(1, "checkpoint-after-delete");
    expect(checkpoint.snapshot.deletedOrders).toContain(ORDER);
    const replica = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(w.logA.snapshot()), w.witness.clone());
    const restored = await replica.reconstruct();
    expect(restored.deletedOrders.has(ORDER)).toBe(true);
    expect(resolvePlay(restored, scan)).toEqual({ allowed: false, reason: "deleted_order" });
  });

  it("rejects a malformed DELETE_ORDER before writing, and a repeated one is idempotent in effect", async () => {
    const w = await publishedWorld();
    const keysBefore = w.logA.keys();
    await expect(
      w.ledger.recordRestriction({ epoch: 1, op_id: "delete-bad", op_type: "DELETE_ORDER", payload: {} }),
    ).rejects.toThrow();
    await expect(
      w.ledger.recordRestriction({ epoch: 1, op_id: "delete-bad", op_type: "DELETE_ORDER", payload: { order_id: "" } }),
    ).rejects.toThrow();
    expect(w.logA.keys()).toEqual(keysBefore);
    expect(w.primary.deletedOrders.size).toBe(0);

    await deleteOrder(w);
    const once = stateDigest(await w.ledger.reconstruct());
    await deleteOrder(w);
    expect(stateDigest(await w.ledger.reconstruct())).toBe(once);
    expect(auditViolations(auditLedger(w.logA, w.witness.peekHead()))).toEqual([]);
  });
});

describe("Drill 8: Prodigi cancel and deletion never report success that did not happen", () => {
  it("cancel is true only for a Cancelled outcome; NotCancellable and HTTP errors are false", async () => {
    const { adapter, vendor } = makeProdigi();
    const order = await adapter.submit(makePrintJob({ client_order_id: ORDER }), `print-${ORDER}`);

    vendor.cancelOutcome = "NotCancellable";
    expect(await adapter.cancel(order.vendorOrderId)).toEqual({
      cancelled: false,
      reason: "Prodigi outcome: NotCancellable",
    });
    for (const status of [429, 500, 503]) {
      vendor.failNext({ kind: "status", status });
      expect(await adapter.cancel(order.vendorOrderId)).toEqual({ cancelled: false, reason: `HTTP ${status}` });
    }
    expect((await adapter.cancel("vendor-order-fixture-missing")).cancelled).toBe(false);
    expect(vendor.orders.get(order.vendorOrderId)?.stage).toBe("InProgress");

    vendor.cancelOutcome = "Cancelled";
    expect(await adapter.cancel(order.vendorOrderId)).toEqual({ cancelled: true });
    expect((await adapter.lookup(ORDER))?.status).toBe("cancelled");
  });

  it("requestDeletion opens a tracked ticket and reports it outstanding, never confirmed", async () => {
    const { adapter, tickets } = makeProdigi();
    const res = await adapter.requestDeletion("vendor-order-fixture-1");
    expect(res).toEqual({
      vendor: "prodigi",
      vendorOrderId: "vendor-order-fixture-1",
      status: "outstanding",
      expectedCompletionDays: 30,
    });
    expect(tickets).toEqual(["vendor-order-fixture-1"]);
  });

  it("requestDeletion throws when no dispatcher is configured or the dispatcher fails", async () => {
    const without = makeProdigi({ withDispatcher: false });
    await expect(without.adapter.requestDeletion("vendor-order-fixture-1")).rejects.toThrow(/deletionDispatcher/);
    expect(without.vendor.requests).toEqual([]);

    const failing = new ProdigiFulfillmentAdapter({
      apiKey: randomBytes(24).toString("hex"),
      baseUrl: PRODIGI_BASE,
      deletionDispatcher: {
        async dispatchDeletionTicket() {
          throw new Error("synthetic ticketing outage");
        },
      },
    });
    await expect(failing.requestDeletion("vendor-order-fixture-1")).rejects.toThrow(/ticketing outage/);
  });
});

describe("Drill 8: PROVISIONAL -> FINAL deletion receipt", () => {
  const external = (print_vendor: ExternalCopies["print_vendor"]): ExternalCopies => ({
    ai_vendor: "not_applicable",
    downloaded_print_composite: "confirmed",
    print_vendor,
  });

  it("stays PROVISIONAL while Prodigi deletion is outstanding and becomes FINAL only after confirmation", async () => {
    const { adapter } = makeProdigi();
    const vendorDeletion = await adapter.requestDeletion("vendor-order-fixture-1");
    const verifiedAt = new Date("2027-01-05T12:00:00.000Z");
    const provisional = buildProvisionalReceipt({
      orderId: ORDER,
      generation: 1,
      verifiedEmptyAt: verifiedAt,
      issuedAt: verifiedAt,
      external: external(vendorDeletion.status),
    });
    expect(provisional.status).toBe("PROVISIONAL");
    expect(provisional.finalized_at).toBeUndefined();
    expect(receiptContractViolations(provisional)).toEqual([]);

    const later = new Date("2027-01-20T12:00:00.000Z");
    // The vendor has not confirmed: finalizing must be refused.
    expect(() => finalizeReceipt(provisional, external(vendorDeletion.status), later)).toThrow(/outstanding/);
    for (const slot of ["ai_vendor", "downloaded_print_composite", "print_vendor"] as const) {
      const pending: ExternalCopies = { ...external("confirmed"), [slot]: "outstanding" };
      expect(() => finalizeReceipt(provisional, pending, later)).toThrow(/outstanding/);
    }

    const final = finalizeReceipt(provisional, external("confirmed"), later);
    expect(final.status).toBe("FINAL");
    expect(final.finalized_at).toBe(later.toISOString());
    expect(final.receipt_id).toBe(provisional.receipt_id);
    expect(final.internal_prefix_empty_verified_at).toBe(provisional.internal_prefix_empty_verified_at);
    expect(receiptContractViolations(final)).toEqual([]);
  });

  it("the schema requires the internal prefix verification time and a positive generation", () => {
    const base = {
      receipt_id: "receipt-fixture",
      order_id: ORDER,
      order_generation: 1,
      status: "PROVISIONAL",
      internal_prefix_empty_verified_at: "2027-01-05T12:00:00.000Z",
      external_copies: external("outstanding"),
      issued_at: "2027-01-05T12:00:00.000Z",
    };
    expect(DeletionReceiptSchema.safeParse(base).success).toBe(true);
    const { internal_prefix_empty_verified_at: _omitted, ...unverified } = base;
    expect(DeletionReceiptSchema.safeParse(unverified).success).toBe(false);
    expect(DeletionReceiptSchema.safeParse({ ...base, order_generation: 0 }).success).toBe(false);
    expect(DeletionReceiptSchema.safeParse({ ...base, status: "DONE" }).success).toBe(false);
    expect(
      DeletionReceiptSchema.safeParse({ ...base, external_copies: { ...base.external_copies, print_vendor: "done" } })
        .success,
    ).toBe(false);
  });

  // FINDING: DeletionReceiptSchema (src/contract/jan-v1-contract.ts) is a plain z.object with no
  // cross-field rule, so it accepts a receipt with status "FINAL" while an external copy is still
  // "outstanding". Any consumer that trusts a schema-valid receipt can show a customer a final
  // deletion receipt while the print vendor still holds their media. The schema should refuse it.
  it.fails("FINDING: schema rejects a FINAL receipt while an external copy is outstanding", () => {
    const result = DeletionReceiptSchema.safeParse({
      receipt_id: "receipt-fixture",
      order_id: ORDER,
      order_generation: 1,
      status: "FINAL",
      internal_prefix_empty_verified_at: "2027-01-05T12:00:00.000Z",
      external_copies: external("outstanding"),
      issued_at: "2027-01-05T12:00:00.000Z",
      finalized_at: "2027-01-06T12:00:00.000Z",
    });
    expect(result.success).toBe(false);
  });

  // FINDING: same root cause. finalized_at is optional for every status, so the schema accepts a
  // "FINAL" receipt that carries no finalization time at all.
  it.fails("FINDING: schema rejects a FINAL receipt without finalized_at", () => {
    const result = DeletionReceiptSchema.safeParse({
      receipt_id: "receipt-fixture",
      order_id: ORDER,
      order_generation: 1,
      status: "FINAL",
      internal_prefix_empty_verified_at: "2027-01-05T12:00:00.000Z",
      external_copies: external("confirmed"),
      issued_at: "2027-01-05T12:00:00.000Z",
    });
    expect(result.success).toBe(false);
  });
});

describe("Drill 8: Prodigi submit, lookup and webhook chaos", () => {
  it("a submit retried after a timeout reuses the same Idempotency-Key header and body key", async () => {
    const { adapter, vendor } = makeProdigi();
    const job = makePrintJob({ client_order_id: ORDER });
    const idempotencyKey = `print-${ORDER}-attempt-set-1`;

    // Attempt 1 is lost before the vendor sees it; attempt 2 is applied but the response is lost.
    vendor.failNext({ kind: "timeout_before" }, { kind: "timeout_after" });
    await expect(adapter.submit(job, idempotencyKey)).rejects.toThrow(/timeout/);
    await expect(adapter.submit(job, idempotencyKey)).rejects.toThrow(/timeout/);
    const result = await adapter.submit(job, idempotencyKey);

    const submits = vendor.requests.filter((r) => r.method === "POST" && r.path === "/orders");
    expect(submits.length).toBe(3);
    for (const r of submits) {
      expect(r.idempotencyHeader).toBe(idempotencyKey);
      const body = JSON.parse(r.rawBody ?? "{}") as { idempotencyKey?: string; merchantReference?: string };
      expect(body.idempotencyKey).toBe(idempotencyKey);
      expect(body.merchantReference).toBe(ORDER);
    }
    // Byte-identical retries, and exactly one print at the vendor.
    expect(new Set(submits.map((r) => r.rawBody)).size).toBe(1);
    expect(vendor.orders.size).toBe(1);
    expect(result.vendorOrderId).toBe([...vendor.orders.keys()][0]);
    expect(result.clientOrderId).toBe(ORDER);
  });

  it("5xx and 429 surface as errors from submit, quote and lookup (no fabricated success)", async () => {
    const { adapter, vendor } = makeProdigi();
    const job = makePrintJob({ client_order_id: ORDER });
    for (const status of [429, 500, 502, 503]) {
      vendor.failNext({ kind: "status", status });
      await expect(adapter.submit(job, "print-key")).rejects.toThrow(new RegExp(`submit failed \\(${status}\\)`));
      vendor.failNext({ kind: "status", status });
      await expect(adapter.quote(job)).rejects.toThrow(new RegExp(`quote failed \\(${status}\\)`));
      vendor.failNext({ kind: "status", status });
      await expect(adapter.lookup(ORDER)).rejects.toThrow(new RegExp(`lookup failed \\(${status}\\)`));
    }
    expect(vendor.orders.size).toBe(0);
  });

  it("a 200 response with no order.id is an error, not an accepted order", async () => {
    const { adapter, vendor } = makeProdigi();
    vendor.failNext({ kind: "missing_order_id" });
    await expect(adapter.submit(makePrintJob({ client_order_id: ORDER }), "print-key")).rejects.toThrow(
      /missing order\.id/,
    );
  });

  it("lookup after an ambiguous submit finds the order by merchantReference, so no duplicate print", async () => {
    const { adapter, vendor } = makeProdigi();
    const job = makePrintJob({ client_order_id: ORDER });
    expect(await adapter.lookup(ORDER)).toBeNull();

    vendor.failNext({ kind: "timeout_after" }); // the vendor created the order; the caller cannot tell
    await expect(adapter.submit(job, `print-${ORDER}`)).rejects.toThrow(/timeout/);

    const found = await adapter.lookup(ORDER);
    expect(found).not.toBeNull();
    expect(found?.clientOrderId).toBe(ORDER);
    expect(found?.status).toBe("in_production");
    expect(vendor.orders.size).toBe(1);
    expect(vendor.requests.at(-1)?.query).toBe(`?merchantReferences=${encodeURIComponent(ORDER)}`);

    // The vendor stub matches by prefix; the adapter must only accept the exact reference.
    await adapter.submit(makePrintJob({ client_order_id: `${ORDER}0` }), `print-${ORDER}0`);
    expect((await adapter.lookup(ORDER))?.vendorOrderId).toBe(found?.vendorOrderId);
    expect(await adapter.lookup("order-fixture")).toBeNull();
  });

  function webhookBody(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      id: "evt-fixture-1",
      time: "2027-01-12T10:00:00.000Z",
      data: {
        order: {
          id: "vendor-order-fixture-1",
          merchantReference: ORDER,
          status: { stage: "Complete" },
          shipments: [
            {
              carrier: { name: "Synthetic Carrier" },
              tracking: { number: "TRACK-FIXTURE-1", url: "https://tracking.example.test/TRACK-FIXTURE-1" },
            },
          ],
        },
      },
      ...overrides,
    });
  }

  const sign = (secret: string, body: string) => createHmac("sha256", secret).update(body, "utf8").digest("hex");

  it("webhook verification accepts only the exact HMAC of the exact body", async () => {
    const { adapter, webhookSecret } = makeProdigi();
    const body = webhookBody();
    const good = sign(webhookSecret, body);

    const event = await adapter.verifyWebhook(body, good);
    expect(PrintEventSchema.safeParse(event).success).toBe(true);
    expect(event).toMatchObject({
      event_id: "evt-fixture-1",
      vendor: "prodigi",
      vendor_order_id: "vendor-order-fixture-1",
      client_order_id: ORDER,
      status: "shipped",
      tracking_number: "TRACK-FIXTURE-1",
    });

    await expect(adapter.verifyWebhook(body, null)).rejects.toThrow(/Missing/);
    await expect(adapter.verifyWebhook(body, "")).rejects.toThrow(/Missing/);
    const flipped = (good[0] === "0" ? "1" : "0") + good.slice(1);
    await expect(adapter.verifyWebhook(body, flipped)).rejects.toThrow(/Invalid/);
    await expect(adapter.verifyWebhook(body, good.slice(0, -2))).rejects.toThrow(/Invalid/);
    await expect(adapter.verifyWebhook(body, `${good}00`)).rejects.toThrow(/Invalid/);
    await expect(adapter.verifyWebhook(body, good.toUpperCase())).rejects.toThrow(/Invalid/);
    await expect(adapter.verifyWebhook(body, sign(randomBytes(32).toString("hex"), body))).rejects.toThrow(/Invalid/);
    await expect(adapter.verifyWebhook(body, sha256Hex(body))).rejects.toThrow(/Invalid/);

    // A valid signature does not transfer to a tampered body.
    const tampered = webhookBody({ id: "evt-fixture-2" });
    await expect(adapter.verifyWebhook(tampered, good)).rejects.toThrow(/Invalid/);
    await expect(adapter.verifyWebhook(`${body} `, good)).rejects.toThrow(/Invalid/);

    // With no secret configured, verification fails closed for everything.
    const noSecret = makeProdigi({ withWebhookSecret: false });
    await expect(noSecret.adapter.verifyWebhook(body, good)).rejects.toThrow(/webhookSecret is required/);
  });

  it("a replayed webhook yields the same event_id, so a consumer can dedupe", async () => {
    const { adapter, webhookSecret } = makeProdigi();
    const body = webhookBody();
    const signature = sign(webhookSecret, body);
    const seen = new Set<string>();
    const applied: string[] = [];
    for (let delivery = 0; delivery < 3; delivery++) {
      const event = await adapter.verifyWebhook(body, signature);
      if (seen.has(event.event_id)) continue;
      seen.add(event.event_id);
      applied.push(event.status);
    }
    expect(applied).toEqual(["shipped"]);
    expect([...seen]).toEqual(["evt-fixture-1"]);
  });

  // FINDING: when a correctly signed webhook body has no top-level "id", verifyWebhook
  // (src/print/prodigi.ts) synthesises event_id as `prodigi-<order id>-${Date.now()}`. A redelivery
  // of the very same signed body at a later time therefore gets a different event_id, so a consumer
  // that dedupes on event_id processes it twice. The fallback id should be derived from the body
  // (for example its SHA-256), or an id-less event should be rejected. occurred_at has the same
  // wall-clock fallback.
  it.fails("FINDING: a replayed webhook without an id still yields a stable event_id", async () => {
    const { adapter, webhookSecret } = makeProdigi();
    const body = JSON.stringify({
      time: "2027-01-12T10:00:00.000Z",
      data: { order: { id: "vendor-order-fixture-1", merchantReference: ORDER, status: { stage: "Complete" } } },
    });
    const signature = sign(webhookSecret, body);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2027-01-12T10:00:00.000Z"));
      const firstDelivery = await adapter.verifyWebhook(body, signature);
      vi.setSystemTime(new Date("2027-01-12T10:05:00.000Z"));
      const redelivery = await adapter.verifyWebhook(body, signature);
      expect(redelivery.event_id).toBe(firstDelivery.event_id);
    } finally {
      vi.useRealTimers();
    }
  });
});
