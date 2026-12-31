/**
 * Synthetic load and concurrency harness for Plane C.
 *
 * Drives the real TwoPhaseLedger, SerializedShellCoordinator and ProdigiFulfillmentAdapter from
 * src/ with a pool of concurrent simulated workers over a seeded, interleaving in-memory object
 * store, then verifies the ledger invariants against an independent expected model.
 *
 * Every run is SIMULATED (in memory unless a caller supplies other stores). It checks ledger
 * invariants under concurrency. It does not prove that the launch load target is met.
 *
 * No vitest imports: the engine is reusable from a test, a script or a staging job.
 * Everything here is synthetic. There are no secrets and no personal data: ids are counters and
 * credential hashes are sha256 of a synthetic label.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { GrantingOpType, LogAEntry, RestrictingOpType, WitnessHead } from "../../src/contract/jan-v1-contract.js";
import { PublicationRejectedError, SerializedShellCoordinator } from "../../src/coordinator/vercel.js";
import {
  AesGcmPayloadCipher,
  ConditionalObjectStore,
  PreconditionFailedError,
  PrimaryDurableHook,
  ReconstructedLedgerState,
  StoredObject,
  TwoPhaseLedger,
  WitnessStore,
  canonicalJson,
  sha256Hex,
} from "../../src/ledger/wal.js";
import { PrintOrderResult } from "../../src/print/adapter.js";
import { ProdigiFulfillmentAdapter } from "../../src/print/prodigi.js";
// Imported file by file: support/index.js also loads vitest, which this engine must not need.
import { ChaosWorld, PROJECT_ID, TOKENS, makeApproval, makePrintJob, makeWorld, pointerPayload } from "../chaos/support/fixtures.js";
import { LedgerAudit, auditLedger, resolvePlay, stateDigest } from "../chaos/support/invariants.js";
import { FakePrimaryDb } from "../chaos/support/primary.js";
import { StoreFactory, inMemoryStores, seededRandom } from "../chaos/support/stores.js";
import { keepCapabilities } from "../chaos/support/stores.js";

// ---------------------------------------------------------------------------------------------
// Configuration and report types
// ---------------------------------------------------------------------------------------------

export interface LoadConfig {
  /** Synthetic customers (orders) in the simulated day. */
  customers: number;
  /** Seed for every decision the harness makes. Same seed, same run. */
  seed: number;
  /** Simulated Plane C workers running journeys concurrently. */
  concurrency: number;
  /** Fraction of orders that later get WITHDRAW_COPY. */
  withdrawalRate: number;
  /** Fraction of orders that later get DELETE_ORDER. */
  deletionRate: number;
  /** Fraction of operations a client submits twice concurrently with the same op id. */
  duplicateSubmitRate: number;
  /** Probability, per ledger call, that the next Witness B commit fails (lost or ack lost). */
  witnessFaultRate: number;
  /** Of withdrawn copies: fraction that get a REINSTATE_COPY attempt which is aborted. */
  reinstateAbortRate: number;
  /** Of withdrawn copies: fraction legitimately reinstated afterwards. */
  reinstateLegitRate: number;
  /** Of withdrawn copies: fraction with a stale reinstatement (proposed, withdrawn again, then committed). */
  reinstateStaleRate: number;
  /** Of withdrawn copies: fraction whose reinstatement has COMMIT and ABORT racing each other. */
  commitAbortRaceRate: number;
  /** Edition publications pushed through SerializedShellCoordinator during the day. */
  publications: number;
  /** Fraction of publications that race a WITHDRAW_EDITION of the same edition. */
  raceWithdrawRate: number;
  /** Fraction of the other publications whose edition is withdrawn later in the day. */
  lateEditionWithdrawalRate: number;
  /** Run the reconciler every N customers (0 disables the periodic run; the final run always happens). */
  reconcileEvery: number;
  /** Write a Baseline Checkpoint every N customers (0 disables). */
  checkpointEvery: number;
  /** Check invariants against live traffic every N customers (0 disables). */
  sampleEvery: number;
  /** Fraction of customers who do a reconstruct + entitlement check right after their grant. */
  entitlementCheckRate: number;
  /** Customers per BATCH_MINTED grant. */
  batchSize: number;
  /** Fraction of print submits where the vendor accepts the order and then the client times out. */
  vendorTimeoutRate: number;
  /** Fraction of print submits the vendor rejects with a 503 before accepting. */
  vendorRejectRate: number;
  /** TwoPhaseLedger maxAppendRetries. 8 is the src default. */
  maxAppendRetries: number;
  /** Bound on caller-side retries per operation. */
  callerMaxRetries: number;
  /** Store interleaving: each store call yields 0..N event-loop turns. */
  maxInterleaveYields: number;
  /** Assumed object-store round trip, used only for the labelled projection. */
  roundTripMs: number;
  /**
   * "quiesced": the reconciler never overlaps an in-flight commitGrant/abortGrant (see README,
   * finding F2). "concurrent": no exclusion, as src alone allows; only for demonstrating F2.
   */
  reconcileMode: "quiesced" | "concurrent";
  /**
   * true: duplicate submissions of one op id share a single proposeGrant, the way a caller with
   * an idempotency table would (see README, finding F1). false: they race inside the ledger.
   */
  singleFlightPropose: boolean;
  /**
   * false (default): a takeover runs with Witness B healthy and faults suppressed (see README,
   * finding F4). true: faults stay on during takeovers, and the run forces one: the first
   * publication dies holding the lease and the first takeover loses its EPOCH_INCREMENT witness
   * write. The forced faults are only deterministic with concurrency 1.
   */
  takeoverWitnessFaults: boolean;
}

export const DEFAULT_LOAD_CONFIG: LoadConfig = {
  customers: 1000,
  seed: 20270214,
  concurrency: 8,
  withdrawalRate: 0.08,
  deletionRate: 0.04,
  duplicateSubmitRate: 0.1,
  witnessFaultRate: 0.02,
  reinstateAbortRate: 0.25,
  reinstateLegitRate: 0.25,
  reinstateStaleRate: 0.15,
  commitAbortRaceRate: 0.1,
  publications: 6,
  raceWithdrawRate: 0.34,
  lateEditionWithdrawalRate: 0.25,
  reconcileEvery: 250,
  checkpointEvery: 400,
  sampleEvery: 200,
  entitlementCheckRate: 0.1,
  batchSize: 50,
  vendorTimeoutRate: 0.05,
  vendorRejectRate: 0.03,
  maxAppendRetries: 8,
  callerMaxRetries: 40,
  maxInterleaveYields: 3,
  roundTripMs: 20,
  reconcileMode: "quiesced",
  singleFlightPropose: false,
  takeoverWitnessFaults: false,
};

export type OpClass =
  | "print_submit"
  | "restriction"
  | "grant"
  | "entitlement_check"
  | "publication"
  | "reconcile"
  | "checkpoint"
  | "sample_check"
  | "takeover";

/** Operation classes a customer or operator waits on. The p95 budget applies to these. */
export const CUSTOMER_FACING_CLASSES: OpClass[] = [
  "print_submit",
  "restriction",
  "grant",
  "entitlement_check",
  "publication",
];

const ALL_CLASSES: OpClass[] = [...CUSTOMER_FACING_CLASSES, "reconcile", "checkpoint", "sample_check", "takeover"];

export interface Distribution {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export interface ScalingRow {
  opClass: OpClass;
  /** Log A length the samples were taken around (within 10 percent). */
  logLength: number;
  samples: number;
  medianRoundTrips: number;
  maxRoundTrips: number;
  /** In-memory wall clock under the configured concurrency. Not a provider latency. */
  medianMs: number;
}

export interface InvariantResult {
  ok: boolean;
  checked: number;
  violations: number;
}

export type InvariantName =
  | "duplicateWalCommits"
  | "orphanedDecisions"
  | "withdrawalResurrections"
  | "chainAndWitness"
  | "vendorExactlyOnce"
  | "acknowledgedWritesPresent"
  | "ackConsistency"
  | "restrictionsFinalized"
  | "callerRecoverable";

export const SIMULATED_LABEL =
  "SIMULATED synthetic run; not evidence that the launch load target is met";

export interface LoadReport {
  harness: "rapt-load";
  label: string;
  /** Which StoreFactory backed the run. "in-memory" unless a caller supplied another. */
  stores: string;
  ok: boolean;
  seed: number;
  config: LoadConfig;
  runtimeMs: number;
  /**
   * Deterministic digest of the run's counts and acknowledged-operation history. Same seed and
   * config must give the same value.
   */
  fingerprint: string;
  /** Digest of every acknowledged operation, in the order callers were told. */
  ackDigest: string;
  ackCount: number;
  counts: Record<string, number>;
  ledger: {
    entries: number;
    proposals: number;
    commits: number;
    aborts: number;
    restrictions: number;
    decisions: number;
    finalEpoch: number;
    witnessSeq: number;
    restoredStateMatches: boolean;
  };
  contention: Record<string, number>;
  /** In-memory wall clock per operation class, milliseconds. */
  latencyMs: Partial<Record<OpClass, Distribution>>;
  /** Object-store, witness and vendor round trips per operation, per class. */
  roundTrips: Partial<Record<OpClass, Distribution>>;
  projection: {
    label: string;
    roundTripMs: number;
    p95Ms: Partial<Record<OpClass, number>>;
    maxMs: Partial<Record<OpClass, number>>;
  };
  scaling: ScalingRow[];
  /** Every reconciler run (first 40): Log A length when it started, round trips and in-memory ms. */
  reconcileRuns: Array<{ logLength: number; roundTrips: number; ms: number }>;
  invariants: Record<InvariantName, InvariantResult>;
  violations: string[];
  violationCount: number;
}

// ---------------------------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------------------------

export type LedgerErrorKind =
  | "append_contention"
  | "duplicate_propose"
  | "decision_conflict"
  | "payload_conflict"
  | "witness_regression"
  // A check inside src failed before any store call: stale epoch, duplicate or mismatched PROPOSE.
  | "ledger_precondition"
  | "other_precondition"
  | "other";


/** Which provider call raised a 412. Recorded by the store wrappers, never read from text. */
interface FailureContext {
  store: "logA" | "witness";
  op: "putIfAbsent" | "putIfMatch" | "deleteIfMatch" | "commitHead";
  key: string;
}

const failureContexts = new WeakMap<object, FailureContext>();

async function recordingFailure<T>(context: FailureContext, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof PreconditionFailedError) failureContexts.set(err, context);
    throw err;
  }
}

