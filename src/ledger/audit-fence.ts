import { randomUUID } from "node:crypto";
import { LedgerIntegrityError, RecoveryFailClosedError, WitnessRegressionError, WitnessForkError } from "./errors.js";
import { PreconditionFailedError, type ConditionalObjectStore, type StoredObject } from "./wal.js";

const key = "audit/fence.json";

export class AuditFencedError extends RecoveryFailClosedError {
  constructor(observed: StoredObject) {
    const reason = observed.body.startsWith("regression/") ? "Witness B regressed" :
      observed.body.startsWith("fork/") ? "Witness B fork" : "ledger integrity failure";
    super("Full audit required after " + reason);
  }
}

/** A successful audit may retire only the failure it saw before reading B. */
export class AuditFence {
  constructor(private readonly log: ConditionalObjectStore) {}

  read() { return this.log.get(key); }

  async check() {
    const marker = await this.read();
    if (marker) throw new AuditFencedError(marker);
  }

  async raise(error: LedgerIntegrityError) {
    const reason = error instanceof WitnessRegressionError ? "regression" : error instanceof WitnessForkError ? "fork" : "integrity";
    const body = reason + "/" + randomUUID();
    for (let attempt = 0; attempt < 32; attempt++) {
      const old = await this.read();
      try {
        if (old) await this.log.putIfMatch(key, body, old.etag);
        else await this.log.putIfAbsent(key, body);
        return;
      } catch (error) {
        if (!(error instanceof PreconditionFailedError)) throw error;
      }
    }
    throw new RecoveryFailClosedError("Audit fence contention");
  }

  async clear(observed: StoredObject | null) {
    if (observed) await this.log.deleteIfMatch(key, observed.etag);
    await this.check();
  }
}
