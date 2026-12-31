import type { WitnessHead } from "../contract/jan-v1-contract.js";
import { canonicalJson, LedgerIntegrityError, RecoveryFailClosedError, StorageResponseError } from "../ledger/wal.js";
import { mapReads } from "../ledger/parallel.js";
import { VersionedWitnessStore, type WitnessVersion } from "../ledger/witness.js";
import { S3Client, type S3Options, type StorageRuntime } from "./s3.js";

function witnessKey(seq: number) {
  return `witness/${String(seq).padStart(20, "0")}.json`;
}

export class B2WitnessStore extends VersionedWitnessStore {
  private readonly client: S3Client;
  readonly #cache = new Map<string, string>();
  #primed?: Map<string, string>;

  constructor(config: S3Options, runtime?: StorageRuntime) {
    super();
    this.client = new S3Client(config, runtime);
  }

  resetVersions() { this.#cache.clear(); this.#primed = undefined; }

  // A canonical record can still disagree with Log A. Leave concurrent reads of other bodies intact.
  rejectVersion(record: WitnessHead) {
    const rejected = canonicalJson(record);
    for (const [key, body] of this.#cache) {
      if (body === rejected) this.#cache.delete(key);
    }
  }

  exportVersions() { return [...this.#cache.entries()]; }

  primeVersions(versions: Array<[string, string]>) {
    this.#primed = new Map(versions);
  }

  protected verifiedVersions(versions: WitnessVersion[]) {
    for (const { seq, id, body } of versions) {
      const token = JSON.stringify([witnessKey(seq), id]);
      if (!this.#cache.has(token)) this.#cache.set(token, body);
    }
  }

  async getHistoryFrom(first: number, signal?: AbortSignal) {
    return this.verifiedRange(first, signal);
  }

  protected async readVersions(onlySeq?: number, first = 1, signal?: AbortSignal): Promise<WitnessVersion[]> {
    const prefix = onlySeq ? witnessKey(onlySeq) : "witness/";
    const marker = first > 1 ? witnessKey(first - 1) : undefined;
    // Reuse candidates across confirmation passes, but keep them local until verification.
    const pending = this.#primed ?? new Map<string, string>();
    this.#primed = undefined;
    let items = await this.client.list(prefix, true, marker, signal);
    for (let pass = 0; pass < 8; pass++) {
      let fetched = false;
      const versions = await mapReads(items, async ({ key, versionId, deleted }) => {
        if (deleted) throw new LedgerIntegrityError("Witness B delete marker");
        const seq = Number(/^witness\/(\d{20})\.json$/.exec(key)?.[1]);
        if (!Number.isSafeInteger(seq) || !versionId || versionId === "null" || (onlySeq && seq !== onlySeq)) {
          throw new LedgerIntegrityError("Invalid Witness B version");
        }
        const token = JSON.stringify([key, versionId]);
        let body = this.#cache.get(token) ?? pending.get(token);
        if (body === undefined) {
          fetched = true;
          const res = await this.client.request("GET", key, { query: { versionId }, signal });
          if (res.headers.get("x-amz-version-id") !== versionId || res.headers.has("x-amz-delete-marker")) {
            throw new StorageResponseError("Missing or hidden Witness B version");
          }
          body = res.body;
          pending.set(token, body);
        }
        return { seq, id: versionId, body };
      });
      if (!fetched) return versions;
      const confirmed = await this.client.list(prefix, true, marker, signal);
      const ids = (list: typeof items) => list.map((v) => JSON.stringify([v.key, v.versionId, v.deleted])).sort();
      const before = ids(items);
      const after = ids(confirmed);
      if (before.length === after.length && before.every((id, i) => id === after[i])) return versions;
      const present = new Set(after);
      if (before.some((id) => !present.has(id))) throw new LedgerIntegrityError("Witness B version disappeared");
      items = confirmed;
    }
    throw new RecoveryFailClosedError("Witness B inventory unstable");
  }

  protected async append(seq: number, body: string) {
    const { headers } = await this.client.request("PUT", witnessKey(seq), { body });
    const id = headers.get("x-amz-version-id");
    if (id && id !== "null") return id;
    await this.getHistory();
    throw new RecoveryFailClosedError("Witness B missing version ID");
  }
}
