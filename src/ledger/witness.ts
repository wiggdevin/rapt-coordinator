import { LedgerIntegrityError, WitnessForkError, StorageUnavailableError } from "./errors.js";
import { WitnessHeadSchema, type WitnessHead } from "../contract/jan-v1-contract.js";
import {
  canonicalJson, PreconditionFailedError, RecoveryFailClosedError, sha256Hex, type WitnessStore,
} from "./wal.js";

export interface WitnessVersion {
  seq: number;
  id: string;
  body: string;
}

function parseHead(value: unknown): WitnessHead {
  const parsed = WitnessHeadSchema.safeParse(value);
  if (!parsed.success || !Number.isSafeInteger(parsed.data.seq) || !Number.isSafeInteger(parsed.data.epoch) || !/^[a-f0-9]{64}$/i.test(parsed.data.head_hash) || parsed.data.seq < 1) {
    throw new LedgerIntegrityError("Invalid Witness B record");
  }
  return parsed.data;
}

function fork(): never {
  throw new WitnessForkError("Witness B fork");
}

/** Shared verification for append-only stores. Version order and wall time carry no authority. */
export abstract class VersionedWitnessStore implements WitnessStore {
  // A candidate belongs to one observation, even for overlapping reads of the same version.
  private readonly candidates = new WeakMap<WitnessHead, WitnessVersion[]>();
  private readonly proofs = new WeakSet<WitnessHead[]>();
  protected abstract readVersions(onlySeq?: number, first?: number, signal?: AbortSignal): Promise<WitnessVersion[]>;
  protected verifiedVersions?(versions: WitnessVersion[]): void;
  protected abstract append(seq: number, body: string): Promise<string>;

  acceptVersion(record: WitnessHead) {
    const versions = this.candidates.get(record);
    if (!versions) return;
    this.candidates.delete(record);
    this.verifiedVersions?.(versions);
  }

  private async verify({ written, onlySeq = written?.seq, first = 1, signal }: {
    written?: WitnessVersion; onlySeq?: number; first?: number; signal?: AbortSignal;
  }): Promise<WitnessHead[]> {
    const versions = await this.readVersions(onlySeq, first, signal);
    const records = new Map<number, { hash: string; body: string }>();
    let found = false;
    for (const { seq, id, body } of versions) {
      if (onlySeq !== undefined && seq !== onlySeq) throw new LedgerIntegrityError("Invalid Witness B sequence");
      const hash = sha256Hex(body);
      if (written && written.seq === seq && written.id === id) {
        if (written.body !== body) fork();
        found = true;
      }
      const previous = records.get(seq);
      if (previous && previous.hash !== hash) fork();
      records.set(seq, { hash, body });
    }
    if (written && !found) throw new RecoveryFailClosedError("Witness B write not visible");
    const history: WitnessHead[] = [];
    for (let i = 1; i <= records.size; i++) {
      const seq = onlySeq ?? (first + i - 1);
      const version = records.get(seq);
      if (!version) throw new LedgerIntegrityError("Witness B gap");
      const { body } = version;
      let record: WitnessHead;
      try {
        record = parseHead(JSON.parse(body));
      } catch {
        throw new LedgerIntegrityError("Invalid Witness B record");
      }
      if (seq !== record.seq || canonicalJson(record) !== body) {
        throw new LedgerIntegrityError("Invalid Witness B key or noncanonical record");
      }
      history.push(record);
    }
    if (this.verifiedVersions) {
      for (const version of versions) {
        const record = history[version.seq - (onlySeq ?? first)]!;
        const group = this.candidates.get(record);
        if (group) group.push(version);
        else this.candidates.set(record, [version]);
      }
    }
    return history;
  }

  // A point read verifies all versions at one key. It cannot authorize
  // appending a new head, so never register it as a verified range.
  async getRecord(seq: number, signal?: AbortSignal): Promise<WitnessHead> {
    if (!Number.isSafeInteger(seq) || seq < 1) throw new RecoveryFailClosedError("Invalid witness sequence");
    const [record] = await this.verify({ onlySeq: seq, signal });
    if (!record) throw new LedgerIntegrityError("Witness B gap");
    return record;
  }

  async getHistory(signal?: AbortSignal) {
    return this.verifiedRange(1, signal);
  }

  protected async verifiedRange(first: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(first) || first < 1) throw new RecoveryFailClosedError("Invalid witness range");
    const history = await this.verify({ first, signal });
    if (first > 1 && !history.length) throw new RecoveryFailClosedError("Witness B anchor missing");
    history.forEach(Object.freeze);
    this.proofs.add(Object.freeze(history) as WitnessHead[]);
    return history;
  }

  async getHead(signal?: AbortSignal) {
    return (await this.getHistory(signal)).at(-1) ?? null;
  }

  // A verified append extends this single-use prefix for the next adjacent
  // record. Every PUT still receives its own pinned version verification.
  async commitBatch(records: WitnessHead[], verified: WitnessHead[], onWitnessed?: (head: WitnessHead) => void,
    beforeWrite?: () => Promise<void>) {
    let proof = verified;
    for (const record of records) {
      if (record.seq !== (proof.at(-1)?.seq ?? 0) + 1) throw new LedgerIntegrityError("Witness B gap");
      await beforeWrite?.();
      const head = await this.commitHead(record, proof);
      onWitnessed?.(head);
      proof = [Object.freeze(head)];
      this.proofs.add(proof);
    }
  }

  async commitHead(next: WitnessHead, proof?: WitnessHead[]) {
    const record = parseHead(next);
    const { seq } = record;
    const body = canonicalJson(record);
    const confirm = (observed: WitnessHead) => {
      if (canonicalJson(observed) !== body) fork();
      this.acceptVersion(observed);
      return observed;
    };
    const head = proof && this.proofs.delete(proof) ? proof.at(-1) : await this.getHead();
    const current = head?.seq ?? 0;
    if (seq < current) throw new PreconditionFailedError("Witness B sequence regression");
    if (seq > current + 1) throw new LedgerIntegrityError("Witness B gap");
    if (head && seq === current) return confirm(head);
    let id: string;
    try {
      id = await this.append(seq, body);
    } catch (error) {
      if (!(error instanceof StorageUnavailableError)) throw error;
      const observed = (await this.getHistory())[seq - 1];
      if (!observed) throw error;
      return confirm(observed);
    }
    return confirm((await this.verify({ written: { seq, id, body } }))[0]!);
  }
}

export class InMemoryWitnessStore extends VersionedWitnessStore {
  private readonly versions: WitnessVersion[] = [];
  public unavailable = false;

  protected async readVersions(onlySeq?: number) {
    if (this.unavailable) throw new StorageUnavailableError("Witness B unavailable");
    return this.versions.filter((v) => !onlySeq || v.seq === onlySeq);
  }

  protected async append(seq: number, body: string) {
    if (this.unavailable) throw new StorageUnavailableError("Witness B unavailable");
    const id = String(this.versions.length + 1);
    this.versions.push({ seq, id, body });
    return id;
  }
}
