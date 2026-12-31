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
 *   - The DELETING fence, the Mode B worker, Component 6 promotion and the deletion
 *     orchestration below are a small reference model of architecture v2 section 4: terminal
 *     DELETING with an order_generation increment, DELETE_ORDER via Log A + Witness B,
 *     single-key grants staging/<order>/<gen>/<attempt>, drain of registered copies, a wait of
 *     max_token_life + max_job_runtime + max_upload_duration, and a double sweep of objects,
 *     versions, multipart uploads and temporaries. No receipt (PROVISIONAL or FINAL) exists
 *     before the DELETE_ORDER restriction is durably witnessed.
 *   - THE REAL PRIVATE MODE B WORKER AND DELETION WORKER (rapt-private) ARE NOT RUN HERE AND
 *     MUST BE EXERCISED SEPARATELY. Passing this file shows the contract is implementable on
 *     conditional-write storage and that the pieces this repository owns behave inside it.
 *
 * Negative controls break one step of the model each and show the harness sees the orphan or
 * the premature receipt.
 *
 * NOT covered here (needs staging evidence): real R2/B2 buckets, presigned-grant expiry, the
 * version and multipart listing APIs, the recurring orphan scanner, a real Prodigi deletion
 * ticket being closed by the vendor, and the AI vendor's deletion confirmation.
 */
import { StorageUnavailableError } from "../../../src/ledger/errors.js";
import { createHmac, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DeletionReceipt,
  DeletionReceiptSchema,
  GrantingOpTypeSchema,
  PrintEventSchema,
} from "../../../src/contract/jan-v1-contract.js";
import { PreconditionFailedError, RecoveryFailClosedError, TwoPhaseLedger, sha256Hex } from "../../../src/ledger/wal.js";
import { ProdigiFulfillmentAdapter } from "../../../src/print/prodigi.js";
import {
  ChaosWorld,
  DrillStore,
  StoreFactory,
  auditLedger,
  auditViolations,
  drillEvidence,
  grant,
  makePrintJob,
  makeWorld,
  pointerPayload,
  readLog,
  resolvePlay,
  seededRandom,
  stateDigest,
} from "../support/index.js";

const DRILL = "drill-08-deletion-active-worker";
const ORDER = "order-fixture-8";
const EDITION = "edition-fixture-8";
// The adapter only accepts Prodigi's own base URLs; every request goes to the in-process stub.
const PRODIGI_BASE = "https://api.sandbox.prodigi.com/v4.0";
const GRANT_TTL_MS = 60_000;
const ARTIFACTS_PER_JOB = 3;
const MAX_TOKEN_LIFE_MS = 5 * 60_000;
const MAX_JOB_RUNTIME_MS = 15 * 60_000;
const MAX_UPLOAD_MS = 10 * 60_000;
const DELETION_HORIZON_MS = MAX_TOKEN_LIFE_MS + MAX_JOB_RUNTIME_MS + MAX_UPLOAD_MS;

const EXTERNAL_EVIDENCE = [
  "the real rapt-private Mode B worker and deletion worker run this race against real R2/B2 buckets",
  "single-key staging grant expiry, maximum upload duration, version and multipart cleanup on the real provider",
  "a real Prodigi deletion ticket is closed and the receipt moves PROVISIONAL -> FINAL",
  "AI vendor deletion confirmation for the same order",
];