/**
 * src throws PreconditionFailedError for both retryable sequence contention and for semantic
 * conflicts. The store call that raised it tells them apart, whatever the provider's message
 * says. A 412 that no store call raised is one of the ledger's own precondition checks. Only
 * "append_contention" is safe to retry blindly.
 */
export function classifyLedgerError(err: unknown): LedgerErrorKind {
  if (!(err instanceof PreconditionFailedError)) return "other";
  const context = failureContexts.get(err);
  if (!context) return "ledger_precondition";
  if (context.store === "witness") return "witness_regression";
  if (context.op !== "putIfAbsent") return "other_precondition";
  if (context.key.startsWith("log/seq-")) return "append_contention";
  if (context.key.startsWith("decisions/")) return "decision_conflict";
  if (context.key.startsWith("payloads/")) return "payload_conflict";
  return "other_precondition";
}

/**
 * The sequenced COMMIT of an op, only if Witness B covers it, it agrees with the decision mutex
 * and the chain under the witness head verifies. Anything less returns null.
 */
export async function witnessedCommit(
  ledger: TwoPhaseLedger,
  witness: WitnessStore,
  opId: string,
): Promise<LogAEntry | null> {
  const entry = await ledger.findSequencedDecisionForOp(opId);
  if (!entry || entry.kind !== "COMMIT") return null;
  const decision = await ledger.getDecision(opId);
  if (decision?.record.decision !== "COMMIT" || entry.decision_hash !== decision.hash) return null;
  const head = await witness.getHead();
  if (!head || head.seq < entry.seq) return null;
  await ledger.reconstruct(); // throws unless the chain up to the witness head is intact
  return entry;
}

/**
 * Finish a committed publication on the primary. A durable proposal payload is not enough: with
 * no witnessed COMMIT this does nothing and returns false.
 */
export async function activateIfWitnessedCommit(
  ledger: TwoPhaseLedger,
  witness: WitnessStore,
  primary: Pick<FakePrimaryDb, "activatePointerAndConsumeApproval">,
  opId: string,
): Promise<boolean> {
  if (!(await witnessedCommit(ledger, witness, opId))) return false;
  const payload = await ledger.getProposalPayload(opId);
  if (!payload || typeof payload.approval_id !== "string") return false;
  await primary.activatePointerAndConsumeApproval({
    editionId: String(payload.edition_id),
    bundleSha256: String(payload.bundle_sha256),
    minShellVersion: String(payload.min_shell_version),
    publicationRev: Number(payload.publication_rev),
    releaseEpoch: Number(payload.release_epoch),
    approvalId: payload.approval_id,
  });
  return true;
}

/** Digest of an ordered operation history. */
export function historyDigest(operations: readonly string[]): string {
  return sha256Hex(canonicalJson(operations));
}

/** The run fingerprint. Leaves out wall-clock time and the random bytes of AES payloads. */
export function fingerprintOf(run: Pick<LoadReport, "counts" | "contention" | "ledger" | "ackDigest">): string {
  return sha256Hex(
    canonicalJson({ counts: run.counts, contention: run.contention, ledger: run.ledger, ackDigest: run.ackDigest }),
  );
}

// ---------------------------------------------------------------------------------------------
// Small building blocks
// ---------------------------------------------------------------------------------------------

const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

async function turns(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await turn();
}

function errorText(err: unknown): string {
  const e = err as { name?: string; message?: string };
  return `${e?.name ?? "Error"}: ${String(e?.message ?? err).slice(0, 160)}`;
}

interface OpContext {
  trips: number;
  parent: OpContext | undefined;
}

/** Attributes every provider round trip to the operation(s) in whose async context it ran. */
class TripMeter {
  readonly als = new AsyncLocalStorage<OpContext>();
  /** Log A entries appended so far (tracked on successful conditional puts, so reading it is free). */
  logLength = 0;
  total = 0;

  bump(): void {
    this.total += 1;
    for (let c = this.als.getStore(); c; c = c.parent) c.trips += 1;
  }
}

class CountingStore implements ConditionalObjectStore {
  constructor(
    private readonly inner: ConditionalObjectStore,
    private readonly meter: TripMeter,
  ) {
    keepCapabilities(this, inner, (_name, _args, call) => {
      meter.bump();
      return call();
    });
  }

  get(key: string): Promise<StoredObject | null> {
    this.meter.bump();
    return this.inner.get(key);
  }

  list(prefix: string): Promise<string[]> {
    this.meter.bump();
    return this.inner.list(prefix);
  }

  async putIfAbsent(key: string, body: string): Promise<StoredObject> {
    this.meter.bump();
    const stored = await recordingFailure({ store: "logA", op: "putIfAbsent", key }, () =>
      this.inner.putIfAbsent(key, body),
    );
    if (key.startsWith("log/seq-")) this.meter.logLength += 1;
    return stored;
  }

  putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject> {
    this.meter.bump();
    return recordingFailure({ store: "logA", op: "putIfMatch", key }, () =>
      this.inner.putIfMatch(key, body, expectedEtag),
    );
  }

  deleteIfMatch(key: string, expectedEtag: string): Promise<void> {
    this.meter.bump();
    return recordingFailure({ store: "logA", op: "deleteIfMatch", key }, () =>
      this.inner.deleteIfMatch(key, expectedEtag),
    );
  }
}

class CountingWitness implements WitnessStore {
  constructor(
    private readonly inner: WitnessStore,
    private readonly meter: TripMeter,
  ) {
    keepCapabilities(this, inner, (name, _args, call) => {
      // The version cache methods are in memory: no round trip.
      if (name.endsWith("Versions")) return call();
      meter.bump();
      if (name !== "commitBatch") return call();
      return recordingFailure({ store: "witness", op: "commitHead", key: "head" }, async () => call());
    });
  }

  getHead(): Promise<WitnessHead | null> {
    this.meter.bump();
    return this.inner.getHead();
  }

  commitHead(head: WitnessHead): Promise<WitnessHead> {
    this.meter.bump();
    return recordingFailure({ store: "witness", op: "commitHead", key: "head" }, () => this.inner.commitHead(head));
  }
}

/** Reader/writer gate with writer preference. Not re-entrant. */
class RwGate {
  private readers = 0;
  private writer = false;
  private readonly waitingReaders: Array<() => void> = [];
  private readonly waitingWriters: Array<() => void> = [];

  private pump(): void {
    if (this.writer) return;
    if (this.waitingWriters.length > 0) {
      if (this.readers === 0) {
        this.writer = true;
        this.waitingWriters.shift()!();
      }
      return;
    }
    while (this.waitingReaders.length > 0) {
      this.readers += 1;
      this.waitingReaders.shift()!();
    }
  }

  async shared<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.writer && this.waitingWriters.length === 0) this.readers += 1;
    else await new Promise<void>((resolve) => this.waitingReaders.push(resolve));
    try {
      return await fn();
    } finally {
      this.readers -= 1;
      this.pump();
    }
  }

  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.writer && this.readers === 0) this.writer = true;
    else await new Promise<void>((resolve) => this.waitingWriters.push(resolve));
    try {
      return await fn();
    } finally {
      this.writer = false;
      this.pump();
    }
  }
}

/**
 * Fake print vendor behind ProdigiFulfillmentAdapter's fetchImpl. It honors Idempotency-Key,
 * can reject before accepting (503) and can accept and then fail the response (client timeout).
 */
class FakePrintVendor {
  readonly ordersByReference = new Map<string, string[]>();
  private readonly byIdempotencyKey = new Map<string, { id: string; reference: string }>();
  private readonly timeoutsLeft = new Map<string, number>();
  private readonly rejectsLeft = new Map<string, number>();
  private created = 0;
  timeoutsFired = 0;
  rejectsFired = 0;
  requests = 0;

  constructor(
    private readonly random: () => number,
    private readonly meter: TripMeter,
  ) {}

  script(reference: string, behaviour: { timeoutAfterAccept: boolean; rejectBefore: boolean }): void {
    if (behaviour.timeoutAfterAccept) this.timeoutsLeft.set(reference, 1);
    if (behaviour.rejectBefore) this.rejectsLeft.set(reference, 1);
  }

  private static json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }

  readonly fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    this.requests += 1;
    this.meter.bump();
    await turns(Math.floor(this.random() * 3));
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "POST" && url.pathname.endsWith("/quotes")) {
      return FakePrintVendor.json({
        outcome: "Created",
        quotes: [{ costSummary: { items: { amount: "3.50", currency: "USD" }, shipping: { amount: "1.20", currency: "USD" } } }],
      });
    }

    if (method === "POST" && url.pathname.endsWith("/orders")) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const key = headers["Idempotency-Key"] ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as { merchantReference?: string };
      const reference = body.merchantReference ?? "";
      const rejects = this.rejectsLeft.get(reference) ?? 0;
      if (rejects > 0) {
        this.rejectsLeft.set(reference, rejects - 1);
        this.rejectsFired += 1;
        return FakePrintVendor.json({ error: "unavailable" }, 503);
      }
      let order = key ? this.byIdempotencyKey.get(key) : undefined;
      if (!order) {
        this.created += 1;
        order = { id: `ord_load_${this.created}`, reference };
        if (key) this.byIdempotencyKey.set(key, order);
        const list = this.ordersByReference.get(reference) ?? [];
        list.push(order.id);
        this.ordersByReference.set(reference, list);
      }
      const timeouts = this.timeoutsLeft.get(reference) ?? 0;
      if (timeouts > 0) {
        this.timeoutsLeft.set(reference, timeouts - 1);
        this.timeoutsFired += 1;
        throw new Error("synthetic vendor timeout after accept");
      }
      return FakePrintVendor.json({
        outcome: "Created",
        order: { id: order.id, merchantReference: order.reference, status: { stage: "InProgress" } },
      });
    }

    if (method === "GET" && url.pathname.endsWith("/orders")) {
      const reference = url.searchParams.get("merchantReferences") ?? "";
      const ids = this.ordersByReference.get(reference) ?? [];
      return FakePrintVendor.json({
        outcome: "Ok",
        orders: ids.map((id) => ({ id, merchantReference: reference, status: { stage: "InProgress" } })),
      });
    }

    return FakePrintVendor.json({ error: "not found" }, 404);
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------------------------
// Expected model (independent of the ledger: it only records what callers were told)
// ---------------------------------------------------------------------------------------------

