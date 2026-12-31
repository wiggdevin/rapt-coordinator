import type { LogAEntry, WitnessHead } from "../contract/jan-v1-contract.js";
import type { ConditionalObjectStore, StoredObject, WitnessStore } from "./wal.js";
import type { PayloadCipher } from "./cipher.js";
import { MAX_OBJECT_BYTES, LedgerIntegrityError } from "./errors.js";
import { mapReads } from "./parallel.js";

import { z } from "zod";

type Item = { key: string; etag?: string };

const bundleSchema = z.object({
  objects: z.array(z.tuple([z.string(), z.object({ body: z.string(), etag: z.string() }).strict()])),
  versions: z.array(z.tuple([z.string(), z.string()])),
}).strict();

export type CacheEvent = { kind: "read" | "window-integrity" | "write" | "oversize" | "payload-key" | "decision-proof" | "checkpoint-segments"; sequence: number; size: number };

/** Reuse bytes only after a fresh inventory confirms the exact immutable identity. */
export class LedgerCache {
  readonly #objects = new Map<string, StoredObject>();
  #primed = false;
  #anchor?: { seq: number; hash: string; size: number; objects: Map<string, StoredObject> };

  verifyAnchor(entries: LogAEntry[], history: WitnessHead[]) {
    if (!this.#anchor) return true;
    const { seq, hash } = this.#anchor;
    const commit = entries[seq - 1];
    const proposal = entries[(commit?.ref_seq ?? 0) - 1];
    return commit?.kind === "COMMIT" && commit.entry_hash === hash && history[seq - 1]?.head_hash === hash &&
      proposal?.op_type === "BASELINE_CHECKPOINT" && proposal.op_id === commit.op_id;
  }

  constructor(private readonly store: ConditionalObjectStore, private readonly witness: WitnessStore,
    private readonly onEvent?: (event: CacheEvent) => void) {}

  report(event: CacheEvent) {
    // A failed alert must not affect durability or recovery.
    try { void Promise.resolve(this.onEvent?.(event)).catch(() => {}); } catch {}
  }

  fromBundle(key: string, obj: StoredObject) {
    return this.#anchor?.objects.get(key) === obj;
  }

  accept() {
    this.#anchor = undefined;
  }

  discard(report = true) {
    if (!this.#anchor) return false;
    const { seq, size } = this.#anchor;
    this.#anchor = undefined;
    this.#objects.clear();
    this.witness.resetVersions?.();
    if (report) this.report({ kind: "read", sequence: seq, size });
    else this.#primed = false;
    return true;
  }

  remember(key: string, object: StoredObject) {
    if (this.#objects.get(key) !== object) this.#objects.set(key, { ...object });
  }

  async inventory(prefix: string, startAfter?: string): Promise<Item[]> {
    if (this.store.listObjects) return this.store.listObjects(prefix, startAfter);
    return (await this.store.list(prefix)).map((key) => ({ key }));
  }

  async read({ key, etag }: Item) {
    const cached = this.#objects.get(key) ?? this.#anchor?.objects.get(key);
    if (etag && cached?.etag === etag) return cached;
    const object = await this.store.get(key);
    if (!object || (etag && object.etag !== etag)) throw new LedgerIntegrityError("Listed object missing or changed");
    // The caller decides when the body has passed its checks.
    return object;
  }

  async fetchAll(items: Item[]) {
    const results = await mapReads(items, async (item) => [item.key, await this.read(item)] as const);
    return new Map(results);
  }

  // Encrypted acceleration data is separate from the checkpoint payload to
  // avoid recursively embedding earlier cache bundles in subsequent ones.
  async save(seq: number, hash: string, cipher: PayloadCipher) {
    if (!this.store.listObjects || !this.witness.exportVersions) return;
    let size = 0;
    try {
      const bundle = { objects: [...this.#objects], versions: this.witness.exportVersions() };
      const body = cipher.encrypt(JSON.stringify(bundle), { op_id: hash, op_type: "CACHE", epoch: seq });
      size = Buffer.byteLength(body);
      if (size > MAX_OBJECT_BYTES) return this.report({ kind: "oversize", sequence: seq, size });
      await this.store.putIfAbsent(`checkpoints/${String(seq).padStart(16, "0")}-${hash}.json`, body);
    } catch {
      this.report({ kind: "write", sequence: seq, size });
    }
  }

  fallback(error: unknown, sequence: number, readSequence = 0) {
    if (sequence && error instanceof LedgerIntegrityError) this.report({ kind: "window-integrity", sequence, size: 0 });
    else this.missing(readSequence);
  }

  missing(sequence: number) {
    this.report({ kind: "read", sequence, size: 0 });
  }

  async prime(cipher: PayloadCipher) {
    if (this.#primed || this.#objects.size || !this.store.listObjects || !this.witness.primeVersions || !this.witness.resetVersions) return;
    this.#primed = true;
    let sequence = 0;
    let size = 0;
    try {
      const key = (await this.store.list("checkpoints/")).at(-1);
      if (!key) return true; // Only report if replay finds a committed baseline.
      const parts = /^checkpoints\/(\d{16})-([0-9a-f]{64})\.json$/.exec(key);
      if (!parts) throw new Error();
      sequence = Number(parts[1]);
      const hash = parts[2]!;
      const obj = await this.store.get(key);
      if (!obj) throw new Error();
      size = Buffer.byteLength(obj.body);
      const data = cipher.decrypt(obj.body, { op_id: hash, op_type: "CACHE", epoch: sequence });
      const bundle = bundleSchema.parse(JSON.parse(data));
      this.#anchor = { seq: sequence, hash, size, objects: new Map(bundle.objects) };
      this.witness.primeVersions(bundle.versions);
    } catch {
      if (!this.discard()) this.report({ kind: "read", sequence, size });
    }
  }
}
