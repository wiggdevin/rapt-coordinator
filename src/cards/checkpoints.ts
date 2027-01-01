import { randomUUID } from "node:crypto";
import { ReconcileBusyError, RecoveryFailClosedError } from "../ledger/errors.js";
import { acquireCheckpointLock } from "../ledger/lease.js";
import { PreconditionFailedError, type ConditionalObjectStore, type TwoPhaseLedger } from "../ledger/wal.js";

/** Records between two checkpoints, as docs/storage/WITNESS-B-DESIGN.md asks. */
export const CHECKPOINT_EVERY = 500;
const CHECK_MS = 5 * 60_000;
const MAX_WAIT_MS = 60 * 60_000;
const TRIES = 5;

type Event =
  | { checkpoint: "issued"; sequence: number; ms: number }
  /** `records` since the last checkpoint. Absent if the ledger could not say. */
  | { checkpoint: "failed"; failure: string; records?: number };

/** Issues the ledger's checkpoints, next to the cards that make them necessary. See docs/cards/README.md. */
export class CheckpointIssuer {
  /** Kept until it is committed or can no longer be, so that a next try goes on with what this one has written. */
  private opId?: string;
  /** What this process issued last. The locator can be behind it, or name something else. */
  private issued = 0;
  private failures = 0;

  constructor(
    private readonly ledger: Pick<TwoPhaseLedger, "checkpointPosition" | "writeBaselineCheckpoint">,
    private readonly locks: ConditionalObjectStore,
    private readonly onEvent: (event: Event) => void = () => {},
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Checks for as long as something else keeps the process alive. */
  start(): void {
    const wait = Math.min(CHECK_MS * 2 ** this.failures, MAX_WAIT_MS);
    setTimeout(() => void this.check().finally(() => this.start()), wait).unref();
  }

  /** Issues a checkpoint if one is due. Never throws: a failure is reported, and the next check tries again. */
  async check(): Promise<void> {
    let records: number | undefined;
    try {
      // Reading the position first matters: it refuses a fenced ledger, while a full audit would take the fence down.
      records = await this.records();
      if (records >= CHECKPOINT_EVERY) await this.issue();
      this.failures = 0;
    } catch (error) {
      if (error instanceof ReconcileBusyError) return;
      this.failures++;
      this.onEvent({ checkpoint: "failed", failure: error instanceof Error ? error.constructor.name : "unknown", ...(records !== undefined && { records }) });
    }
  }

  private async records(): Promise<number> {
    const { witnessedSeq, checkpointSeq } = await this.ledger.checkpointPosition();
    return witnessedSeq - Math.max(checkpointSeq, this.issued);
  }

  /**
   * The ledger refuses while any card is halfway recorded, which is most of the time when many are made. The first try has read the
   * whole log, so the next one costs little. Anything with a name of its own (storage, a fence, damage) is not tried again here.
   */
  private async write(opId: string) {
    for (let tries = 1; ; tries++) {
      try {
        return await this.ledger.writeBaselineCheckpoint(0, opId);
      } catch (error) {
        if (tries === TRIES || !(error instanceof Error) || error.constructor !== RecoveryFailClosedError) throw error;
      }
    }
  }

  private async issue(): Promise<void> {
    const lock = await acquireCheckpointLock(this.locks, this.now);
    try {
      // Another process may have issued one just before.
      if (await this.records() < CHECKPOINT_EVERY) return;
      const started = this.now().getTime();
      this.opId ??= `checkpoint-${randomUUID()}`;
      // An epoch of 0 never raises the ledger's. It uses its own.
      const { seq } = await this.write(this.opId);
      this.opId = undefined;
      this.issued = seq;
      this.onEvent({ checkpoint: "issued", sequence: seq, ms: this.now().getTime() - started });
    } catch (error) {
      // Aborted by another issuer, or void since an epoch: this name may never be committed again.
      if (error instanceof PreconditionFailedError) this.opId = undefined;
      throw error;
    } finally {
      // If this fails, the lock ends by itself.
      await lock.release().catch(() => {});
    }
  }
}