interface EditionModel {
  editionId: string;
  /** live: LIVE_VERIFIED (or the bootstrap grant) was acknowledged. */
  status: "pending" | "live" | "indeterminate" | "rejected";
  withdrawRequested: boolean;
  withdrawAcked: boolean;
  version: number;
}

interface CopyModel {
  index: number;
  copyId: string;
  orderId: string;
  editionId: string;
  credentialHash: string;
  mappingAcked: boolean;
  /** blocked: a WITHDRAW_COPY was acknowledged and no legitimate reinstatement was. */
  state: "unmapped" | "live" | "transition" | "blocked";
  deleteRequested: boolean;
  deleteAcked: boolean;
  version: number;
}

type WithdrawKind = "plain" | "abort" | "legit" | "stale" | "race";

interface CustomerPlan {
  index: number;
  dupPrint: boolean;
  grantCallers: number;
  check: boolean;
  editionPick: number;
  withdraw: WithdrawKind | null;
  dupWithdraw: boolean;
  del: boolean;
  followDelay: number;
  postCheck: boolean;
  vendorTimeout: boolean;
  vendorReject: boolean;
}

interface PublicationPlan {
  k: number;
  position: number;
  race: boolean;
  /** Event-loop turns the racing withdrawal waits, so it lands in different publication phases. */
  raceDelay: number;
  late: boolean;
}

interface OpSample {
  ms: number[];
  trips: number[];
  logLength: number[];
}

const SCALING_TARGETS = [250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 64000];
const SCALING_CLASSES: OpClass[] = ["restriction", "grant", "entitlement_check", "reconcile", "publication"];
const EVERGREEN_EDITION = "edition-load-evergreen";
const SHELL_VERSION = "1.0.0";
const MAX_REPORTED_VIOLATIONS = 100;

