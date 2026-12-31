import { StorageUnavailableError } from "../../../src/ledger/errors.js";
import { WitnessHead, WitnessHeadSchema } from "../../../src/contract/jan-v1-contract.js";
import {
  ConditionalObjectStore,
  PreconditionFailedError,
  StoredObject,
  WitnessStore,
} from "../../../src/ledger/wal.js";

/** Thrown by an injected fault to model a process that died at that exact point. */
export class SimulatedCrash extends Error {
  constructor(message = "simulated crash") {
    super(message);
    this.name = "SimulatedCrash";
  }
}

/** Thrown by an injected fault to model a transient provider failure (timeout, 5xx). */
/** PR #4 adapters surface provider faults as StorageUnavailableError, so the fakes do too. */
export class InjectedFault extends StorageUnavailableError {
  override name = "InjectedFault";
  constructor(message = "injected provider fault") {
    super(message);
  }
}

/** Deterministic PRNG (mulberry32) so every chaos and load run is reproducible from its seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type StoreOp = "get" | "list" | "putIfAbsent" | "putIfMatch" | "deleteIfMatch";

export interface FaultRule {
  /** Operation(s) the rule applies to. */
  op: StoreOp | StoreOp[];
  /** Only keys (or list prefixes) starting with this prefix match. */
  keyPrefix?: string;
  /** Extra predicate on key and (for writes) body. */
  match?: (key: string, body?: string) => boolean;
  /** Let this many matching calls through before firing. Default 0. */
  skip?: number;
  /** Fire this many times, then retire. Default 1. Use Infinity for a permanent outage. */
  times?: number;
  /**
   * "before": the operation never happens (request lost).
   * "after": the operation IS durably applied, then the caller sees the error
   * (crash or timeout after the provider accepted the write).
   */
  when?: "before" | "after";
  /** Error factory. Default: SimulatedCrash. */
  error?: () => Error;
}

interface ArmedRule extends FaultRule {
  remainingSkip: number;
  remainingTimes: number;
  fired: number;
}

export interface FaultHandle {
  /** How many times the rule has fired so far. */
  fired(): number;
  /** Retire the rule early. */
  remove(): void;
}

export interface ChaosStoreOptions {
  /**
   * When set, every operation yields to the event loop 0..maxYields times (seeded) before it
   * executes. That makes concurrent callers interleave between their read and their conditional
   * write, which is what exposes lost-update and duplicate-append races.
   */
  interleave?: { random: () => number; maxYields?: number };
}

