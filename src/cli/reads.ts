/** Reads of single objects. One that fails does not stop the run. */
import type { ConditionalObjectStore } from "../ledger/wal.js";
import { isEncodingError, record } from "./classify.js";
import type { Collector } from "./report.js";

/** After this many failed reads the rest are not tried: the workflow job has a time limit. */
export const MAX_FAILED_READS = 20;

/** `body` is null when the object's bytes are not text. */
export type ReadObject = { body: string | null };

export class Reads {
  /** Objects that were not read. A check that needs all of them cannot be made. */
  missed = 0;
  private abandoned = false;

  constructor(private readonly logA: ConditionalObjectStore, private readonly out: Collector) {}

  /** Null when the object is absent, undefined when it was not read. */
  async get(key: string, seq?: number): Promise<ReadObject | null | undefined> {
    if (this.missed >= MAX_FAILED_READS) {
      if (!this.abandoned) this.out.unknown("reads_abandoned");
      this.abandoned = true;
      this.missed++;
      return undefined;
    }
    try {
      const stored = await this.logA.get(key);
      return stored && { body: stored.body };
    } catch (error) {
      if (isEncodingError(error)) return { body: null };
      this.missed++;
      record(this.out, error, "", seq);
      return undefined;
    }
  }
}