function distribution(values: number[]): Distribution {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    count: sorted.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    p99: round(at(0.99)),
    max: round(sorted[sorted.length - 1]!),
    mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

// ---------------------------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------------------------

class LoadRun {
  private readonly cfg: LoadConfig;
  private readonly world: ChaosWorld;
  private readonly meter = new TripMeter();
  private readonly ledger: TwoPhaseLedger;
  private readonly coordinator: SerializedShellCoordinator;
  private readonly witness: WitnessStore;
  private readonly primaryHook: PrimaryDurableHook;
  private readonly vendor: FakePrintVendor;
  private readonly adapter: ProdigiFulfillmentAdapter;

  private readonly jitterRandom: () => number;
  private readonly faultRandom: () => number;

  /** Shared by every ledger writer; exclusive for a shell takeover. */
  private readonly quiesce = new RwGate();
  /** Shared by commit/abort/checkpoint/publication; exclusive for the reconciler. */
  private readonly commitGate = new RwGate();

  private epoch = 1;
  private faultsEnabled = true;
  private suppressFaults = 0;
  private shellStuck = false;
  private publicationChain: Promise<void> = Promise.resolve();
  private queuedReconcile: Promise<void> | null = null;

  private readonly editions = new Map<string, EditionModel>();
  private readonly copies: CopyModel[] = [];
  private readonly ackedBatches = new Set<string>();
  private readonly acks = new Map<string, "COMMIT" | "ABORT">();
  private readonly proposeFlights = new Map<string, Promise<LogAEntry>>();
  /** Every acknowledged operation, in the order callers were told. */
  private readonly history: string[] = [];
  /** `<op type>:<seq>` of every restriction the primary finalized. */
  private readonly finalized = new Set<string>();
  private readonly ackedRestrictions: Array<{ opId: string; opType: RestrictingOpType; seq: number }> = [];
  private loseEpochWitness: boolean;

  private readonly samples = new Map<OpClass, OpSample>();
  private readonly violations = new Set<string>();
  private readonly invariantTally: Record<InvariantName, { checked: number; violations: number }> = {
    duplicateWalCommits: { checked: 0, violations: 0 },
    orphanedDecisions: { checked: 0, violations: 0 },
    withdrawalResurrections: { checked: 0, violations: 0 },
    chainAndWitness: { checked: 0, violations: 0 },
    vendorExactlyOnce: { checked: 0, violations: 0 },
    acknowledgedWritesPresent: { checked: 0, violations: 0 },
    ackConsistency: { checked: 0, violations: 0 },
    restrictionsFinalized: { checked: 0, violations: 0 },
    callerRecoverable: { checked: 0, violations: 0 },
  };

  private readonly counts: Record<string, number> = {
    customers: 0,
    journeysCompleted: 0,
    printOrders: 0,
    printDuplicateSubmits: 0,
    grantsCommitted: 0,
    grantsAborted: 0,
    grantDuplicateSubmits: 0,
    restrictionsAcked: 0,
    restrictionsFinalizedByCaller: 0,
    restrictionDuplicateSubmits: 0,
    copyWithdrawals: 0,
    orderDeletions: 0,
    editionWithdrawals: 0,
    reinstateLegit: 0,
    reinstateAborted: 0,
    reinstateStale: 0,
    reinstateCommitAbortRaces: 0,
    batchesMinted: 0,
    entitlementChecks: 0,
    publicationsAttempted: 0,
    publicationsLiveVerified: 0,
    publicationsRejected: 0,
    publicationsEmergencyRolledBack: 0,
    publicationsSkipped: 0,
    takeoverBlockedPendingPrimary: 0,
    takeoverActivations: 0,
    reconcileRuns: 0,
    reconcileDrivenCommits: 0,
    reconcileDrivenAborts: 0,
    checkpointsWritten: 0,
    checkpointsFailed: 0,
    samplePoints: 0,
    blockedAtEnd: 0,
    playableAtEnd: 0,
  };

  private readonly contention: Record<string, number> = {
    callerRetries: 0,
    appendContentionExhausted: 0,
    witnessFaultsInjected: 0,
    witnessRetries: 0,
    witnessRegressionsSeen: 0,
    unwitnessedRestrictions: 0,
    unwitnessedCommits: 0,
    proposeRecoveredAfterThrow: 0,
    decisionConflictsResolved: 0,
    orphansDrivenByCaller: 0,
    callerRequestedReconciles: 0,
    reconcileErrors: 0,
    printRetries: 0,
    unrecoverable: 0,
  };

  constructor(
    config: LoadConfig,
    private readonly stores: StoreFactory,
  ) {
    this.cfg = config;
    this.loseEpochWitness = config.takeoverWitnessFaults;
    this.world = makeWorld({
      stores,
      store: { interleave: { random: seededRandom(config.seed + 1), maxYields: config.maxInterleaveYields } },
      // A fixture key derived from a public label. It protects nothing; it only makes the harness
      // use the production payload cipher (random IV per blob) rather than the plaintext test one.
      cipher: new AesGcmPayloadCipher(createHash("sha256").update("rapt-load-harness-fixture").digest(), "staging"),
      maxAppendRetries: config.maxAppendRetries,
    });
    this.jitterRandom = seededRandom(config.seed + 2);
    this.faultRandom = seededRandom(config.seed + 3);
    const store = new CountingStore(this.world.logA, this.meter);
    this.witness = new CountingWitness(this.world.witness, this.meter);
    this.primaryHook = {
      markPendingDurable: async (opType, payload) => {
        if (opType === "EPOCH_INCREMENT" && this.loseEpochWitness) {
          this.loseEpochWitness = false;
          this.world.witness.failNextCommits(1);
        }
        await this.world.primary.markPendingDurable(opType, payload);
      },
      finalizeRestriction: async (opType, payload, seq) => {
        await this.world.primary.finalizeRestriction(opType, payload, seq);
        this.finalized.add(`${opType}:${seq}`);
      },
    };
    this.ledger = new TwoPhaseLedger(store, this.witness, {
      now: this.world.clock.now,
      primaryHook: this.primaryHook,
      maxAppendRetries: config.maxAppendRetries,
      cipher: this.world.cipher,
    });
    this.coordinator = new SerializedShellCoordinator(
      PROJECT_ID,
      this.world.vercel,
      store,
      this.ledger,
      this.world.clock.now,
    );
    this.vendor = new FakePrintVendor(seededRandom(config.seed + 4), this.meter);
    this.adapter = new ProdigiFulfillmentAdapter({
      apiKey: "synthetic-fixture-label",
      baseUrl: "https://api.sandbox.prodigi.com/v4.0", // stubbed: nothing leaves the process
      fetchImpl: this.vendor.fetchImpl,
    });
    for (const cls of ALL_CLASSES) this.samples.set(cls, { ms: [], trips: [], logLength: [] });
  }

  // ---- bookkeeping ----

  private violation(invariant: InvariantName, message: string): void {
    const text = `${invariant}: ${message}`;
    if (this.violations.has(text)) return;
    this.violations.add(text);
    this.invariantTally[invariant].violations += 1;
  }

  private checked(invariant: InvariantName, n = 1): void {
    this.invariantTally[invariant].checked += n;
  }

  private async measure<T>(cls: OpClass, fn: () => Promise<T>): Promise<T> {
    const ctx: OpContext = { trips: 0, parent: this.meter.als.getStore() };
    const logLength = this.meter.logLength;
    const started = performance.now();
    try {
      return await this.meter.als.run(ctx, fn);
    } finally {
      const s = this.samples.get(cls)!;
      s.ms.push(performance.now() - started);
      s.trips.push(ctx.trips);
      s.logLength.push(logLength);
    }
  }

  private async backoff(attempt: number): Promise<void> {
    const ceiling = Math.min(2 ** Math.min(attempt, 6), 64);
    await turns(1 + Math.floor(this.jitterRandom() * ceiling));
  }

  private maybeArmWitnessFault(): void {
    if (!this.faultsEnabled || this.suppressFaults > 0 || this.cfg.witnessFaultRate <= 0) return;
    if (this.faultRandom() >= this.cfg.witnessFaultRate) return;
    this.contention.witnessFaultsInjected! += 1;
    if (this.faultRandom() < 0.5) this.world.witness.failNextCommits(1);
    else this.world.witness.failNextCommitsAfterApply(1);
  }

  private unrecoverable(what: string): Error {
    this.contention.unrecoverable! += 1;
    this.violation("callerRecoverable", what);
    return new Error(`unrecoverable: ${what}`);
  }

  private writeGated<T>(fn: () => Promise<T>): Promise<T> {
    return this.quiesce.shared(fn);
  }

  private decisionGated<T>(fn: () => Promise<T>): Promise<T> {
    return this.quiesce.shared(() => this.commitGate.shared(fn));
  }

  // ---- caller-side wrappers, written the way a careful production caller would ----

  /** Make sure an entry is covered by Witness B. A regression 412 means the head is already past it. */
  private async ensureWitnessed(entry: LogAEntry): Promise<void> {
    for (let attempt = 0; attempt < this.cfg.callerMaxRetries; attempt++) {
      try {
        await this.ledger.witnessEntry(entry);
        return;
      } catch (err) {
        if (classifyLedgerError(err) === "witness_regression") {
          this.contention.witnessRegressionsSeen! += 1;
          return;
        }
        this.contention.witnessRetries! += 1;
        await this.backoff(attempt);
      }
    }
    throw this.unrecoverable(`Witness B never accepted seq ${entry.seq} within the retry budget`);
  }

  /** Class 1 restriction with bounded retry on append contention. Resolves once acknowledged. */
  private async restrict(opType: RestrictingOpType, payload: Record<string, unknown>, opId: string): Promise<void> {
    for (let attempt = 0; attempt < this.cfg.callerMaxRetries; attempt++) {
      try {
        this.maybeArmWitnessFault();
        const res = await this.writeGated(() =>
          this.ledger.recordRestriction({ epoch: this.epoch, op_id: opId, op_type: opType, payload }),
        );
        if (!res.witnessed) {
          // PENDING_DURABLE -> Log A -> Witness B -> finalize, and only then acknowledge.
          this.contention.unwitnessedRestrictions! += 1;
          await this.ensureWitnessed(res.entry);
          await this.primaryHook.finalizeRestriction(opType, payload, res.entry.seq);
          this.counts.restrictionsFinalizedByCaller! += 1;
        }
        this.counts.restrictionsAcked! += 1;
        this.ackedRestrictions.push({ opId, opType, seq: res.entry.seq });
        this.history.push(`restriction:${opType}:${opId}:${res.entry.seq}`);
        return;
      } catch (err) {
        // recordRestriction only throws before the entry exists, so a contention retry is clean.
        if (classifyLedgerError(err) !== "append_contention") throw err;
        this.contention.appendContentionExhausted! += 1;
        this.contention.callerRetries! += 1;
        await this.backoff(attempt);
      }
    }
    throw this.unrecoverable(`restriction ${opId} exhausted the caller retry budget`);
  }

  private async proposeOnce(
    opId: string,
    opType: GrantingOpType,
    payload: Record<string, unknown>,
  ): Promise<LogAEntry> {
    for (let attempt = 0; attempt < this.cfg.callerMaxRetries; attempt++) {
      try {
        this.maybeArmWitnessFault();
        const res = await this.writeGated(() =>
          this.ledger.proposeGrant({ epoch: this.epoch, op_id: opId, op_type: opType, payload }),
        );
        return res.entry;
      } catch (err) {
        // proposeGrant can throw after the PROPOSE is durable (Witness B failed or was already
        // ahead). The only way to tell is to look for the proposal.
        const found = await this.ledger.findProposalForOp(opId);
        if (found) {
          this.contention.proposeRecoveredAfterThrow! += 1;
          // PR #4 refuses to COMMIT a proposal that Witness B does not hold yet.
          await this.ensureWitnessed(found);
          return found;
        }
        const kind = classifyLedgerError(err);
        if (kind === "append_contention") this.contention.appendContentionExhausted! += 1;
        else if (kind !== "other") throw this.unrecoverable(`proposeGrant ${opId}: ${errorText(err)}`);
        this.contention.callerRetries! += 1;
        await this.backoff(attempt);
      }
    }
    throw this.unrecoverable(`proposeGrant ${opId} exhausted the caller retry budget`);
  }

  /**
   * Propose with single flight per op id (the caller's idempotency table). Without it, two
   * concurrent proposeGrant calls for one op id both append a PROPOSE (finding F1).
   */
  private propose(opId: string, opType: GrantingOpType, payload: Record<string, unknown>): Promise<LogAEntry> {
    if (!this.cfg.singleFlightPropose) return this.proposeOnce(opId, opType, payload);
    const existing = this.proposeFlights.get(opId);
    if (existing) return existing;
    const flight = this.proposeOnce(opId, opType, payload);
    this.proposeFlights.set(opId, flight);
    return flight;
  }

  private ack(opId: string, decision: "COMMIT" | "ABORT"): "COMMIT" | "ABORT" {
    this.checked("ackConsistency");
    this.history.push(`decision:${opId}:${decision}`);
    const prior = this.acks.get(opId);
    if (prior && prior !== decision) {
      this.violation("ackConsistency", `op ${opId} acknowledged as both ${prior} and ${decision}`);
    }
    if (!prior) {
      this.acks.set(opId, decision);
      if (decision === "COMMIT") this.counts.grantsCommitted! += 1;
      else this.counts.grantsAborted! += 1;
    }
    return decision;
  }

  /**
   * After commitGrant/abortGrant failed: read the decision mutex and follow it. Returns null
   * when no decision exists (the call failed before the mutex, so a retry is safe).
   */
  private async resolveDecision(opId: string, ownAppendFailed: boolean): Promise<"COMMIT" | "ABORT" | null> {
    const dec = await this.ledger.getDecision(opId);
    if (!dec) return null;
    let drive = ownAppendFailed;
    for (let poll = 0; poll < 12; poll++) {
      if (drive) {
        this.contention.orphansDrivenByCaller! += 1;
        await this.requestReconcile(true);
      }
      const sequenced = await this.ledger.findSequencedDecisionForOp(opId);
      if (sequenced) {
        await this.ensureWitnessed(sequenced);
        if (!ownAppendFailed) this.contention.decisionConflictsResolved! += 1;
        return dec.record.decision;
      }
      // Someone else holds the decision and may still be appending. Wait briefly, then drive.
      if (poll >= 2) drive = true;
      else await turns(20 * (poll + 1));
    }
    throw this.unrecoverable(`decision ${opId} has no sequenced entry even after reconcile`);
  }

  /** Phase 2. Returns the decision that actually won, which may differ from the one asked for. */
  private async decide(opId: string, want: "COMMIT" | "ABORT", refSeq: number): Promise<"COMMIT" | "ABORT"> {
    for (let attempt = 0; attempt < this.cfg.callerMaxRetries; attempt++) {
      try {
        this.maybeArmWitnessFault();
        if (want === "COMMIT") {
          const res = await this.decisionGated(() =>
            this.ledger.commitGrant({ epoch: this.epoch, op_id: opId, ref_seq: refSeq }),
          );
          if (!res.witnessed) {
            this.contention.unwitnessedCommits! += 1;
            await this.ensureWitnessed(res.entry);
          }
        } else {
          await this.decisionGated(() => this.ledger.abortGrant({ epoch: this.epoch, op_id: opId, ref_seq: refSeq }));
        }
        return this.ack(opId, want);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("unrecoverable:")) throw err;
        const kind = classifyLedgerError(err);
        if (kind === "append_contention") this.contention.appendContentionExhausted! += 1;
        // Never retry blindly: the mutex may already be written. Read it and follow it.
        const resolved = await this.resolveDecision(opId, kind === "append_contention");
        if (resolved) return this.ack(opId, resolved);
        if (kind === "ledger_precondition") throw this.unrecoverable(`${want} ${opId}: ${errorText(err)}`);
        this.contention.callerRetries! += 1;
        await this.backoff(attempt);
      }
    }
    throw this.unrecoverable(`${want} ${opId} exhausted the caller retry budget`);
  }

  private async grantOp(
    opId: string,
    opType: GrantingOpType,
    payload: Record<string, unknown>,
    want: "COMMIT" | "ABORT",
  ): Promise<"COMMIT" | "ABORT"> {
    const proposal = await this.propose(opId, opType, payload);
    return this.decide(opId, want, proposal.seq);
  }

  // ---- background jobs ----

  /**
   * Run the reconciler. At most one run is queued behind the running one. In "quiesced" mode it
   * holds the decision gate exclusively, so no commitGrant/abortGrant is between its mutex write
   * and its append while the reconciler scans decisions/ (finding F2).
   */
  private requestReconcile(fromCaller: boolean): Promise<void> {
    if (fromCaller) this.contention.callerRequestedReconciles! += 1;
    if (this.queuedReconcile) return this.queuedReconcile;
    const body = async (): Promise<void> => {
      this.queuedReconcile = null;
      for (let attempt = 0; attempt < this.cfg.callerMaxRetries; attempt++) {
        try {
          const res = await this.measure("reconcile", () => this.ledger.reconcilePendingDecisions(this.epoch));
          this.counts.reconcileRuns! += 1;
          this.counts.reconcileDrivenCommits! += res.drivenCommits.length;
          this.counts.reconcileDrivenAborts! += res.drivenAborts.length;
          return;
        } catch {
          // The reconciler throws on a Witness B fault and also when live traffic moved the
          // witness head past the entry it just appended. Both are transient: run it again.
          this.contention.reconcileErrors! += 1;
          await this.backoff(attempt);
        }
      }
      throw this.unrecoverable("reconcilePendingDecisions never completed within the retry budget");
    };
    // Yield once first, so `body` (which clears the queue slot) can only start after the slot is set.
    const run = turn().then(() => (this.cfg.reconcileMode === "quiesced" ? this.commitGate.exclusive(body) : body()));
    this.queuedReconcile = run;
    return run;
  }

  private async checkpoint(n: number): Promise<void> {
    const opId = `checkpoint-load-${n}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this.maybeArmWitnessFault();
        await this.measure("checkpoint", () =>
          this.decisionGated(() => this.ledger.writeBaselineCheckpoint(this.epoch, opId)),
        );
        this.ack(opId, "COMMIT");
        this.counts.checkpointsWritten! += 1;
        return;
      } catch {
        // writeBaselineCheckpoint has no resume path of its own. If its PROPOSE is durable,
        // finish it through the generic two-phase calls; otherwise start over.
        const proposal = await this.ledger.findProposalForOp(opId);
        if (proposal) {
          const decision = await this.decide(opId, "COMMIT", proposal.seq);
          if (decision === "COMMIT") this.counts.checkpointsWritten! += 1;
          return;
        }
        await this.backoff(attempt);
      }
    }
    this.counts.checkpointsFailed! += 1;
  }

  // ---- model helpers ----

  private edition(editionId: string): EditionModel {
    return this.editions.get(editionId)!;
  }

  private mustBlock(copy: CopyModel): boolean {
    return copy.state === "blocked" || copy.deleteAcked || this.edition(copy.editionId).withdrawAcked;
  }

  private expectPlayable(copy: CopyModel): boolean {
    const ed = this.edition(copy.editionId);
    return (
      copy.mappingAcked &&
      copy.state === "live" &&
      !copy.deleteRequested &&
      ed.status === "live" &&
      !ed.withdrawRequested
    );
  }

  private stamp(copy: CopyModel): string {
    return `${copy.version}:${this.edition(copy.editionId).version}`;
  }

  private setCopyState(copy: CopyModel, state: CopyModel["state"]): void {
    copy.state = state;
    copy.version += 1;
  }

  /** The tuple a mapping was acknowledged with. */
  private tupleOf(copy: CopyModel): Record<"copy_id" | "order_id" | "edition_id" | "batch_id", string> {
    return {
      copy_id: copy.copyId,
      order_id: copy.orderId,
      edition_id: copy.editionId,
      batch_id: `batch-load-${Math.floor(copy.index / this.cfg.batchSize)}`,
    };
  }

  /**
   * What a card scan resolves to: only the credential hash is known, and the copy, order and edition
   * come from the reconstructed state. An unmapped credential resolves to nothing and is refused.
   */
  private scanOf(state: ReconstructedLedgerState, copy: CopyModel): { editionId: string; copyId: string; orderId: string } {
    const mapping = state.credentialMappings.get(copy.credentialHash);
    return {
      editionId: String(mapping?.edition_id ?? ""),
      copyId: String(mapping?.copy_id ?? ""),
      orderId: String(mapping?.order_id ?? ""),
    };
  }

  /** Compare one copy's expected state with a reconstruction. `stable` gates the liveness side. */
  private checkCopyAgainst(state: ReconstructedLedgerState, copy: CopyModel, where: string): void {
    const play = resolvePlay(state, this.scanOf(state, copy));
    if (this.mustBlock(copy)) {
      this.checked("withdrawalResurrections");
      if (play.allowed) {
        this.violation("withdrawalResurrections", `${copy.copyId} is playable ${where} after an acknowledged restriction`);
      }
    }
    if (copy.mappingAcked) {
      this.checked("acknowledgedWritesPresent");
      const mapping = state.credentialMappings.get(copy.credentialHash);
      const wrong = Object.entries(this.tupleOf(copy)).filter(([field, value]) => mapping?.[field] !== value);
      if (wrong.length > 0) {
        const fields = wrong.map(([field]) => field).join(", ");
        this.violation("acknowledgedWritesPresent", `credential mapping of ${copy.copyId} wrong ${where}: ${fields}`);
      }
    }
    if (this.expectPlayable(copy)) {
      this.checked("acknowledgedWritesPresent");
      if (!play.allowed) {
        this.violation(
          "acknowledgedWritesPresent",
          `${copy.copyId} should be playable ${where} but is ${play.reason}`,
        );
      }
    }
  }

  private checkAuditStructure(audit: LedgerAudit): void {
    this.checked("duplicateWalCommits");
    for (const id of audit.duplicateCommits) this.violation("duplicateWalCommits", `duplicate COMMIT for ${id}`);
    for (const id of audit.duplicateDecisions) {
      this.violation("duplicateWalCommits", `more than one sequenced decision for ${id}`);
    }
    for (const id of audit.duplicateProposals) this.violation("duplicateWalCommits", `duplicate PROPOSE for ${id}`);
    this.checked("chainAndWitness");
    for (const v of audit.chainViolations) this.violation("chainAndWitness", v);
    for (const id of audit.mutexMismatches) this.violation("chainAndWitness", `decision mutex mismatch for ${id}`);
  }

  /** Invariant check against live traffic. Only items that stayed unchanged during the read count. */
  private async samplePoint(): Promise<void> {
    // Head first: the log read afterwards can only be at or ahead of it.
    const head = await this.world.witness.peekHead();
    this.checkAuditStructure(await auditLedger(this.world.logA, head));
    const stamps = this.copies.map((c) => (c ? this.stamp(c) : ""));
    const batches = [...this.ackedBatches];
    let state: ReconstructedLedgerState;
    try {
      state = await this.measure("sample_check", () => this.ledger.reconstruct());
    } catch (err) {
      this.violation("chainAndWitness", `reconstruct failed closed under load: ${errorText(err)}`);
      return;
    }
    for (const copy of this.copies) {
      if (!copy || stamps[copy.index] !== this.stamp(copy)) continue;
      this.checkCopyAgainst(state, copy, "at a sample point");
    }
    for (const b of batches) {
      this.checked("acknowledgedWritesPresent");
      if (!state.batches.has(b)) this.violation("acknowledgedWritesPresent", `batch ${b} missing at a sample point`);
    }
    this.counts.samplePoints! += 1;
  }

  /** Reconstruct and resolve one scan, as a play request that bypasses the edge manifest would. */
  private async entitlementCheck(copy: CopyModel): Promise<void> {
    const before = this.stamp(copy);
    this.counts.entitlementChecks! += 1;
    let state: ReconstructedLedgerState;
    try {
      state = await this.measure("entitlement_check", async () => {
        const s = await this.ledger.reconstruct();
        resolvePlay(s, this.scanOf(s, copy));
        return s;
      });
    } catch (err) {
      this.violation("chainAndWitness", `reconstruct failed closed under load: ${errorText(err)}`);
      return;
    }
    if (before === this.stamp(copy)) this.checkCopyAgainst(state, copy, "at an entitlement check");
  }

  // ---- journeys ----

  private async printOrder(copy: CopyModel, plan: CustomerPlan): Promise<void> {
    const job = makePrintJob({ client_order_id: copy.orderId, edition_id: copy.editionId });
    const idempotencyKey = `idem-${copy.orderId}`;
    this.vendor.script(copy.orderId, { timeoutAfterAccept: plan.vendorTimeout, rejectBefore: plan.vendorReject });
    const submit = async (): Promise<PrintOrderResult> => {
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          return await this.adapter.submit(job, idempotencyKey);
        } catch {
          this.contention.printRetries! += 1;
          const found = await this.adapter.lookup(copy.orderId).catch(() => null);
          if (found) return found;
          await this.backoff(attempt);
        }
      }
      throw this.unrecoverable(`print submit for ${copy.orderId} never succeeded`);
    };
    await this.measure("print_submit", async () => {
      const quote = await this.adapter.quote(job);
      if (quote.unitCostCents <= 0) throw new Error("synthetic quote invalid");
      const callers = plan.dupPrint ? 2 : 1;
      if (plan.dupPrint) this.counts.printDuplicateSubmits! += 1;
      const results = await Promise.all(Array.from({ length: callers }, () => submit()));
      const ids = new Set(results.map((r) => r.vendorOrderId));
      this.checked("vendorExactlyOnce");
      if (ids.size !== 1) {
        this.violation("vendorExactlyOnce", `${copy.orderId} got ${ids.size} vendor order ids across duplicate submits`);
      }
    });
    this.counts.printOrders! += 1;
    this.history.push(`print:${copy.orderId}:${(this.vendor.ordersByReference.get(copy.orderId) ?? []).join(",")}`);
  }

  private liveEditionIds(): string[] {
    return [...this.editions.values()].filter((e) => e.status === "live").map((e) => e.editionId);
  }

  private async customerJourney(plan: CustomerPlan): Promise<void> {
    const i = plan.index;
    this.world.clock.advance(Math.floor(86_400_000 / this.cfg.customers));
    const live = this.liveEditionIds();
    const editionId = live[Math.floor(plan.editionPick * live.length)] ?? EVERGREEN_EDITION;
    const tag = String(i).padStart(6, "0");
    const copy: CopyModel = {
      index: i,
      copyId: `copy-load-${tag}`,
      orderId: `order-load-${tag}`,
      editionId,
      credentialHash: sha256Hex(`synthetic-credential:${this.cfg.seed}:${i}`),
      mappingAcked: false,
      state: "unmapped",
      deleteRequested: false,
      deleteAcked: false,
      version: 0,
    };
    this.copies[i] = copy;
    this.counts.customers! += 1;

    await this.printOrder(copy, plan);

    const opId = `map-${copy.orderId}`;
    const payload = { credential_hash: copy.credentialHash, ...this.tupleOf(copy) };
    if (plan.grantCallers > 1) this.counts.grantDuplicateSubmits! += 1;
    const decisions = await this.measure("grant", () =>
      Promise.all(
        Array.from({ length: plan.grantCallers }, () => this.grantOp(opId, "CREDENTIAL_MAPPED", payload, "COMMIT")),
      ),
    );
    if (decisions.some((d) => d !== "COMMIT")) {
      this.violation("ackConsistency", `${opId} resolved to ${decisions.join("/")} with no abort ever requested`);
      return;
    }
    copy.mappingAcked = true;
    this.setCopyState(copy, "live");

    if (plan.check) await this.entitlementCheck(copy);
    this.counts.journeysCompleted! += 1;
  }

  private async withdrawCopy(copy: CopyModel, n: number, duplicate: boolean): Promise<void> {
    const opId = `withdraw-${copy.copyId}-${n}`;
    const callers = duplicate ? 2 : 1;
    if (duplicate) this.counts.restrictionDuplicateSubmits! += 1;
    await this.measure("restriction", () =>
      Promise.all(
        Array.from({ length: callers }, () => this.restrict("WITHDRAW_COPY", { copy_id: copy.copyId }, opId)),
      ),
    );
    this.counts.copyWithdrawals! += 1;
  }

  private async followUp(plan: CustomerPlan): Promise<void> {
    const copy = this.copies[plan.index];
    if (!copy || !copy.mappingAcked) return;

    if (plan.withdraw) {
      this.setCopyState(copy, "transition");
      await this.withdrawCopy(copy, 1, plan.dupWithdraw);
      this.setCopyState(copy, "blocked");
      const opId = `reinstate-${copy.copyId}`;
      const payload = { copy_id: copy.copyId, reason: "synthetic" };

      if (plan.withdraw === "abort") {
        // The copy stays "blocked" in the model for the whole attempt: it must never play.
        const d = await this.measure("grant", () => this.grantOp(opId, "REINSTATE_COPY", payload, "ABORT"));
        if (d !== "ABORT") this.violation("ackConsistency", `${opId} committed although only ABORT was requested`);
        this.counts.reinstateAborted! += 1;
      } else if (plan.withdraw === "legit") {
        this.setCopyState(copy, "transition");
        const d = await this.measure("grant", () => this.grantOp(opId, "REINSTATE_COPY", payload, "COMMIT"));
        this.setCopyState(copy, d === "COMMIT" ? "live" : "blocked");
        this.counts.reinstateLegit! += 1;
      } else if (plan.withdraw === "stale") {
        // Proposed, then withdrawn again, then committed: the newer withdrawal must win.
        const proposal = await this.propose(opId, "REINSTATE_COPY", payload);
        await this.withdrawCopy(copy, 2, false);
        await this.decide(opId, "COMMIT", proposal.seq);
        this.counts.reinstateStale! += 1;
      } else if (plan.withdraw === "race") {
        this.setCopyState(copy, "transition");
        const proposal = await this.propose(opId, "REINSTATE_COPY", payload);
        const [a, b] = await Promise.all([
          this.decide(opId, "COMMIT", proposal.seq),
          this.decide(opId, "ABORT", proposal.seq),
        ]);
        if (a !== b) this.violation("ackConsistency", `${opId}: racing callers were told ${a} and ${b}`);
        this.setCopyState(copy, a === "COMMIT" && b === "COMMIT" ? "live" : "blocked");
        this.counts.reinstateCommitAbortRaces! += 1;
      }
    }

    if (plan.del) {
      copy.deleteRequested = true;
      copy.version += 1;
      await this.measure("restriction", () =>
        this.restrict("DELETE_ORDER", { order_id: copy.orderId }, `delete-${copy.orderId}`),
      );
      copy.deleteAcked = true;
      copy.version += 1;
      this.counts.orderDeletions! += 1;
    }

    if (plan.postCheck) await this.entitlementCheck(copy);
  }

  private async mintBatch(n: number): Promise<void> {
    const batchId = `batch-load-${n}`;
    const d = await this.measure("grant", () =>
      this.grantOp(`mint-${batchId}`, "BATCH_MINTED", { batch_id: batchId, size: this.cfg.batchSize }, "COMMIT"),
    );
    if (d === "COMMIT") {
      this.ackedBatches.add(batchId);
      this.counts.batchesMinted! += 1;
    }
  }

  private async withdrawEdition(ed: EditionModel): Promise<void> {
    ed.withdrawRequested = true;
    ed.version += 1;
    await this.measure("restriction", () =>
      this.restrict("WITHDRAW_EDITION", { edition_id: ed.editionId }, `withdraw-${ed.editionId}`),
    );
    ed.withdrawAcked = true;
    ed.version += 1;
    this.counts.editionWithdrawals! += 1;
  }

  /** A publication died holding the shell lease: do what the takeover runbook does. */
  private async takeover(k: number, ed: EditionModel): Promise<void> {
    await this.quiesce.exclusive(() =>
      this.commitGate.exclusive(async () => {
        const healthyWitness = !this.cfg.takeoverWitnessFaults;
        if (healthyWitness) {
          this.suppressFaults += 1;
          this.world.witness.failNextCommits(0);
          this.world.witness.failNextCommitsAfterApply(0);
        }
        let lastError = "";
        try {
          for (let attempt = 0; attempt < 4; attempt++) {
            const held = await this.coordinator.readLease();
            if (!held) return;
            const intent = held.lease.intent;
            const target = intent.action === "PROMOTE" ? intent.prev_deployment_id : intent.target_deployment_id;
            try {
              const res = await this.measure("takeover", () =>
                this.coordinator.recoverOrEmergencyRollback({
                  newHolderId: `takeover-load-${k}-${attempt}`,
                  newTokenId: "takeover",
                  newToken: TOKENS.takeover,
                  rollbackTargetDeploymentId: target,
                  rollbackTargetShellVersion: SHELL_VERSION,
                  primaryDbRecovered: true,
                  primary: this.world.primary,
                  activeEditionMinShellVersions: [SHELL_VERSION],
                  pollIntervalMs: 0,
                  retryBackoffMs: 0,
                }),
              );
              if (res.status === "rolled_back") {
                this.epoch = Math.max(this.epoch, res.newEpoch);
                this.counts.publicationsEmergencyRolledBack! += 1;
                return;
              }
              // A COMMIT decision exists but the primary never activated. Activation needs the
              // sequenced, witnessed COMMIT; witness a lagging one first, then go again.
              this.counts.takeoverBlockedPendingPrimary! += 1;
              const sequenced = await this.ledger.findSequencedDecisionForOp(res.opId);
              if (sequenced) await this.ensureWitnessed(sequenced);
              if (await activateIfWitnessedCommit(this.ledger, this.witness, this.world.primary, res.opId)) {
                this.counts.takeoverActivations! += 1;
              } else {
                lastError = `no witnessed COMMIT for ${res.opId}; primary left inactive`;
              }
            } catch (err) {
              lastError = errorText(err);
              // A failed takeover may still have appended its epoch bump: read the epoch back.
              this.epoch = Math.max(this.epoch, (await this.ledger.reconstruct()).epoch);
            }
          }
          this.shellStuck = true;
          this.violation("callerRecoverable", `shell lease for ${ed.editionId} could not be recovered: ${lastError}`);
        } finally {
          if (healthyWitness) this.suppressFaults -= 1;
        }
      }),
    );
  }

  private publication(plan: PublicationPlan): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.shellStuck) {
        this.counts.publicationsSkipped! += 1;
        return;
      }
      const k = plan.k;
      const editionId = `edition-load-${k}`;
      const ed: EditionModel = {
        editionId,
        status: "pending",
        withdrawRequested: false,
        withdrawAcked: false,
        version: 0,
      };
      this.editions.set(editionId, ed);
      // The synthetic day moves the clock across 24 hours, so approvals are issued at "now".
      const issuedAt = this.world.clock.now().getTime();
      const approval = makeApproval({
        issued_at: new Date(issuedAt).toISOString(),
        expires_at: new Date(issuedAt + 4 * 60 * 60 * 1000).toISOString(),
        approval_id: `appr-load-${k}`,
        edition_id: editionId,
        release_epoch: this.epoch,
        deployment_id: `dpl-load-${k}`,
        receipt_id: `rcpt-load-${k}`,
        nonce: `nonce-load-${k}`,
      });
      this.counts.publicationsAttempted! += 1;
      const racing = plan.race
        ? turns(plan.raceDelay)
            .then(() => this.withdrawEdition(ed))
            .then(() => null)
            .catch((err: unknown) => err)
        : Promise.resolve(null);
      try {
        this.maybeArmWitnessFault();
        if (this.cfg.takeoverWitnessFaults && k === 0) this.world.witness.failNextCommits(1);
        await this.measure("publication", () =>
          this.decisionGated(() =>
            this.coordinator.executeForwardPublication({
              holderId: `release-load-${k}`,
              tokenId: "release",
              token: TOKENS.release,
              opId: `publish-${editionId}`,
              intentId: `intent-load-${k}`,
              approval,
              minShellVersion: SHELL_VERSION,
              publicationRev: k + 1,
              primary: this.world.primary,
              pollIntervalMs: 0,
              retryBackoffMs: 0,
            }),
          ),
        );
        ed.status = "live";
        ed.version += 1;
        this.counts.publicationsLiveVerified! += 1;
      } catch (err) {
        ed.status = err instanceof PublicationRejectedError ? "rejected" : "indeterminate";
        ed.version += 1;
        if (err instanceof PublicationRejectedError) this.counts.publicationsRejected! += 1;
      }
      const raceError = await racing;
      if (raceError) this.violation("callerRecoverable", `racing WITHDRAW_EDITION failed: ${errorText(raceError)}`);
      this.history.push(`publication:${editionId}:${ed.status}`);
      if (await this.coordinator.readLease()) await this.takeover(k, ed);
    };
    // One release manager: publications never overlap each other.
    const next = this.publicationChain.then(run);
    this.publicationChain = next.catch(() => undefined);
    return next;
  }

  // ---- planning and the worker pool ----

  private buildTasks(): Array<() => Promise<void>> {
    const cfg = this.cfg;
    const random = seededRandom(cfg.seed);
    const plans: CustomerPlan[] = [];
    for (let i = 0; i < cfg.customers; i++) {
      const withdraws = random() < cfg.withdrawalRate;
      const r = random();
      let kind: WithdrawKind = "plain";
      const a = cfg.reinstateAbortRate;
      const l = a + cfg.reinstateLegitRate;
      const s = l + cfg.reinstateStaleRate;
      const c = s + cfg.commitAbortRaceRate;
      if (r < a) kind = "abort";
      else if (r < l) kind = "legit";
      else if (r < s) kind = "stale";
      else if (r < c) kind = "race";
      plans.push({
        index: i,
        dupPrint: random() < cfg.duplicateSubmitRate,
        grantCallers: random() < cfg.duplicateSubmitRate ? 2 + Math.floor(random() * 2) : 1,
        check: random() < cfg.entitlementCheckRate,
        editionPick: random(),
        withdraw: withdraws ? kind : null,
        dupWithdraw: random() < cfg.duplicateSubmitRate,
        del: random() < cfg.deletionRate,
        followDelay: 1 + Math.floor(random() * 60),
        postCheck: random() < 0.25,
        vendorTimeout: random() < cfg.vendorTimeoutRate,
        vendorReject: random() < cfg.vendorRejectRate,
      });
    }

    const pubPlans: PublicationPlan[] = [];
    const stride = Math.max(1, Math.floor(cfg.customers / Math.max(1, cfg.publications)));
    for (let k = 0; k < cfg.publications; k++) {
      // Evenly spread rather than drawn, so a small number of publications still covers each case.
      const race = Math.floor((k + 1) * cfg.raceWithdrawRate) > Math.floor(k * cfg.raceWithdrawRate);
      const late = !race && random() < cfg.lateEditionWithdrawalRate;
      const raceDelay = Math.floor(random() ** 2 * 1500);
      const position = Math.min(cfg.customers - 1, k * stride + Math.min(5, stride - 1));
      pubPlans.push({ k, position, race, raceDelay, late });
    }

    const done: Array<Promise<void>> = [];
    const resolvers: Array<() => void> = [];
    for (let i = 0; i < cfg.customers; i++) {
      done[i] = new Promise<void>((resolve) => {
        resolvers[i] = resolve;
      });
    }

    const followAt = new Map<number, CustomerPlan[]>();
    for (const p of plans) {
      if (!p.withdraw && !p.del) continue;
      const due = Math.min(cfg.customers - 1, p.index + p.followDelay);
      followAt.set(due, [...(followAt.get(due) ?? []), p]);
    }
    const pubAt = new Map<number, PublicationPlan[]>();
    const lateAt = new Map<number, PublicationPlan[]>();
    for (const p of pubPlans) {
      pubAt.set(p.position, [...(pubAt.get(p.position) ?? []), p]);
      if (p.late) {
        const due = Math.min(cfg.customers - 1, p.position + Math.max(1, Math.floor(stride / 2)));
        lateAt.set(due, [...(lateAt.get(due) ?? []), p]);
      }
    }

    const tasks: Array<() => Promise<void>> = [];
    const pubDone = new Map<number, Promise<void>>();
    for (let i = 0; i < cfg.customers; i++) {
      if (i > 0 && i % cfg.batchSize === 0) {
        const n = i / cfg.batchSize;
        tasks.push(() => this.mintBatch(n));
      }
      for (const p of pubAt.get(i) ?? []) {
        let finish: () => void = () => undefined;
        pubDone.set(
          p.k,
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
        );
        tasks.push(() => this.publication(p).finally(finish));
      }
      const plan = plans[i]!;
      tasks.push(() => this.customerJourney(plan).finally(resolvers[i]!));
      for (const p of followAt.get(i) ?? []) {
        tasks.push(async () => {
          await done[p.index];
          await this.followUp(p);
        });
      }
      for (const p of lateAt.get(i) ?? []) {
        tasks.push(async () => {
          await pubDone.get(p.k);
          const ed = this.editions.get(`edition-load-${p.k}`);
          if (ed && !ed.withdrawRequested) await this.withdrawEdition(ed);
        });
      }
      const n = i + 1;
      if (cfg.reconcileEvery > 0 && n % cfg.reconcileEvery === 0 && n < cfg.customers) {
        tasks.push(() => this.requestReconcile(false));
      }
      if (cfg.checkpointEvery > 0 && n % cfg.checkpointEvery === 0 && n < cfg.customers) {
        tasks.push(() => this.checkpoint(n));
      }
      if (cfg.sampleEvery > 0 && n % cfg.sampleEvery === 0 && n < cfg.customers) {
        tasks.push(() => this.samplePoint());
      }
    }
    return tasks;
  }

  private async runPool(tasks: Array<() => Promise<void>>): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const task = tasks[next++];
        if (!task) return;
        try {
          await task();
        } catch (err) {
          const text = errorText(err);
          if (!text.includes("unrecoverable:")) this.violation("callerRecoverable", `task failed: ${text}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.cfg.concurrency) }, () => worker()));
  }

  // ---- final verification ----

  private async finalVerify(): Promise<{ audit: LedgerAudit; restoredStateMatches: boolean }> {
    // The witness outage is over; the production reconciler gets a clean final pass.
    this.faultsEnabled = false;
    this.world.witness.failNextCommits(0);
    this.world.witness.failNextCommitsAfterApply(0);
    await this.publicationChain;
    try {
      await this.requestReconcile(false);
    } catch (err) {
      this.violation("orphanedDecisions", `final reconcile failed: ${errorText(err)}`);
    }

    const head = await this.world.witness.peekHead();
    const audit = await auditLedger(this.world.logA, head);
    this.checkAuditStructure(audit);

    this.checked("orphanedDecisions");
    for (const id of audit.orphanedDecisions) {
      this.violation("orphanedDecisions", `decision ${id} has no sequenced entry after the final reconcile`);
    }
    for (const id of audit.unwitnessedDecisions) {
      this.violation("orphanedDecisions", `sequenced decision ${id} is still beyond Witness B after the final reconcile`);
    }

    this.checked("chainAndWitness");
    if ((head?.seq ?? 0) !== audit.entries) {
      this.violation("chainAndWitness", `final Witness B seq ${head?.seq ?? 0} is not the Log A head ${audit.entries}`);
    }

    // Acknowledged decisions must be exactly what Log A sequenced.
    const sequenced = new Map<string, string>();
    for (const key of await this.world.logA.keys("log/seq-")) {
      const e = JSON.parse((await this.world.logA.peek(key))!.body) as { kind: string; op_id: string };
      if (e.kind === "COMMIT" || e.kind === "ABORT") sequenced.set(e.op_id, e.kind);
    }
    for (const [opId, decision] of this.acks) {
      this.checked("acknowledgedWritesPresent");
      if (sequenced.get(opId) !== decision) {
        this.violation(
          "acknowledgedWritesPresent",
          `op ${opId} acknowledged ${decision} but Log A has ${sequenced.get(opId) ?? "nothing"}`,
        );
      }
    }

    // Every acknowledged restriction must have been witnessed and finalized on the primary, and
    // nothing may still be PENDING_DURABLE: destroying the primary below would hide it.
    for (const r of this.ackedRestrictions) {
      this.checked("restrictionsFinalized");
      if (!this.finalized.has(`${r.opType}:${r.seq}`)) {
        this.violation("restrictionsFinalized", `${r.opId} (seq ${r.seq}) was acknowledged but never finalized`);
      }
      if (r.seq > (head?.seq ?? 0)) {
        this.violation("restrictionsFinalized", `${r.opId} (seq ${r.seq}) was acknowledged but is not witnessed`);
      }
    }
    this.checked("restrictionsFinalized");
    for (const key of this.world.primary.pendingDurable) {
      this.violation("restrictionsFinalized", `${key} still PENDING_DURABLE before the primary was destroyed`);
    }

    let restoredStateMatches = false;
    let state: ReconstructedLedgerState | null = null;
    try {
      state = await this.ledger.reconstruct();
    } catch (err) {
      this.violation("chainAndWitness", `final reconstruct failed closed: ${errorText(err)}`);
    }

    if (state) {
      this.checked("orphanedDecisions");
      for (const id of state.orphanedDecisions.keys()) {
        this.violation("orphanedDecisions", `reconstruct reports orphaned decision ${id}`);
      }
      for (const id of state.pendingLogACommits) {
        this.violation("orphanedDecisions", `reconstruct reports pending COMMIT ${id}`);
      }
      this.verifyModelAgainst(state, "after the final reconcile");

      // The live primary must already block everything the callers were told is blocked.
      this.verifyPrimaryBlocks("on the live primary");

      // Recovery host: a copy of the bucket and the witness, a fresh ledger, a destroyed primary.
      try {
        const recoveryStore = this.stores.restore(await this.world.logA.snapshot());
        const recoveryLedger = new TwoPhaseLedger(recoveryStore, await this.world.witness.clone(), {
          now: this.world.clock.now,
          cipher: this.world.cipher,
        });
        const restored = await recoveryLedger.reconstruct();
        restoredStateMatches = stateDigest(restored) === stateDigest(state);
        this.checked("chainAndWitness");
        if (!restoredStateMatches) {
          this.violation("chainAndWitness", "a recovery host reconstructs a different state from the same ledger");
        }
        this.world.primary.destroy();
        this.world.primary.restoreFrom(restored);
        this.verifyModelAgainst(restored, "after primary destruction and restore");
        this.verifyPrimaryBlocks("on the restored primary");
      } catch (err) {
        this.violation("chainAndWitness", `recovery host could not rebuild: ${errorText(err)}`);
      }
    }

    for (const copy of this.copies) {
      if (!copy) continue;
      this.checked("vendorExactlyOnce");
      const n = this.vendor.ordersByReference.get(copy.orderId)?.length ?? 0;
      if (n !== 1) this.violation("vendorExactlyOnce", `${copy.orderId} has ${n} vendor print orders`);
    }

    this.invariantTally.callerRecoverable.checked += this.acks.size + this.counts.restrictionsAcked!;
    return { audit, restoredStateMatches };
  }

  private verifyModelAgainst(state: ReconstructedLedgerState, where: string): void {
    let blocked = 0;
    let playable = 0;
    for (const copy of this.copies) {
      if (!copy) continue;
      this.checkCopyAgainst(state, copy, where);
      if (this.mustBlock(copy)) blocked += 1;
      if (this.expectPlayable(copy)) playable += 1;
      if (copy.state === "blocked") {
        this.checked("withdrawalResurrections");
        if (!state.withdrawnCopies.has(copy.copyId)) {
          this.violation("withdrawalResurrections", `${copy.copyId} left the withdrawn set ${where}`);
        }
      }
      if (copy.deleteAcked) {
        this.checked("withdrawalResurrections");
        if (!state.deletedOrders.has(copy.orderId)) {
          this.violation("withdrawalResurrections", `${copy.orderId} left the deleted set ${where}`);
        }
      }
      if (copy.state === "live" && copy.version > 1) {
        // Legitimately reinstated: the acknowledged reinstatement must have taken effect.
        this.checked("acknowledgedWritesPresent");
        if (state.withdrawnCopies.has(copy.copyId)) {
          this.violation("acknowledgedWritesPresent", `${copy.copyId} still withdrawn ${where} after reinstatement`);
        }
      }
    }
    for (const ed of this.editions.values()) {
      if (ed.withdrawAcked) {
        this.checked("withdrawalResurrections");
        if (!state.withdrawnEditions.has(ed.editionId) || resolvePlay(state, { editionId: ed.editionId }).allowed) {
          this.violation("withdrawalResurrections", `${ed.editionId} is not withdrawn ${where}`);
        }
      } else if (ed.status === "live" && !ed.withdrawRequested) {
        this.checked("acknowledgedWritesPresent");
        if (!state.editions.has(ed.editionId)) {
          this.violation("acknowledgedWritesPresent", `LIVE_VERIFIED ${ed.editionId} has no pointer ${where}`);
        }
      }
    }
    for (const b of this.ackedBatches) {
      this.checked("acknowledgedWritesPresent");
      if (!state.batches.has(b)) this.violation("acknowledgedWritesPresent", `batch ${b} missing ${where}`);
    }
    this.counts.blockedAtEnd = blocked;
    this.counts.playableAtEnd = playable;
  }

  private verifyPrimaryBlocks(where: string): void {
    const primary = this.world.primary;
    for (const copy of this.copies) {
      if (!copy) continue;
      if (copy.state === "blocked") {
        this.checked("withdrawalResurrections");
        if (!primary.withdrawnCopies.has(copy.copyId)) {
          this.violation("withdrawalResurrections", `${copy.copyId} is not blocked ${where}`);
        }
      }
      if (copy.deleteAcked) {
        this.checked("withdrawalResurrections");
        if (!primary.deletedOrders.has(copy.orderId)) {
          this.violation("withdrawalResurrections", `${copy.orderId} is not blocked ${where}`);
        }
      }
    }
    for (const ed of this.editions.values()) {
      if (!ed.withdrawAcked) continue;
      this.checked("withdrawalResurrections");
      if (!primary.withdrawnEditions.has(ed.editionId)) {
        this.violation("withdrawalResurrections", `${ed.editionId} is not blocked ${where}`);
      }
    }
  }

  // ---- report ----

  private scalingRows(): ScalingRow[] {
    const rows: ScalingRow[] = [];
    for (const cls of SCALING_CLASSES) {
      const s = this.samples.get(cls)!;
      for (const target of SCALING_TARGETS) {
        const trips: number[] = [];
        const ms: number[] = [];
        for (let i = 0; i < s.logLength.length; i++) {
          const len = s.logLength[i]!;
          if (len >= target * 0.9 && len <= target * 1.1) {
            trips.push(s.trips[i]!);
            ms.push(s.ms[i]!);
          }
        }
        if (trips.length === 0) continue;
        rows.push({
          opClass: cls,
          logLength: target,
          samples: trips.length,
          medianRoundTrips: median(trips),
          maxRoundTrips: Math.max(...trips),
          medianMs: Math.round(median(ms) * 1000) / 1000,
        });
      }
    }
    return rows;
  }

  private reconcileRunRows(): Array<{ logLength: number; roundTrips: number; ms: number }> {
    const s = this.samples.get("reconcile")!;
    return s.ms.slice(0, 40).map((ms, i) => ({
      logLength: s.logLength[i]!,
      roundTrips: s.trips[i]!,
      ms: Math.round(ms * 10) / 10,
    }));
  }

  async run(): Promise<LoadReport> {
    const started = performance.now();

    // Bootstrap: one evergreen edition and the first batch, before any customer arrives.
    this.editions.set(EVERGREEN_EDITION, {
      editionId: EVERGREEN_EDITION,
      status: "pending",
      withdrawRequested: false,
      withdrawAcked: false,
      version: 0,
    });
    try {
      const d = await this.grantOp(
        `publish-${EVERGREEN_EDITION}`,
        "EDITION_POINTER_SET",
        pointerPayload(EVERGREEN_EDITION, { release_epoch: this.epoch }),
        "COMMIT",
      );
      if (d === "COMMIT") this.edition(EVERGREEN_EDITION).status = "live";
      await this.mintBatch(0);
    } catch (err) {
      this.violation("callerRecoverable", `bootstrap failed: ${errorText(err)}`);
    }

    await this.runPool(this.buildTasks());
    const { audit, restoredStateMatches } = await this.finalVerify();

    const runtimeMs = Math.round(performance.now() - started);
    const latencyMs: Partial<Record<OpClass, Distribution>> = {};
    const roundTrips: Partial<Record<OpClass, Distribution>> = {};
    const p95Ms: Partial<Record<OpClass, number>> = {};
    const maxMs: Partial<Record<OpClass, number>> = {};
    for (const cls of ALL_CLASSES) {
      const s = this.samples.get(cls)!;
      if (s.ms.length === 0) continue;
      latencyMs[cls] = distribution(s.ms);
      const trips = distribution(s.trips);
      roundTrips[cls] = trips;
      p95Ms[cls] = Math.round(trips.p95 * this.cfg.roundTripMs);
      maxMs[cls] = Math.round(trips.max * this.cfg.roundTripMs);
    }

    const contention = {
      ...this.contention,
      storePreconditionFailures: this.world.logA.preconditionFailures,
      witnessRegressionsRejected: this.world.witness.regressionsRejected,
      storeRoundTripsTotal: this.meter.total,
      vendorRequests: this.vendor.requests,
      vendorTimeoutsAfterAccept: this.vendor.timeoutsFired,
      vendorRejects: this.vendor.rejectsFired,
    };

    const invariants = {} as Record<InvariantName, InvariantResult>;
    for (const name of Object.keys(this.invariantTally) as InvariantName[]) {
      const t = this.invariantTally[name];
      invariants[name] = { ok: t.violations === 0, checked: t.checked, violations: t.violations };
    }

    const ledger = {
      entries: audit.entries,
      proposals: audit.proposals,
      commits: audit.commits,
      aborts: audit.aborts,
      restrictions: audit.restrictions,
      decisions: audit.decisions,
      finalEpoch: this.epoch,
      witnessSeq: (await this.world.witness.peekHead())?.seq ?? 0,
      restoredStateMatches,
    };

    const all = [...this.violations];
    const ackDigest = historyDigest(this.history);
    return {
      harness: "rapt-load",
      label: SIMULATED_LABEL,
      stores: this.stores.name,
      ok: all.length === 0,
      seed: this.cfg.seed,
      config: { ...this.cfg },
      runtimeMs,
      fingerprint: fingerprintOf({ counts: this.counts, contention, ledger, ackDigest }),
      ackDigest,
      ackCount: this.history.length,
      counts: { ...this.counts },
      ledger,
      contention,
      latencyMs,
      roundTrips,
      projection: {
        label:
          `PROJECTION, not a measurement: round trips per operation multiplied by an assumed ` +
          `${this.cfg.roundTripMs} ms per object-store round trip, all sequential as src issues them`,
        roundTripMs: this.cfg.roundTripMs,
        p95Ms,
        maxMs,
      },
      scaling: this.scalingRows(),
      reconcileRuns: this.reconcileRunRows(),
      invariants,
      violations: all.slice(0, MAX_REPORTED_VIOLATIONS),
      violationCount: all.length,
    };
  }
}