async function interleavePause(options: ChaosStoreOptions): Promise<void> {
  const il = options.interleave;
  if (!il) return;
  const yields = Math.floor(il.random() * ((il.maxYields ?? 3) + 1));
  for (let i = 0; i < yields; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * What a drill scenario may ask of a Log A store. The provider API plus fault injection and
 * out-of-band inspection. Inspection is async so a decorator over real staging storage can
 * implement the same shape.
 */
export interface DrillStore extends ConditionalObjectStore {
  readonly opCounts: Record<StoreOp, number>;
  readonly preconditionFailures: number;
  inject(rule: FaultRule): FaultHandle;
  clearFaults(): void;
  keys(prefix?: string): Promise<string[]>;
  peek(key: string): Promise<StoredObject | null>;
  destroy(key: string): Promise<boolean>;
  destroyPrefix(prefix: string): Promise<number>;
  tamper(key: string, body: string): Promise<void>;
  snapshot(): Promise<Map<string, string>>;
}

/** What a drill scenario may ask of Witness B. */
export interface DrillWitness extends WitnessStore {
  unavailable: boolean;
  readonly history: WitnessHead[];
  readonly regressionsRejected: number;
  failNextCommits(n: number): void;
  failNextCommitsAfterApply(n: number): void;
  failNextReads(n: number): void;
  peekHead(): Promise<WitnessHead | null>;
  forceHead(head: WitnessHead | null): Promise<void>;
  clone(): Promise<DrillWitness>;
}

/**
 * Conditional object store (R2 semantics: If-None-Match: * and If-Match) with fault injection.
 * Each single operation is atomic; races only exist between operations. Witness B is modelled
 * separately: raw B2 rejects conditional PUTs, so it does not share this contract.
 */
export class ChaosObjectStore implements DrillStore {
  private store = new Map<string, StoredObject>();
  private versionCounter = 0;
  private rules: ArmedRule[] = [];
  readonly opCounts: Record<StoreOp, number> = { get: 0, list: 0, putIfAbsent: 0, putIfMatch: 0, deleteIfMatch: 0 };
  /** Number of conditional writes rejected with 412. */
  preconditionFailures = 0;

  constructor(private readonly options: ChaosStoreOptions = {}) {}

  inject(rule: FaultRule): FaultHandle {
    const armed: ArmedRule = {
      ...rule,
      remainingSkip: rule.skip ?? 0,
      remainingTimes: rule.times ?? 1,
      fired: 0,
    };
    this.rules.push(armed);
    return {
      fired: () => armed.fired,
      remove: () => {
        this.rules = this.rules.filter((r) => r !== armed);
      },
    };
  }

  clearFaults(): void {
    this.rules = [];
  }

  private takeFault(op: StoreOp, key: string, body?: string): ArmedRule | null {
    for (const rule of this.rules) {
      const ops = Array.isArray(rule.op) ? rule.op : [rule.op];
      if (!ops.includes(op)) continue;
      if (rule.keyPrefix !== undefined && !key.startsWith(rule.keyPrefix)) continue;
      if (rule.match && !rule.match(key, body)) continue;
      if (rule.remainingSkip > 0) {
        rule.remainingSkip -= 1;
        continue;
      }
      rule.remainingTimes -= 1;
      rule.fired += 1;
      if (rule.remainingTimes <= 0) {
        this.rules = this.rules.filter((r) => r !== rule);
      }
      return rule;
    }
    return null;
  }

  private async run<T>(op: StoreOp, key: string, body: string | undefined, apply: () => T): Promise<T> {
    this.opCounts[op] += 1;
    await interleavePause(this.options);
    const fault = this.takeFault(op, key, body);
    const makeError = () =>
      fault?.error ? fault.error() : new SimulatedCrash(`crash ${fault?.when ?? "before"} ${op} ${key}`);
    if (fault && (fault.when ?? "before") === "before") {
      throw makeError();
    }
    const result = apply();
    if (fault) {
      throw makeError();
    }
    return result;
  }

  async get(key: string): Promise<StoredObject | null> {
    return this.run("get", key, undefined, () => this.store.get(key) ?? null);
  }

  async list(prefix: string): Promise<string[]> {
    return this.run("list", prefix, undefined, () =>
      [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort(),
    );
  }

  async putIfAbsent(key: string, body: string): Promise<StoredObject> {
    return this.run("putIfAbsent", key, body, () => {
      if (this.store.has(key)) {
        this.preconditionFailures += 1;
        throw new PreconditionFailedError(`Object already exists: ${key}`);
      }
      const obj: StoredObject = { body, etag: `etag-${++this.versionCounter}` };
      this.store.set(key, obj);
      return obj;
    });
  }

  async putIfMatch(key: string, body: string, expectedEtag: string): Promise<StoredObject> {
    return this.run("putIfMatch", key, body, () => {
      const cur = this.store.get(key);
      if (!cur || cur.etag !== expectedEtag) {
        this.preconditionFailures += 1;
        throw new PreconditionFailedError(`ETag mismatch for ${key}`);
      }
      const obj: StoredObject = { body, etag: `etag-${++this.versionCounter}` };
      this.store.set(key, obj);
      return obj;
    });
  }

  async deleteIfMatch(key: string, expectedEtag: string): Promise<void> {
    return this.run("deleteIfMatch", key, undefined, () => {
      const cur = this.store.get(key);
      if (!cur || cur.etag !== expectedEtag) {
        this.preconditionFailures += 1;
        throw new PreconditionFailedError(`ETag mismatch deleting ${key}`);
      }
      this.store.delete(key);
    });
  }

  // ---- Out-of-band chaos controls (not part of the provider API; never fault-injected) ----

  /** All keys under a prefix, sorted. */
  async keys(prefix = ""): Promise<string[]> {
    return [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  /** Raw read that bypasses faults and counters. */
  async peek(key: string): Promise<StoredObject | null> {
    return this.store.get(key) ?? null;
  }

  /** Destroy an object outright (bucket data loss / truncation). */
  async destroy(key: string): Promise<boolean> {
    return this.store.delete(key);
  }

  /** Destroy every object under a prefix. Returns the number destroyed. */
  async destroyPrefix(prefix: string): Promise<number> {
    const doomed = await this.keys(prefix);
    for (const k of doomed) this.store.delete(k);
    return doomed.length;
  }

  /** Overwrite an object's bytes without any precondition (bit rot / hostile write). */
  async tamper(key: string, body: string): Promise<void> {
    this.store.set(key, { body, etag: `etag-${++this.versionCounter}` });
  }

  /** Point-in-time copy of the bucket, e.g. an off-site replica or a backup. */
  async snapshot(): Promise<Map<string, string>> {
    const copy = new Map<string, string>();
    for (const [k, v] of this.store) copy.set(k, v.body);
    return copy;
  }

  /** Build a fresh, fault-free store from a snapshot (restore onto a new host). */
  static fromSnapshot(snapshot: Map<string, string>, options: ChaosStoreOptions = {}): ChaosObjectStore {
    const s = new ChaosObjectStore(options);
    for (const [k, body] of snapshot) {
      s.store.set(k, { body, etag: `etag-${++s.versionCounter}` });
    }
    return s;
  }
}

/**
 * Witness B head store with outage and crash injection. Mirrors the reference in-memory
 * semantics: a head may never regress to a lower sequence.
 */
export class ChaosWitnessStore implements DrillWitness {
  private head: WitnessHead | null = null;
  /** Hard outage: every call throws until cleared. */
  unavailable = false;
  /** Every head ever committed, in commit order. */
  readonly history: WitnessHead[] = [];
  regressionsRejected = 0;
  private failCommits = 0;
  private failCommitsAfterApply = 0;
  private failReads = 0;

  constructor(private readonly options: ChaosStoreOptions = {}) {}

  /** The next n commitHead calls are lost before reaching the witness. */
  failNextCommits(n: number): void {
    this.failCommits = n;
  }

  /** The next n commitHead calls ARE applied, but the caller sees a failure (ack lost). */
  failNextCommitsAfterApply(n: number): void {
    this.failCommitsAfterApply = n;
  }

  /** The next n getHead calls fail. */
  failNextReads(n: number): void {
    this.failReads = n;
  }

  async getHead(): Promise<WitnessHead | null> {
    await interleavePause(this.options);
    if (this.unavailable) throw new StorageUnavailableError("Witness B unavailable");
    if (this.failReads > 0) {
      this.failReads -= 1;
      throw new StorageUnavailableError("Witness B read failed");
    }
    return this.head;
  }

  async commitHead(next: WitnessHead): Promise<WitnessHead> {
    await interleavePause(this.options);
    if (this.unavailable) throw new StorageUnavailableError("Witness B unavailable");
    if (this.failCommits > 0) {
      this.failCommits -= 1;
      throw new StorageUnavailableError("Witness B commit lost");
    }
    const parsed = WitnessHeadSchema.parse(next);
    if (this.head && parsed.seq < this.head.seq) {
      this.regressionsRejected += 1;
      throw new PreconditionFailedError(`Witness B sequence regression: ${parsed.seq} < ${this.head.seq}`);
    }
    this.head = parsed;
    this.history.push(parsed);
    if (this.failCommitsAfterApply > 0) {
      this.failCommitsAfterApply -= 1;
      throw new StorageUnavailableError("Witness B commit applied but ack lost");
    }
    return parsed;
  }

  /** Raw read that bypasses outages. */
  async peekHead(): Promise<WitnessHead | null> {
    return this.head;
  }

  /** Force the head (a witness restored from its own replica, or a hostile rewrite). */
  async forceHead(head: WitnessHead | null): Promise<void> {
    this.head = head;
  }

  /** Copy the witness onto a fresh host. */
  async clone(): Promise<ChaosWitnessStore> {
    const w = new ChaosWitnessStore();
    w.head = this.head ? { ...this.head } : null;
    return w;
  }
}

/**
 * Where a drill scenario gets its stores. The default is in memory. A staging runner supplies
 * its own factory over real R2/B2 under a per-case prefix, so scenarios need no rewrite.
 */
export interface StoreFactory {
  readonly name: string;
  logA(options?: ChaosStoreOptions): DrillStore;
  witness(options?: ChaosStoreOptions): DrillWitness;
  /** A fresh, fault-free store holding the given objects (restore onto a new host). */
  restore(snapshot: Map<string, string>, options?: ChaosStoreOptions): DrillStore;
}

export const inMemoryStores: StoreFactory = {
  name: "in-memory",
  logA: (options) => new ChaosObjectStore(options),
  witness: (options) => new ChaosWitnessStore(options),
  restore: (snapshot, options) => ChaosObjectStore.fromSnapshot(snapshot, options),
};

/** PR #4 releases a lease by overwriting it with a `state: "released"` marker, not by deleting it. */
export async function peekHeldLease(store: Pick<DrillStore, "peek">) {
  const raw = await store.peek("locks/shell-mutation.json");
  return raw && JSON.parse(raw.body).state !== "released" ? raw : null;
}

/** Optional store and witness methods that a decorator must not drop, or a real store takes other ledger paths. */
const OPTIONAL_CAPABILITIES = [
  "listObjects",
  "getRecord",
  "getHistoryFrom",
  "getHistory",
  "commitBatch",
  "exportVersions",
  "resetVersions",
  "primeVersions",
];

/**
 * Expose on `wrapper` every optional method `inner` has. `around` sees each forwarded call, to
 * count or pause it; synchronous methods stay synchronous as long as `around` returns `call()`.
 */
export function keepCapabilities<W extends object>(
  wrapper: W,
  inner: object,
  around: (name: string, args: unknown[], call: () => unknown) => unknown = (_name, _args, call) => call(),
): W {
  const source = inner as Record<string, unknown>;
  const target = wrapper as Record<string, unknown>;
  for (const name of OPTIONAL_CAPABILITIES) {
    const method = source[name];
    if (typeof method !== "function" || typeof target[name] === "function") continue;
    target[name] = (...args: unknown[]) => around(name, args, () => method.apply(inner, args));
  }
  return wrapper;
}
