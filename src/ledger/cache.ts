import type { LogAEntry, WitnessHead } from "../contract/jan-v1-contract.js";
import type { ConditionalObjectStore, StoredObject, WitnessStore } from "./wal.js";
import type { PayloadCipher } from "./cipher.js";
import { RecoveryFailClosedError } from "./errors.js";
import { mapReads } from "./parallel.js";

type Item = { key: string; etag?: string };
type Bundle = { objects: [string, StoredObject][]; versions: [string, string][] };

/** Reuse bytes only after a fresh inventory confirms the exact immutable identity. */
export class LedgerCache {
  readonly #objects = new Map<string, StoredObject>();
  #primed = false;
  #anchor?: { seq: number; hash: string };

  verifyAnchor(entries: LogAEntry[], history: WitnessHead[]) {
    if (!this.#anchor) return;
    const { seq, hash } = this.#anchor;
    const commit = entries[seq - 1];
    const proposal = entries[(commit?.ref_seq ?? 0) - 1];
    if (commit?.kind !== "COMMIT" || commit.entry_hash !== hash || history[seq - 1]?.head_hash !== hash ||
        proposal?.op_type !== "BASELINE_CHECKPOINT" || proposal.op_id !== commit.op_id) {
      throw new RecoveryFailClosedError("Unwitnessed checkpoint cache");
    }
  }

  constructor(private readonly store: ConditionalObjectStore, private readonly witness: WitnessStore) {}

  remember(key: string, object: StoredObject) {
    this.#objects.set(key, { ...object });
  }

  async inventory(prefix: string, startAfter?: string): Promise<Item[]> {
    if (this.store.listObjects) return this.store.listObjects(prefix, startAfter);
    return (await this.store.list(prefix)).map((key) => ({ key }));
  }

  async read({ key, etag }: Item) {
    const cached = this.#objects.get(key);
    if (etag && cached?.etag === etag) return cached;
    const object = await this.store.get(key);
    if (!object || (etag && object.etag !== etag)) throw new RecoveryFailClosedError("Listed object missing or changed");
    this.remember(key, object);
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
    const bundle: Bundle = { objects: [...this.#objects], versions: this.witness.exportVersions() };
    const body = cipher.encrypt(JSON.stringify(bundle), { op_id: hash, op_type: "CACHE", epoch: seq });
    if (Buffer.byteLength(body) > 16 * 1024 * 1024) return;
    await this.store.putIfAbsent(`checkpoints/${String(seq).padStart(16, "0")}-${hash}.json`, body);
  }

  async prime(cipher: PayloadCipher) {
    if (this.#primed || !this.store.listObjects || !this.witness.primeVersions) return;
    const key = (await this.store.list("checkpoints/")).at(-1);
    if (key) {
      const parts = /^checkpoints\/(\d{16})-([0-9a-f]{64})\.json$/.exec(key);
      const obj = await this.store.get(key);
      if (!parts || !obj) throw new RecoveryFailClosedError("Invalid checkpoint cache");
      const seq = Number(parts[1]);
      const hash = parts[2]!;
      const bundle: Bundle = JSON.parse(cipher.decrypt(obj.body, { op_id: hash, op_type: "CACHE", epoch: seq }));
      for (const [k, v] of bundle.objects) this.remember(k, v);
      this.witness.primeVersions(bundle.versions);
      this.#anchor = { seq, hash };
    }
    this.#primed = true;
  }
}
