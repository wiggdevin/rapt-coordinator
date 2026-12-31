import { randomUUID } from "node:crypto";
import { ConditionalRequestConflictError, LedgerIntegrityError, RecoveryFailClosedError, WitnessRegressionError, WitnessForkError } from "./errors.js";
import { PreconditionFailedError, type ConditionalObjectStore } from "./wal.js";

type Marker = { body: string; etag?: string };
const key = "audit/fence.json";

export class AuditFencedError extends RecoveryFailClosedError {
  constructor(observed: Marker) {
    const reason = observed.body.startsWith("regression/") ? "Witness B regressed" :
      observed.body.startsWith("fork/") ? "Witness B fork" : "ledger integrity failure";
    super("Full audit required after " + reason);
  }
}

/** A successful audit may retire only the failure it saw before reading B. */
export class AuditFence {
  private pending?: Marker;

  constructor(private readonly log: ConditionalObjectStore) {}

  async read(): Promise<Marker | null> {
    // An interrupted publication remains binding locally. Retry it on the
    // next check, even if the store still has no visible marker.
    const pending = this.pending;
    if (pending) {
      try { await this.persist(pending); }
      catch { return pending; }
    }
    const stored = await this.log.get(key);
    return this.pending ?? stored;
  }

  async check() {
    const marker = await this.read();
    if (marker) throw new AuditFencedError(marker);
  }

  async raise(error: LedgerIntegrityError) {
    const reason = error instanceof WitnessRegressionError ? "regression" : error instanceof WitnessForkError ? "fork" : "integrity";
    const marker = { body: reason + "/" + randomUUID() };
    this.pending = marker;
    await this.persist(marker);
  }

  private async persist(marker: Marker) {
    const { body } = marker;
    for (let attempt = 0; attempt < 32; attempt++) {
      const old = await this.log.get(key);
      if (this.pending !== marker) return;
      try {
        if (old) await this.log.putIfMatch(key, body, old.etag);
        else await this.log.putIfAbsent(key, body);
        if (this.pending === marker) this.pending = undefined;
        return;
      } catch (error) {
        if (!(error instanceof PreconditionFailedError || error instanceof ConditionalRequestConflictError)) throw error;
      }
    }
    throw new RecoveryFailClosedError("Audit fence contention");
  }

  async clear(observed: Marker | null) {
    if (observed) {
      if (!observed.etag) throw new AuditFencedError(observed);
      await this.log.deleteIfMatch(key, observed.etag);
    }
    await this.check();
  }
}
