import { randomUUID } from "node:crypto";
import { ReconcileBusyError, UnwitnessedPrefixError, WitnessBusyError } from "../ledger/errors.js";
import { acquireCheckpointLock } from "../ledger/lease.js";
import type { ConditionalObjectStore, TwoPhaseLedger } from "../ledger/wal.js";
import type { CardLedger } from "./ledger.js";

/** Records between two checkpoints, as docs/storage/WITNESS-B-DESIGN.md asks. */
export const CHECKPOINT_EVERY = 500;
const CHECK_MS = 5 * 60_000;
const MAX_WAIT_MS = 60 * 60_000;
const TRIES = 5;

/** `records` is how many the newest checkpoint does not cover. Absent if the ledger could not say. */
type Event =
  | { checkpoint: "issued"; sequence: number; ms: number }
  /** Another process is at it, or its lock has not ended yet. */
  | { checkpoint: "busy"; records?: number }
  | { checkpoint: "failed"; failure: string; records?: number };

/** Issues the ledger's checkpoints, next to the cards that make them necessary. See docs/cards/README.md. */
export class CheckpointIssuer {
  /** What the newest checkpoint of this process covers. The locator can be behind it. */
  private covered = 0;
  private failures = 0;

  constructor(
    private readonly ledger: Pick<TwoPhaseLedger, "checkpointPosition" | "writeBaselineCheckpoint">,
    private readonly locks: ConditionalObjectStore,
    private readonly cards: Pick<CardLedger, "quietly">,
    private readonly onEvent: (event: Event) => unknown = () => {},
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
      records = await this.records();
      if (records >= CHECKPOINT_EVERY) await this.issue();
      this.failures = 0;
    } catch (error) {
      const behind = records !== undefined && { records };
      if (error instanceof ReconcileBusyError) return this.report({ checkpoint: "busy", ...behind });
      this.failures++;
      this.report({ checkpoint: "failed", failure: error instanceof Error ? error.constructor.name : "unknown", ...behind });
    }
  }

  private report(event: Event): void {
    // A log that cannot be written must not end the worker.
    try { void Promise.resolve(this.onEvent(event)).catch(() => {}); } catch {}
  }

  private async records(): Promise<number> {
    const { witnessedSeq, coveredSeq } = await this.patiently(() => this.ledger.checkpointPosition());
    return witnessedSeq - Math.max(coveredSeq, this.covered);
  }

  private async issue(): Promise<void> {
    const lock = await acquireCheckpointLock(this.locks, this.now);
    try {
      // Another process may have issued one just before.
      if (await this.records() < CHECKPOINT_EVERY) return;
      const started = this.now().getTime();
      const { seq, snapshot } = await this.write(() => lock.check());
      this.covered = snapshot.checkpoint_seq;
      this.report({ checkpoint: "issued", sequence: seq, ms: this.now().getTime() - started });
    } finally {
      // If this fails, the lock ends by itself.
      await lock.release().catch(() => {});
    }
  }

  private write(stillLocked: () => void) {
    const opId = `checkpoint-${randomUUID()}`;
    // An epoch of 0 never raises the ledger's. It uses its own. What a failed call leaves behind is aborted or completed by the next
    // one, under a name of its own.
    return this.patiently(() => this.ledger.writeBaselineCheckpoint(0, opId, stillLocked));
  }

  /**
   * The ledger refuses a checkpoint while any card is halfway recorded, which is most of the time when many are made, and B cannot be read
   * while records keep coming. The first try has usually read the whole log, so the next ones are quick, and new cards of this process
   * wait for them. Nothing else is tried again here.
   */
  private async patiently<T>(attempt: () => Promise<T>): Promise<T> {
    const halfway = (error: unknown) => {
      if (!(error instanceof UnwitnessedPrefixError || error instanceof WitnessBusyError)) throw error;
    };
    try { return await attempt(); } catch (error) { halfway(error); }
    return this.cards.quietly(async () => {
      for (let tries = 2; tries < TRIES; tries++) {
        try { return await attempt(); } catch (error) { halfway(error); }
      }
      return attempt();
    });
  }
}