/** Run one synthetic day and return its report. Never throws for an invariant violation. */
export async function runLoad(
  config: Partial<LoadConfig> = {},
  stores: StoreFactory = inMemoryStores,
): Promise<LoadReport> {
  const merged: LoadConfig = { ...DEFAULT_LOAD_CONFIG, ...config };
  return new LoadRun(merged, stores).run();
}

// ---------------------------------------------------------------------------------------------
// One-screen text summary
// ---------------------------------------------------------------------------------------------

function pad(value: string | number, width: number): string {
  return String(value).padStart(width);
}

export function formatSummary(report: LoadReport): string {
  const lines: string[] = [];
  const c = report.counts;
  const k = report.contention;
  lines.push(
    `load: ${report.config.customers} customers, concurrency ${report.config.concurrency}, seed ${report.seed}, ` +
      `${report.runtimeMs} ms, ${report.ok ? "ALL INVARIANTS HOLD" : `${report.violationCount} VIOLATION(S)`}`,
  );
  lines.push(`${report.label} (stores: ${report.stores})`);
  lines.push(
    `ledger: ${report.ledger.entries} entries (${report.ledger.proposals} PROPOSE, ${report.ledger.commits} COMMIT, ` +
      `${report.ledger.aborts} ABORT, ${report.ledger.restrictions} RESTRICT), epoch ${report.ledger.finalEpoch}`,
  );
  lines.push(
    `traffic: ${c.printOrders} print orders, ${c.grantsCommitted} commits, ${c.grantsAborted} aborts, ` +
      `${c.restrictionsAcked} restrictions, publications ${c.publicationsLiveVerified} live / ` +
      `${c.publicationsRejected} rejected / ${c.publicationsEmergencyRolledBack} rolled back`,
  );
  lines.push(
    `contention: ${k.storePreconditionFailures} store 412s, ${k.appendContentionExhausted} append budgets exhausted, ` +
      `${k.callerRetries} caller retries, ${k.witnessFaultsInjected} witness faults, ` +
      `${k.orphansDrivenByCaller} orphans driven, ${k.unrecoverable} unrecoverable`,
  );
  lines.push("");
  lines.push(
    `${"op class".padEnd(18)}${pad("count", 7)}${pad("p50 ms", 10)}${pad("p95 ms", 10)}${pad("p99 ms", 10)}` +
      `${pad("max ms", 10)}${pad("p95 trips", 11)}${pad(`proj p95 ms`, 13)}`,
  );
  for (const cls of ALL_CLASSES) {
    const l = report.latencyMs[cls];
    const t = report.roundTrips[cls];
    if (!l || !t) continue;
    lines.push(
      `${cls.padEnd(18)}${pad(l.count, 7)}${pad(l.p50.toFixed(1), 10)}${pad(l.p95.toFixed(1), 10)}` +
        `${pad(l.p99.toFixed(1), 10)}${pad(l.max.toFixed(1), 10)}${pad(t.p95, 11)}` +
        `${pad(report.projection.p95Ms[cls] ?? 0, 13)}`,
    );
  }
  lines.push(`(proj = projection at ${report.projection.roundTripMs} ms per round trip; ms columns are in-memory)`);
  lines.push("");
  lines.push(`${"scaling".padEnd(18)}${pad("log len", 9)}${pad("samples", 9)}${pad("median trips", 14)}${pad("median ms", 11)}`);
  for (const row of report.scaling) {
    lines.push(
      `${row.opClass.padEnd(18)}${pad(row.logLength, 9)}${pad(row.samples, 9)}${pad(row.medianRoundTrips, 14)}` +
        `${pad(row.medianMs.toFixed(1), 11)}`,
    );
  }
  for (const r of report.reconcileRuns.slice(0, 8)) {
    lines.push(
      `${"reconcile run".padEnd(18)}${pad(r.logLength, 9)}${pad(1, 9)}${pad(r.roundTrips, 14)}${pad(r.ms.toFixed(1), 11)}`,
    );
  }
  lines.push("");
  for (const [name, r] of Object.entries(report.invariants)) {
    lines.push(`${r.ok ? "ok  " : "FAIL"} ${name.padEnd(28)} ${r.checked} checks, ${r.violations} violations`);
  }
  for (const v of report.violations.slice(0, 10)) lines.push(`  ! ${v}`);
  return lines.join("\n");
}
