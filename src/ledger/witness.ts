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
  if (!parsed.success || !Number.isSafeInteger(parsed.data.seq) || parsed.data.seq < 1) {
    throw new RecoveryFailClosedError("Invalid Witness B record");
  }
  return parsed.data;
}

function fork(): never {
  throw new RecoveryFailClosedError("Witness B fork");
}

/** Shared verification for append-only stores. Version order and wall time carry no authority. */
export abstract class VersionedWitnessStore implements WitnessStore {
  protected abstract readVersions(): Promise<WitnessVersion[]>;
  protected abstract append(seq: number, body: string): Promise<string>;

  private async verify(written?: WitnessVersion): Promise<WitnessHead[]> {
    const versions = await this.readVersions();
    const records = new Map<number, { hash: string; body: string }>();
    let found = false;
    for (const { seq, id, body } of versions) {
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
    for (let seq = 1; seq <= records.size; seq++) {
      const version = records.get(seq);
      if (!version) throw new RecoveryFailClosedError("Witness B gap");
      const { body } = version;
      let record: WitnessHead;
      try {
        record = parseHead(JSON.parse(body));
      } catch {
        throw new RecoveryFailClosedError("Invalid Witness B record");
      }
      if (seq !== record.seq || canonicalJson(record) !== body) {
        throw new RecoveryFailClosedError("Invalid Witness B key or noncanonical record");
      }
      history.push(record);
    }
    return history;
  }

  async getHistory() {
    return this.verify();
  }

  async getHead() {
    return (await this.getHistory()).at(-1) ?? null;
  }

  async commitHead(next: WitnessHead) {
    const record = parseHead(next);
    const { seq } = record;
    const body = canonicalJson(record);
    const head = await this.getHead();
    const current = head?.seq ?? 0;
    if (seq < current) throw new PreconditionFailedError("Witness B sequence regression");
    if (seq > current + 1) throw new RecoveryFailClosedError("Witness B gap");
    if (head && seq === current) {
      if (canonicalJson(head) !== body) fork();
      return head;
    }
    const id = await this.append(seq, body);
    const verified = await this.verify({ seq, id, body });
    return verified[seq - 1]!;
  }
}

export class InMemoryWitnessStore extends VersionedWitnessStore {
  private readonly versions: WitnessVersion[] = [];
  public unavailable = false;

  protected async readVersions() {
    if (this.unavailable) throw new RecoveryFailClosedError("Witness B unavailable");
    return this.versions.slice();
  }

  protected async append(seq: number, body: string) {
    if (this.unavailable) throw new RecoveryFailClosedError("Witness B unavailable");
    const id = String(this.versions.length + 1);
    this.versions.push({ seq, id, body });
    return id;
  }
}