let savedProdigiBaseUrl: string | undefined;
beforeEach(() => {
  delete process.env.PRINT_CALLBACK_TOKEN_SECRET;
  delete process.env.PRINT_CALLBACK_TOKEN_SECRET_PREVIOUS;
  delete process.env.PRINT_CALLBACK_BASE_URL;
  savedProdigiBaseUrl = process.env.PRODIGI_BASE_URL;
  delete process.env.PRODIGI_BASE_URL;
});
afterEach(() => {
  if (savedProdigiBaseUrl === undefined) delete process.env.PRODIGI_BASE_URL;
  else process.env.PRODIGI_BASE_URL = savedProdigiBaseUrl;
  vi.useRealTimers();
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
  cancelAvailable = "Yes";
  private readonly faults: VendorFault[] = [];
  private counter = 0;

  constructor(private readonly expectedApiKey: string) {}

  failNext(...faults: VendorFault[]): void {
    for (const f of faults) this.faults.push(f);
  }

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  private view(o: VendorOrder) {
    return {
      id: o.id,
      merchantReference: o.merchantReference,
      status: { stage: o.stage },
      created: "2027-01-12T10:00:00.000Z",
      lastUpdated: "2027-01-12T10:00:00.000Z",
      shipments:
        o.stage === "Complete"
          ? [{
              status: "Shipped",
              carrier: { name: "Synthetic Carrier" },
              tracking: { number: "TRACK-FIXTURE-1", url: "https://tracking.example.test/TRACK-FIXTURE-1" },
            }]
          : [],
    };
  }

  private route(method: string, url: URL, headers: Headers, rawBody: string | null): Response {
    const path = url.pathname.replace(/^\/v4\.0/, "");
    const missing = () => this.json(404, { outcome: "EntityNotFound" });
    if (method === "POST" && path === "/quotes") {
      const money = (amount: string) => ({ amount, currency: "USD" });
      return this.json(200, {
        outcome: "Created",
        quotes: [{ shipmentMethod: "Standard", costSummary: { items: money("3.00"), shipping: money("4.00") } }],
      });
    }
    if (method === "POST" && path === "/orders") {
      const body = JSON.parse(rawBody ?? "{}") as { merchantReference?: string };
      const idem = headers.get("idempotency-key");
      const existing = [...this.orders.values()].find((o) => idem !== null && o.idempotencyKey === idem);
      if (existing) return this.json(200, { outcome: "AlreadyExists", order: this.view(existing) });
      this.counter += 1;
      const order: VendorOrder = {
        id: `vendor-order-fixture-${this.counter}`,
        merchantReference: body.merchantReference ?? "",
        stage: "InProgress",
        idempotencyKey: idem,
      };
      this.orders.set(order.id, order);
      return this.json(200, { outcome: "Created", order: this.view(order) });
    }
    if (method === "GET" && path === "/orders") {
      const ref = url.searchParams.get("merchantReferences") ?? "";
      // Deliberately loose (prefix) matching, so the adapter's own exact match is exercised.
      const orders = [...this.orders.values()].filter((o) => o.merchantReference.startsWith(ref));
      return this.json(200, { outcome: "Ok", orders: orders.map((o) => this.view(o)) });
    }
    const single = /^\/orders\/([^/]+)(\/actions(\/cancel)?)?$/.exec(path);
    if (!single) return missing();
    const order = this.orders.get(decodeURIComponent(single[1] ?? ""));
    if (!order) return missing();
    if (method === "POST" && single[3]) {
      if (this.cancelOutcome === "Cancelled") order.stage = "Cancelled";
      return this.json(200, { outcome: this.cancelOutcome });
    }
    if (method === "GET" && single[2]) {
      return this.json(200, { outcome: "Ok", cancel: { isAvailable: this.cancelAvailable } });
    }
    return this.json(200, { outcome: "Ok", order: this.view(order) });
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
    // The callback token binds (order reference, generation); the local store resolves both.
    callbackBinding: async (ref: string) => {
      const found = [...vendor.orders.values()].find((o) => o.merchantReference === ref);
      return found ? { generation: 1, vendorOrderId: found.id } : null;
    },
    claimCallback: async () => true,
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
  if (r.status === "PROVISIONAL" && !anyOutstanding(r.external_copies)) out.push("PROVISIONAL with nothing outstanding");
  if (Date.parse(r.issued_at) < Date.parse(r.internal_prefix_empty_verified_at)) {
    out.push("issued before the internal prefix was verified empty");
  }
  if (r.finalized_at && Date.parse(r.finalized_at) < Date.parse(r.issued_at)) out.push("finalized before issued");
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
// REFERENCE MODEL of architecture §4 race-free deletion (NOT the production worker; see header).
// One fence object per order, advanced only with conditional writes. Every generator yields
// after each storage or provider operation, so the scheduler can interleave actors between
// any two operations, which is exactly where real races live.
//
// Media is modelled as separate listings on one conditional store: current staging objects,
// noncurrent versions, multipart uploads, temporaries and promoted final copies. The real R2/B2
// version and multipart listing APIs differ and are not exercised here.
// ---------------------------------------------------------------------------------------------

interface StagingGrant {
  key: string;
  attempt: number;
  expires_at_ms: number;
}

interface RegisteredCopy {
  key: string;
  /** True once the promotion write has settled, so nothing more can land under this key. */
  drained: boolean;
}

interface OrderFence {
  order_id: string;
  state: "ACTIVE" | "DELETING";
  generation: number;
  claim: { worker_id: string } | null;
  next_attempt: number;
  grants: StagingGrant[];
  copies: RegisteredCopy[];
  deletion_id?: string;
  horizon_ms?: number;
}

interface Trace {
  seq: number;
  writes: Array<{ key: string; grantKey: string; seq: number; clockMs: number }>;
  fence: null | { seq: number; generation: number; grants: StagingGrant[]; copyKeys: string[]; atMs: number; horizonMs: number };
  verified: null | { seq: number; clockMs: number };
  /** What was durably true at the moment the receipt was written. */
  receipt: null | { restrictSeq: number; witnessedSeq: number; pendingDurable: string[] };
}

interface Env {
  world: ChaosWorld;
  media: DrillStore;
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

class UploadExpiredError extends Error {
  constructor(key: string) {
    super(`upload exceeded max_upload_duration for ${key}`);
    this.name = "UploadExpiredError";
  }
}

const fenceKey = (orderId: string) => `orders/${orderId}/fence.json`;
const receiptKey = (orderId: string) => `receipts/${orderId}.json`;
const stagingPrefix = `staging/${ORDER}/`;
const finalPrefix = `final/${ORDER}/`;
/** Every place customer media can sit for this order. */
const MEDIA_PREFIXES = [stagingPrefix, `versions/${ORDER}/`, `multipart/${ORDER}/`, `tmp/${ORDER}/`, finalPrefix];
const nowMs = (env: Env) => env.world.clock.now().getTime();

async function residue(env: Env): Promise<string[]> {
  const out: string[] = [];
  for (const prefix of MEDIA_PREFIXES) out.push(...(await env.media.keys(prefix)));
  return out;
}

async function readFence(env: Env): Promise<{ fence: OrderFence; etag: string }> {
  const obj = await env.media.get(fenceKey(ORDER));
  if (!obj) throw new Error("fence object missing");
  return { fence: JSON.parse(obj.body) as OrderFence, etag: obj.etag };
}

async function peekFence(env: Env): Promise<OrderFence> {
  const obj = await env.media.peek(fenceKey(ORDER));
  if (!obj) throw new Error("fence object missing");
  return JSON.parse(obj.body) as OrderFence;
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

async function writeMedia(env: Env, key: string, grantKey: string): Promise<void> {
  await env.media.putIfAbsent(key, `synthetic-media-bytes:${key}`);
  env.trace.writes.push({ key, grantKey, seq: ++env.trace.seq, clockMs: nowMs(env) });
}

/**
 * Models the storage provider: an upload can only START with an unexpired single-key grant,
 * and may then COMPLETE up to max_upload_duration later, i.e. after the grant has expired.
 * Starting leaves a temporary and a multipart upload behind.
 */
async function beginUpload(env: Env, g: StagingGrant): Promise<{ grant: StagingGrant; startedAtMs: number }> {
  if (nowMs(env) >= g.expires_at_ms) throw new GrantExpiredError(g.key);
  const suffix = g.key.slice(stagingPrefix.length);
  await writeMedia(env, `tmp/${ORDER}/${suffix}`, g.key);
  await writeMedia(env, `multipart/${ORDER}/${suffix}`, g.key);
  return { grant: g, startedAtMs: nowMs(env) };
}

/** Completion also leaves a noncurrent version, as a versioned bucket does. */
async function completeUpload(env: Env, upload: { grant: StagingGrant; startedAtMs: number }): Promise<void> {
  const { key } = upload.grant;
  if (nowMs(env) > upload.startedAtMs + MAX_UPLOAD_MS) throw new UploadExpiredError(key);
  await writeMedia(env, key, key);
  await writeMedia(env, `versions/${ORDER}/${key.slice(stagingPrefix.length)}`, key);
}

type Step = "ran" | "blocked";

interface WorkerOutcome {
  status: "completed" | "lost_fence" | "grant_expired" | "upload_expired";
  published: number;
}

function holdsFence(f: OrderFence, workerId: string, generation: number): boolean {
  return f.state === "ACTIVE" && f.generation === generation && f.claim?.worker_id === workerId;
}

/**
 * Reference Mode B worker plus Component 6 promotion: claim the generation, then per artifact:
 * fence re-check -> grant -> upload -> register the copy -> write final -> mark it drained.
 */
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
    let issued: StagingGrant | null = null;
    while (!issued) {
      const cur = await readFence(env);
      yield "ran";
      if (!holdsFence(cur.fence, workerId, generation)) return { status: "lost_fence", published };
      const attempt = cur.fence.next_attempt;
      const g: StagingGrant = {
        key: `${stagingPrefix}${generation}/${attempt}`,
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
      const upload = await beginUpload(env, issued);
      yield "ran";
      await completeUpload(env, upload);
      yield "ran";
    } catch (err) {
      if (err instanceof GrantExpiredError) return { status: "grant_expired", published };
      if (err instanceof UploadExpiredError) return { status: "upload_expired", published };
      throw err;
    }
    // Registration is a conditional write on the fence: ACTIVE && current generation only.
    const finalKey = `${finalPrefix}${generation}/${issued.attempt}`;
    for (;;) {
      const cur = await readFence(env);
      yield "ran";
      if (!holdsFence(cur.fence, workerId, generation)) return { status: "lost_fence", published };
      const copies = [...cur.fence.copies, { key: finalKey, drained: false }];
      const ok = await casFence(env, { ...cur.fence, copies }, cur.etag);
      yield "ran";
      if (ok) break;
    }
    await writeMedia(env, finalKey, issued.key);
    yield "ran";
    // Settling a registered copy is allowed in any state: it only reports that the write is over.
    for (;;) {
      const cur = await readFence(env);
      yield "ran";
      const copies = cur.fence.copies.map((c) => (c.key === finalKey ? { ...c, drained: true } : c));
      const ok = await casFence(env, { ...cur.fence, copies }, cur.etag);
      yield "ran";
      if (ok) break;
    }
    published += 1;
  }
  return { status: "completed", published };
}

async function* sweep(env: Env, prefixes: string[]): AsyncGenerator<Step, void> {
  for (const prefix of prefixes) {
    const keys = await env.media.list(prefix);
    yield "ran";
    for (const key of keys) {
      const obj = await env.media.get(key);
      yield "ran";
      if (!obj) continue;
      try {
        await env.media.deleteIfMatch(key, obj.etag);
      } catch (err) {
        if (!(err instanceof PreconditionFailedError)) throw err;
      }
      yield "ran";
    }
  }
}

type DeletionOutcome =
  | { duplicate: true; deletion_id: string }
  | { duplicate: false; deletion_id: string; receipt: DeletionReceipt; cancelled: boolean };

/** Each option other than the default is a deliberately broken variant used as a negative control. */
interface DeleterOptions {
  wait: "full_horizon" | "grant_expiry";
  drainCopies: boolean;
  sweepScope: "all_media" | "current_objects_only";
  requireDurableRestriction: boolean;
}

const CORRECT: DeleterOptions = {
  wait: "full_horizon",
  drainCopies: true,
  sweepScope: "all_media",
  requireDurableRestriction: true,
};

/** Reference deletion orchestration. It calls the REAL ledger and the REAL Prodigi adapter. */
async function* deletionWorker(
  env: Env,
  options: DeleterOptions = CORRECT,
): AsyncGenerator<Step, DeletionOutcome> {
  // 1. Terminal fence and generation increment in one write. The If-Match winner owns the deletion.
  let fence: OrderFence | null = null;
  while (!fence) {
    const cur = await readFence(env);
    yield "ran";
    if (cur.fence.state === "DELETING") {
      return { duplicate: true, deletion_id: cur.fence.deletion_id ?? "" };
    }
    const horizon =
      options.wait === "full_horizon"
        ? nowMs(env) + DELETION_HORIZON_MS
        : Math.max(nowMs(env), ...cur.fence.grants.map((g) => g.expires_at_ms));
    const generation = cur.fence.generation + 1;
    const next: OrderFence = {
      ...cur.fence,
      state: "DELETING",
      generation,
      claim: null,
      deletion_id: `delete-${ORDER}-g${generation}`,
      horizon_ms: horizon,
    };
    const ok = await casFence(env, next, cur.etag);
    if (ok) {
      fence = next;
      env.trace.fence = {
        seq: ++env.trace.seq,
        generation,
        grants: next.grants,
        copyKeys: next.copies.map((c) => c.key),
        atMs: nowMs(env),
        horizonMs: horizon,
      };
    }
    yield "ran";
  }
  const deletionId = fence.deletion_id ?? "";
  const horizonMs = fence.horizon_ms ?? 0;

  // 2. REAL: durable playback restriction in the two-phase ledger.
  const payload = { order_id: ORDER, order_generation: fence.generation };
  const restriction = await env.world.ledger.recordRestriction({
    epoch: 1,
    op_id: deletionId,
    op_type: "DELETE_ORDER",
    payload,
  });
  yield "ran";

  const prefixes = options.sweepScope === "all_media" ? MEDIA_PREFIXES : [stagingPrefix, finalPrefix];
  // 3. First sweep (best effort; an in-flight upload or promotion may still land after it).
  yield* sweep(env, prefixes);

  // 4. REAL: stop the print and open the vendor's deletion ticket.
  const cancel = await env.prodigi.adapter.cancel(env.vendorOrderId);
  yield "ran";
  const vendorDeletion = await env.prodigi.adapter.requestDeletion(env.vendorOrderId);
  yield "ran";

  // 5. No completion evidence until the restriction is durably witnessed and finalized.
  let durable = !options.requireDurableRestriction;
  while (!durable) {
    try {
      const head = await env.world.witness.getHead();
      if (!head || head.seq < restriction.entry.seq) await env.world.ledger.witnessEntry(restriction.entry);
      await env.world.primary.finalizeRestriction("DELETE_ORDER", payload, restriction.entry.seq);
      durable = true;
    } catch (err) {
      if (!(err instanceof StorageUnavailableError)) throw err;
      yield "blocked";
    }
  }
  yield "ran";

  // 6. Wait max_token_life + max_job_runtime + max_upload_duration.
  while (nowMs(env) < horizonMs) yield "blocked";

  // 7. Drain registered copies: every promotion that began before the fence must have settled.
  while (options.drainCopies) {
    const cur = await readFence(env);
    if (cur.fence.copies.every((c) => c.drained)) break;
    yield "blocked";
  }

  // 8. Double sweep, then verify every media listing is empty with a fresh listing.
  for (;;) {
    yield* sweep(env, prefixes);
    yield* sweep(env, prefixes);
    const left: string[] = [];
    for (const prefix of prefixes) left.push(...(await env.media.list(prefix)));
    yield "ran";
    if (left.length === 0) break;
  }
  env.trace.verified = { seq: ++env.trace.seq, clockMs: nowMs(env) };

  // 9. Receipt. PROVISIONAL because the print vendor's copy is still outstanding.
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
  env.trace.receipt = {
    restrictSeq: restriction.entry.seq,
    witnessedSeq: (await env.world.witness.peekHead())?.seq ?? 0,
    pendingDurable: [...env.world.primary.pendingDurable],
  };
  await env.media.putIfAbsent(receiptKey(ORDER), JSON.stringify(receipt));
  yield "ran";
  return { duplicate: false, deletion_id: deletionId, receipt, cancelled: cancel.cancelled };
}

/** FINAL can only be derived from a stored PROVISIONAL receipt, so never before durability. */
async function finalizeStoredReceipt(env: Env, external: ExternalCopies): Promise<DeletionReceipt> {
  const stored = await env.media.peek(receiptKey(ORDER));
  if (!stored) throw new Error("no PROVISIONAL receipt to finalize");
  return finalizeReceipt(DeletionReceiptSchema.parse(JSON.parse(stored.body)), external, env.world.clock.now());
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

async function drain<T>(gen: AsyncGenerator<Step, T>, env: Env): Promise<T> {
  for (let i = 0; i < 5000; i++) {
    const r = await gen.next();
    if (r.done) return r.value;
    if (r.value === "blocked") env.world.clock.advance(GRANT_TTL_MS);
  }
  throw new Error("generator did not terminate");
}

/** Advance one actor until a condition holds. The actor must not finish first. */
async function stepUntil(gen: AsyncGenerator<Step, unknown>, condition: (step: Step) => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const r = await gen.next();
    if (r.done) throw new Error("actor finished before the condition held");
    if (await condition(r.value)) return;
  }
  throw new Error("condition never held");
}

interface RunSummary {
  workerStatus: WorkerOutcome["status"];
  writesAfterFence: number;
  duplicates: number;
}

async function workerStepCount(makeEnv: () => Promise<Env>): Promise<number> {
  const env = await makeEnv();
  const w = actor("worker", modeBWorker(env, "worker-fixture-1"));
  await runSchedule(env, [w], (runnable) => first(runnable));
  expect((w.result as WorkerOutcome).status).toBe("completed");
  expect((await env.media.keys(finalPrefix)).length).toBe(ARTIFACTS_PER_JOB);
  return w.steps;
}

export function defineDrill08(stores: StoreFactory): void {
  const evidence: Record<string, unknown> = {};
  drillEvidence(DRILL, () => ({ automated: evidence }), EXTERNAL_EVIDENCE);

  async function makeEnv(): Promise<Env> {
    const world = makeWorld({ stores });
    const media = stores.logA();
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
      copies: [],
    };
    await media.putIfAbsent(fenceKey(ORDER), JSON.stringify(fence));
    return {
      world,
      media,
      prodigi,
      vendorOrderId: submitted.vendorOrderId,
      trace: { seq: 0, writes: [], fence: null, verified: null, receipt: null },
    };
  }

  /** Every invariant of the drill, checked after one complete schedule. */
  async function assertDeletionInvariants(env: Env, actors: Actor[], label: string): Promise<RunSummary> {
    const trace = env.trace;
    const fenceAt = trace.fence;
    const verified = trace.verified;
    expect(fenceAt, `${label}: fence was set`).not.toBeNull();
    expect(verified, `${label}: media was verified`).not.toBeNull();
    if (!fenceAt || !verified) throw new Error("unreachable");

    // Terminal fence, new generation: no claim, grant or registration after DELETING.
    const finalFence = await peekFence(env);
    expect(finalFence.state, label).toBe("DELETING");
    expect(fenceAt.generation, `${label}: order_generation incremented`).toBe(2);
    expect(finalFence.generation, label).toBe(2);
    expect(finalFence.claim, `${label}: no claim after DELETING`).toBeNull();
    expect(finalFence.grants, `${label}: no grant issued after DELETING`).toEqual(fenceAt.grants);
    expect(finalFence.copies.map((c) => c.key), `${label}: no copy registered after DELETING`).toEqual(fenceAt.copyKeys);
    expect(finalFence.copies.filter((c) => !c.drained), `${label}: every registered copy drained`).toEqual([]);

    // Late writes come only from pre-fence grants and registrations, and all precede verification.
    const late = trace.writes.filter((w) => w.seq > fenceAt.seq);
    for (const w of late) {
      expect(fenceAt.grants.map((g) => g.key), `${label}: late write ${w.key} had a pre-fence grant`).toContain(w.grantKey);
      if (w.key.startsWith(finalPrefix)) expect(fenceAt.copyKeys, label).toContain(w.key);
      expect(w.seq, `${label}: late write precedes verification`).toBeLessThan(verified.seq);
    }
    // Measured from the fence with the drill's own constants, not the deleter's stored horizon.
    expect(verified.clockMs, `${label}: verified only after the full horizon`).toBeGreaterThanOrEqual(
      fenceAt.atMs + MAX_TOKEN_LIFE_MS + MAX_JOB_RUNTIME_MS + MAX_UPLOAD_MS,
    );
    expect(await residue(env), `${label}: no media, version, multipart or temp object left`).toEqual([]);

    // Exactly one deletion ran; every other request was a duplicate with the same id.
    const outcomes = actors.filter((a) => a.name.startsWith("deleter")).map((a) => a.result as DeletionOutcome);
    const owners = outcomes.filter((o) => !o.duplicate);
    expect(owners.length, `${label}: exactly one deletion owner`).toBe(1);
    const owner = owners[0];
    if (!owner || owner.duplicate) throw new Error("unreachable");
    for (const o of outcomes) expect(o.deletion_id, label).toBe(owner.deletion_id);
    expect(env.prodigi.tickets, `${label}: one vendor deletion ticket`).toEqual([env.vendorOrderId]);
    expect(owner.cancelled, label).toBe(true);

    // Receipt: written only after the restriction was durable; PROVISIONAL while outstanding.
    expect(trace.receipt?.pendingDurable, `${label}: restriction finalized before the receipt`).toEqual([]);
    expect(trace.receipt?.witnessedSeq, `${label}: restriction witnessed before the receipt`).toBeGreaterThanOrEqual(
      trace.receipt?.restrictSeq ?? Number.POSITIVE_INFINITY,
    );
    const stored = DeletionReceiptSchema.parse(JSON.parse((await env.media.peek(receiptKey(ORDER)))?.body ?? "null"));
    expect(stored, label).toEqual(owner.receipt);
    expect(stored.status, label).toBe("PROVISIONAL");
    expect(stored.order_generation, label).toBe(2);
    expect(stored.external_copies.print_vendor, label).toBe("outstanding");
    expect(stored.finalized_at, label).toBeUndefined();
    expect(receiptContractViolations(stored), label).toEqual([]);

    // REAL ledger: one DELETE_ORDER restriction, clean audit, order not playable.
    const restricts = (await readLog(env.world.logA)).filter(
      (e) => e.kind === "RESTRICT" && e.op_type === "DELETE_ORDER" && e.payload?.order_id === ORDER,
    );
    expect(restricts.map((e) => e.payload?.order_generation), label).toEqual([2]);
    expect(auditViolations(await auditLedger(env.world.logA, await env.world.witness.peekHead())), label).toEqual([]);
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
    const logBefore = (await env.world.logA.keys()).length;
    const mediaBefore = [...(await env.media.snapshot())];
    const requestsBefore = env.prodigi.vendor.requests.length;
    const dup = await drain(deletionWorker(env), env);
    expect(dup, `${label}: sequential duplicate`).toEqual({ duplicate: true, deletion_id: owner.deletion_id });
    expect((await env.world.logA.keys()).length, label).toBe(logBefore);
    expect([...(await env.media.snapshot())], label).toEqual(mediaBefore);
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

  describe("Drill 8: deletion reference model raced against an active Mode B worker", () => {
    it("DELETING is terminal and increments order_generation: nothing succeeds afterwards", async () => {
      const env = await makeEnv();
      // A worker claims and is granted one upload, then is superseded by a newer generation.
      const zombie = modeBWorker(env, "worker-fixture-old", 2);
      for (let i = 0; i < 4; i++) await zombie.next(); // claim (2 ops) + first fence re-check (2 ops)
      const before = await readFence(env);
      expect(before.fence.grants.length).toBe(1);
      expect(
        await casFence(env, { ...before.fence, generation: before.fence.generation + 1, claim: null }, before.etag),
      ).toBe(true);
      // The superseded worker still holds an unexpired grant, so its one upload lands...
      // ...but the generation check alone (state is still ACTIVE) stops it registering a copy.
      const zombieOutcome = await drain(zombie, env);
      expect(zombieOutcome).toEqual({ status: "lost_fence", published: 0 });
      expect(await env.media.keys(stagingPrefix)).toEqual([`${stagingPrefix}1/1`]);
      expect((await peekFence(env)).copies).toEqual([]);

      const beforeDelete = await readFence(env);
      const outcome = await drain(deletionWorker(env), env);
      expect(outcome.duplicate).toBe(false);
      expect((await peekFence(env)).generation).toBe(beforeDelete.fence.generation + 1);
      expect(await residue(env)).toEqual([]);

      // After DELETING a fresh worker cannot even claim.
      const lateWorker = await drain(modeBWorker(env, "worker-fixture-late"), env);
      expect(lateWorker).toEqual({ status: "lost_fence", published: 0 });
      // A stale If-Match (the etag from before the fence) cannot flip the order back to ACTIVE.
      expect(await casFence(env, { ...beforeDelete.fence, state: "ACTIVE" }, beforeDelete.etag)).toBe(false);
      expect((await peekFence(env)).state).toBe("DELETING");
      // An expired grant cannot start an upload.
      const expired = (await peekFence(env)).grants[0];
      if (!expired) throw new Error("expected the pre-fence grant to be recorded");
      await expect(beginUpload(env, expired)).rejects.toBeInstanceOf(GrantExpiredError);
      expect(await residue(env)).toEqual([]);
    });

    it("holds every invariant when deletion lands at every worker step, under three priorities", async () => {
      const steps = await workerStepCount(makeEnv);
      expect(steps).toBeGreaterThan(ARTIFACTS_PER_JOB * 6);
      const statuses = new Map<string, number>();
      let schedules = 0;
      let schedulesWithLateWrite = 0;
      for (const priority of ["deleter", "worker", "alternate"] as const) {
        for (let k = 0; k <= steps; k++) {
          const env = await makeEnv();
          const actors = [actor("worker", modeBWorker(env, "worker-fixture-1")), actor("deleter", deletionWorker(env))];
          await runSchedule(env, actors, injectAtPicker(k, priority));
          const summary = await assertDeletionInvariants(env, actors, `inject@${k}/${priority}`);
          statuses.set(summary.workerStatus, (statuses.get(summary.workerStatus) ?? 0) + 1);
          schedules += 1;
          if (summary.writesAfterFence > 0) schedulesWithLateWrite += 1;
        }
      }
      expect(statuses.get("completed") ?? 0).toBeGreaterThan(0);
      expect(statuses.get("lost_fence") ?? 0).toBeGreaterThan(0);
      expect(schedulesWithLateWrite).toBeGreaterThan(0);
      evidence.exhaustive = {
        worker_steps: steps,
        schedules,
        worker_outcomes: Object.fromEntries(statuses),
        schedules_with_writes_after_fence: schedulesWithLateWrite,
      };
    }, 60_000);

    it("holds every invariant under seeded random interleaving with duplicate requests and clock skew", async () => {
      const seeds = Array.from({ length: 40 }, (_, i) => 8000 + i);
      let duplicates = 0;
      let lateWrites = 0;
      for (const seed of seeds) {
        const random = seededRandom(seed);
        const env = await makeEnv();
        const actors = [
          actor("worker", modeBWorker(env, "worker-fixture-1")),
          actor("deleter-1", deletionWorker(env)),
        ];
        if (seed % 2 === 0) actors.push(actor("deleter-2", deletionWorker(env)));
        if (seed % 3 === 0) actors.push(actor("deleter-3", deletionWorker(env)));
        if (seed % 4 === 0) actors.push(actor("clock", clockTicker(env, 3, GRANT_TTL_MS / 2)));
        await runSchedule(env, actors, randomPicker(random));
        const summary = await assertDeletionInvariants(env, actors, `seed ${seed}`);
        duplicates += summary.duplicates;
        lateWrites += summary.writesAfterFence;
      }
      expect(duplicates).toBeGreaterThan(0);
      evidence.seeded = {
        seeds: seeds.length,
        first_seed: seeds[0],
        concurrent_duplicate_requests: duplicates,
        writes_after_fence: lateWrites,
      };
    }, 60_000);
  });

  describe("Drill 8: the deletion horizon, the copy drain and the sweep scope", () => {
    /** A worker that has started one upload (grant still valid) and not completed it. */
    async function uploading() {
      const env = await makeEnv();
      const worker = modeBWorker(env, "worker-fixture-1", 1);
      await stepUntil(worker, async () => (await env.media.keys(`multipart/${ORDER}/`)).length === 1);
      return { env, worker };
    }

    /** A worker whose copy is registered but whose final write has not happened. */
    async function promoting() {
      const env = await makeEnv();
      const worker = modeBWorker(env, "worker-fixture-1", 1);
      await stepUntil(worker, async () => (await peekFence(env)).copies.length === 1);
      expect(await env.media.keys(finalPrefix)).toEqual([]);
      return { env, worker };
    }

    it("an upload that outlives its grant but lands within max_upload_duration is still swept", async () => {
      const { env, worker } = await uploading();
      const deleter = deletionWorker(env);
      await stepUntil(deleter, async (step) => step === "blocked");
      env.world.clock.advance(MAX_UPLOAD_MS - GRANT_TTL_MS);
      // Well past grant expiry, the correct deleter is still waiting.
      expect(await deleter.next()).toEqual({ done: false, value: "blocked" });
      await drain(worker, env); // completes the upload long after the grant expired
      expect(await env.media.keys(stagingPrefix)).toEqual([`${stagingPrefix}1/1`]);
      expect(await env.media.peek(receiptKey(ORDER))).toBeNull();
      await drain(deleter, env);
      expect(await residue(env)).toEqual([]);
    });

    it("negative control: waiting only for grant expiry leaves an orphan after the receipt", async () => {
      const { env, worker } = await uploading();
      await drain(deletionWorker(env, { ...CORRECT, wait: "grant_expiry" }), env);
      expect(await env.media.peek(receiptKey(ORDER))).not.toBeNull();
      await drain(worker, env);
      expect(await env.media.keys(stagingPrefix)).toEqual([`${stagingPrefix}1/1`]);
    });

    it("waits for a registered copy to drain, even past the horizon", async () => {
      const { env, worker } = await promoting();
      const deleter = deletionWorker(env);
      for (let i = 0; i < 200; i++) {
        const r = await deleter.next();
        expect(r.done, "no completion while a registered copy is in flight").toBe(false);
        if (r.value === "blocked") env.world.clock.advance(GRANT_TTL_MS);
      }
      expect(nowMs(env)).toBeGreaterThan(env.trace.fence?.horizonMs ?? Number.POSITIVE_INFINITY);
      expect(env.trace.verified).toBeNull();
      expect(await env.media.peek(receiptKey(ORDER))).toBeNull();
      await drain(worker, env);
      expect(await env.media.keys(finalPrefix)).toEqual([`${finalPrefix}1/1`]);
      await drain(deleter, env);
      expect(await residue(env)).toEqual([]);
    });

    it("negative control: without the drain a registered copy lands after the receipt", async () => {
      const { env, worker } = await promoting();
      await drain(deletionWorker(env, { ...CORRECT, drainCopies: false }), env);
      expect(await env.media.peek(receiptKey(ORDER))).not.toBeNull();
      await drain(worker, env);
      expect(await env.media.keys(finalPrefix)).toEqual([`${finalPrefix}1/1`]);
    });

    it("negative control: sweeping only current objects leaves versions, multipart uploads and temps", async () => {
      const broken: DeleterOptions = { ...CORRECT, sweepScope: "current_objects_only" };
      for (const [options, expected] of [
        [broken, [`versions/${ORDER}/1/1`, `multipart/${ORDER}/1/1`, `tmp/${ORDER}/1/1`]],
        [CORRECT, []],
      ] as const) {
        const env = await makeEnv();
        await drain(modeBWorker(env, "worker-fixture-1", 1), env);
        expect((await residue(env)).length).toBe(5);
        await drain(deletionWorker(env, options), env);
        expect(await residue(env)).toEqual(expected);
      }
    });
  });

  describe("Drill 8: no completion evidence before the DELETE_ORDER restriction is durable", () => {
    const confirmed: ExternalCopies = {
      ai_vendor: "not_applicable",
      downloaded_print_composite: "confirmed",
      print_vendor: "confirmed",
    };

    it("a lost witness commit is retried and finalized before any receipt exists", async () => {
      const env = await makeEnv();
      env.world.witness.failNextCommits(1);
      const actors = [actor("deleter", deletionWorker(env))];
      await runSchedule(env, actors, (runnable) => first(runnable));
      await assertDeletionInvariants(env, actors, "witness commit lost once");
    });

    it("while Witness B stays down there is no receipt and no FINAL; both follow recovery", async () => {
      const env = await makeEnv();
      env.world.witness.unavailable = true;
      const deleter = deletionWorker(env);
      for (let i = 0; i < 200; i++) {
        const r = await deleter.next();
        expect(r.done, "deletion cannot complete while the restriction is unwitnessed").toBe(false);
        if (r.value === "blocked") env.world.clock.advance(GRANT_TTL_MS);
      }
      // Restricting already works; only the completion evidence is withheld.
      expect(env.world.primary.deletedOrders.has(ORDER)).toBe(true);
      expect([...env.world.primary.pendingDurable]).toEqual([`DELETE_ORDER:${ORDER}`]);
      expect(await env.media.peek(receiptKey(ORDER))).toBeNull();
      await expect(finalizeStoredReceipt(env, confirmed)).rejects.toThrow("no PROVISIONAL receipt to finalize");

      env.world.witness.unavailable = false;
      await drain(deleter, env);
      expect([...env.world.primary.pendingDurable]).toEqual([]);
      expect((await finalizeStoredReceipt(env, confirmed)).status).toBe("FINAL");
    });

    it("negative control: a deleter that ignores durability stores a receipt over a pending restriction", async () => {
      const env = await makeEnv();
      env.world.witness.failNextCommits(1);
      await drain(deletionWorker(env, { ...CORRECT, requireDurableRestriction: false }), env);
      expect(await env.media.peek(receiptKey(ORDER))).not.toBeNull();
      expect(env.trace.receipt?.pendingDurable).toEqual([`DELETE_ORDER:${ORDER}`]);
      expect(env.trace.receipt?.witnessedSeq).toBeLessThan(env.trace.receipt?.restrictSeq ?? 0);
    });
  });

  describe("Drill 8: TwoPhaseLedger DELETE_ORDER is durable and wins over every grant", () => {
    const scan = { editionId: EDITION, copyId: `copy-${ORDER}`, orderId: ORDER };

    async function publishedWorld(): Promise<ChaosWorld> {
      const w = makeWorld({ stores });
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
      expect(auditViolations(await auditLedger(w.logA, await w.witness.peekHead()))).toEqual([]);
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

      const recovered = new TwoPhaseLedger(w.logA, w.witness, { now: w.clock.now, cipher: w.cipher });
      const state = await recovered.reconstruct();
      expect(stateDigest(state)).toBe(truth);
      expect(state.deletedOrders.has(ORDER)).toBe(true);
      w.primary.restoreFrom(state);
      expect(w.primary.deletedOrders.has(ORDER)).toBe(true);

      const checkpoint = await recovered.writeBaselineCheckpoint(1, "checkpoint-after-delete");
      expect(checkpoint.snapshot.deletedOrders).toContain(ORDER);
      const replica = new TwoPhaseLedger(stores.restore(await w.logA.snapshot()), await w.witness.clone(), {
        cipher: w.cipher,
      });
      const restored = await replica.reconstruct();
      expect(restored.deletedOrders.has(ORDER)).toBe(true);
      expect(resolvePlay(restored, scan)).toEqual({ allowed: false, reason: "deleted_order" });
    });

    it("rejects a malformed DELETE_ORDER before writing, and a repeated one is idempotent in effect", async () => {
      const w = await publishedWorld();
      const keysBefore = await w.logA.keys();
      await expect(
        w.ledger.recordRestriction({ epoch: 1, op_id: "delete-bad", op_type: "DELETE_ORDER", payload: {} }),
      ).rejects.toThrow();
      await expect(
        w.ledger.recordRestriction({ epoch: 1, op_id: "delete-bad", op_type: "DELETE_ORDER", payload: { order_id: "" } }),
      ).rejects.toThrow();
      expect(await w.logA.keys()).toEqual(keysBefore);
      expect(w.primary.deletedOrders.size).toBe(0);

      await deleteOrder(w);
      const once = stateDigest(await w.ledger.reconstruct());
      await deleteOrder(w);
      expect(stateDigest(await w.ledger.reconstruct())).toBe(once);
      expect(auditViolations(await auditLedger(w.logA, await w.witness.peekHead()))).toEqual([]);
    });
  });

  describe("Drill 8: Prodigi cancel and deletion never report success that did not happen", () => {
    it("cancel is true only once the vendor shows the order Cancelled; anything else is false or an error", async () => {
      const { adapter, vendor } = makeProdigi();
      const order = await adapter.submit(makePrintJob({ client_order_id: ORDER }), `print-${ORDER}`);
      const notConfirmed = { cancelled: false, reason: "Cancellation not confirmed" };

      vendor.cancelAvailable = "No";
      expect(await adapter.cancel(order.vendorOrderId)).toEqual(notConfirmed);
      vendor.cancelAvailable = "Yes";
      vendor.cancelOutcome = "NotCancellable";
      expect(await adapter.cancel(order.vendorOrderId)).toEqual(notConfirmed);
      for (const status of [429, 500, 503]) {
        vendor.failNext({ kind: "status", status });
        await expect(adapter.cancel(order.vendorOrderId)).rejects.toThrow(`Print provider HTTP ${status}`);
      }
      await expect(adapter.cancel("vendor-order-fixture-missing")).rejects.toThrow("Print provider HTTP 404");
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
        ticketId: "ticket-fixture-1",
        expectedCompletionDays: 30,
      });
      expect(tickets).toEqual(["vendor-order-fixture-1"]);
    });

    it("requestDeletion throws when no dispatcher is configured or the dispatcher fails", async () => {
      const without = makeProdigi({ withDispatcher: false });
      await expect(without.adapter.requestDeletion("vendor-order-fixture-1")).rejects.toThrow("missing_dispatcher");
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

    const finalReceipt = (externalCopies: ExternalCopies, finalizedAt?: string) => ({
      receipt_id: "receipt-fixture",
      order_id: ORDER,
      order_generation: 1,
      status: "FINAL" as const,
      internal_prefix_empty_verified_at: "2027-01-05T12:00:00.000Z",
      external_copies: externalCopies,
      issued_at: "2027-01-05T12:00:00.000Z",
      ...(finalizedAt ? { finalized_at: finalizedAt } : {}),
    });

    // The contract ties the status to the external copies, the timestamps and their order.
    const finalWhileOutstanding = () =>
      DeletionReceiptSchema.safeParse(finalReceipt(external("outstanding"), "2027-01-06T12:00:00.000Z"));
    it("the schema refuses a FINAL receipt while an external copy is outstanding", () => {
      expect(finalWhileOutstanding().success).toBe(false);
    });

    const finalWithoutTime = () => DeletionReceiptSchema.safeParse(finalReceipt(external("confirmed")));
    it("the schema refuses a FINAL receipt without finalized_at", () => {
      expect(finalWithoutTime().success).toBe(false);
    });

    it("the schema refuses receipts whose timestamps or status disagree, one rule at a time", () => {
      const verified = "2027-01-05T12:00:00.000Z";
      const earlier = "2027-01-05T11:00:00.000Z";
      const final = finalReceipt(external("confirmed"), verified);
      const provisional = { ...finalReceipt(external("outstanding")), status: "PROVISIONAL" as const };
      // Both controls are valid, so each refusal below is for its one change.
      expect(DeletionReceiptSchema.safeParse(final).success).toBe(true);
      expect(DeletionReceiptSchema.safeParse(provisional).success).toBe(true);

      const issuedBeforeVerification = { ...final, issued_at: earlier };
      const finalizedBeforeIssue = { ...final, finalized_at: earlier };
      const finalizedProvisional = { ...provisional, finalized_at: verified };
      const provisionalWithNothingOutstanding = { ...provisional, external_copies: external("confirmed") };
      for (const bad of [
        issuedBeforeVerification,
        finalizedBeforeIssue,
        finalizedProvisional,
        provisionalWithNothingOutstanding,
      ]) {
        expect(DeletionReceiptSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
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
        await expect(adapter.submit(job, "print-key")).rejects.toThrow(`Print provider HTTP ${status}`);
        vendor.failNext({ kind: "status", status });
        await expect(adapter.quote(job)).rejects.toThrow(`Print provider HTTP ${status}`);
        vendor.failNext({ kind: "status", status });
        await expect(adapter.lookup(ORDER)).rejects.toThrow(`Print provider HTTP ${status}`);
      }
      expect(vendor.orders.size).toBe(0);
    });

    it("a 200 response with no order.id is an error, not an accepted order", async () => {
      const { adapter, vendor } = makeProdigi();
      vendor.failNext({ kind: "missing_order_id" });
      await expect(adapter.submit(makePrintJob({ client_order_id: ORDER }), "print-key")).rejects.toThrow("uncertain_create");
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
      expect(found?.status).toBe("accepted");
      expect(vendor.orders.size).toBe(1);
      expect(vendor.requests.at(-1)?.query).toBe(`?merchantReferences=${encodeURIComponent(ORDER)}`);

      // The vendor stub matches by prefix; the adapter must never adopt another reference's order.
      await expect(adapter.lookup("order-fixture")).rejects.toThrow("order_mismatch");
      await adapter.submit(makePrintJob({ client_order_id: `${ORDER}0` }), `print-${ORDER}0`);
      await expect(adapter.lookup(ORDER)).rejects.toThrow("order_mismatch");
    });

    const callbackToken = (secret: string, ref: string, generation = 1) =>
      createHmac("sha256", secret).update(JSON.stringify(["prodigi", ref, generation])).digest("hex");

    const webhookBody = (stage = "Complete", id = "vendor-order-fixture-1") =>
      JSON.stringify({ data: { order: { id, merchantReference: ORDER, status: { stage } } } });

    /** A submitted order that the vendor has since shipped. */
    async function shippedOrder() {
      const kit = makeProdigi();
      await kit.adapter.submit(makePrintJob({ client_order_id: ORDER }), `print-${ORDER}`);
      kit.vendor.orders.get("vendor-order-fixture-1")!.stage = "Complete";
      return { ...kit, good: callbackToken(kit.webhookSecret, ORDER) };
    }

    it("webhook verification needs the order's own token and takes the state from the vendor, not the body", async () => {
      const { adapter, webhookSecret, good } = await shippedOrder();
      const event = await adapter.verifyWebhook(webhookBody(), good);
      expect(PrintEventSchema.safeParse(event).success).toBe(true);
      expect(event).toMatchObject({
        vendor: "prodigi",
        vendor_order_id: "vendor-order-fixture-1",
        client_order_id: ORDER,
        status: "shipped",
        tracking_number: "TRACK-FIXTURE-1",
      });
      // A body that lies about the stage changes nothing.
      expect((await adapter.verifyWebhook(webhookBody("Cancelled"), good)).status).toBe("shipped");

      const bad = [
        null,
        "",
        (good[0] === "0" ? "1" : "0") + good.slice(1),
        good.slice(0, -2),
        `${good}00`,
        good.toUpperCase(),
        callbackToken(randomBytes(32).toString("hex"), ORDER),
        callbackToken(webhookSecret, `${ORDER}0`),
        callbackToken(webhookSecret, ORDER, 2),
        sha256Hex(webhookBody()),
      ];
      for (const token of bad) {
        await expect(adapter.verifyWebhook(webhookBody(), token)).rejects.toThrow("invalid_callback");
      }
      await expect(adapter.verifyWebhook(webhookBody("Complete", "vendor-order-fixture-2"), good)).rejects.toThrow(
        "invalid_callback",
      );

      // With no secret configured, verification fails closed for everything.
      const noSecret = makeProdigi({ withWebhookSecret: false });
      await expect(noSecret.adapter.verifyWebhook(webhookBody(), good)).rejects.toThrow("configuration");
    });

    it("a replayed webhook yields the same event_id, so a consumer can dedupe", async () => {
      const { adapter, good } = await shippedOrder();
      const seen = new Set<string>();
      const applied: string[] = [];
      for (let delivery = 0; delivery < 3; delivery++) {
        const event = await adapter.verifyWebhook(webhookBody(), good);
        if (seen.has(event.event_id)) continue;
        seen.add(event.event_id);
        applied.push(event.status);
      }
      expect(applied).toEqual(["shipped"]);
    });

    it("a replayed webhook without an id yields a stable event_id", async () => {
      const { adapter, good } = await shippedOrder();
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2027-01-12T10:00:00.000Z"));
        const first = await adapter.verifyWebhook(webhookBody(), good);
        vi.setSystemTime(Date.parse("2027-01-12T10:05:00.000Z"));
        const redelivery = await adapter.verifyWebhook(webhookBody(), good);
        expect(redelivery.event_id).toBe(first.event_id);
      } finally {
        vi.useRealTimers();
      }
    });
  });
}
