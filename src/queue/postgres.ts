import { setTimeout as sleep } from "node:timers/promises";
import { PgBoss, type Db, type Job } from "pg-boss";
import { printKey, type PrintHandler, type PrintTask, type QueuePort, type QueueStats, type Vendor } from "./port.js";

const WORK = "print_work";
const DEAD = "print_dead";
const YEAR = 365 * 86400;
type Limit = { concurrency: number; requestsPerHour: number };
export interface PrintQueueOptions {
  schema?: string;
  limits?: Partial<Record<Vendor, Limit>>;
  expireSeconds?: number;
  retryLimit?: number;
  onError?: (error: Error) => void;
}

export class PostgresPrintQueue implements QueuePort {
  private readonly boss: PgBoss;
  private readonly schema: string;
  private readonly limits: Record<Vendor, Limit>;

  private constructor(private readonly options: PrintQueueOptions) {
    const connectionString = process.env.DATABASE_DIRECT_URL?.trim() || process.env.DATABASE_URL?.trim();
    if (!connectionString) throw new Error("Missing direct Postgres connection");
    this.schema = options.schema ?? "print_queue";
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(this.schema)) throw new Error("Invalid queue schema");
    this.limits = {
      prodigi: options.limits?.prodigi ?? { concurrency: 4, requestsPerHour: 1000 },
      cardly: options.limits?.cardly ?? { concurrency: 2, requestsPerHour: 500 },
    };
    for (const { concurrency, requestsPerHour } of Object.values(this.limits)) {
      if (![concurrency, requestsPerHour].every(n => Number.isSafeInteger(n) && n > 0))
        throw new Error("Invalid vendor limits");
    }
    this.boss = new PgBoss({ connectionString, schema: this.schema, superviseIntervalSeconds: 2, monitorIntervalSeconds: 2 });
    this.boss.on("error", () => options.onError?.(new Error("Print queue database error")));
  }

  static async open(options: PrintQueueOptions = {}) {
    let queue: PostgresPrintQueue | undefined;
    try {
      queue = new PostgresPrintQueue(options);
      await queue.initialize();
      return queue;
    } catch {
      await queue?.boss.stop().catch(() => {});
      throw new Error("Print queue unavailable. Check direct Postgres configuration");
    }
  }

  private async initialize() {
    await this.boss.start();
    await this.boss.createQueue(DEAD, { retryLimit: 0, retentionSeconds: YEAR, deleteAfterSeconds: 0 });
    await this.boss.createQueue(WORK, {
      policy: "exclusive", deadLetter: DEAD, retryLimit: this.options.retryLimit ?? 10,
      retryDelay: 2, retryBackoff: true, retryDelayMax: 1800,
      expireInSeconds: this.options.expireSeconds ?? 180, heartbeatSeconds: 30,
      retentionSeconds: YEAR,
    });
    await this.boss.getDb().executeSql(`CREATE TABLE IF NOT EXISTS ${this.schema}.vendor_rate (
      vendor text PRIMARY KEY, available_at timestamptz NOT NULL
    )`);
  }

  enqueue(task: PrintTask) {
    return this.schedule(task, new Date());
  }

  async schedule(task: PrintTask, at: Date) {
    return this.send(task, at);
  }

  private async send(task: PrintTask, at: Date, db?: Db) {
    const key = printKey(task);
    if (!Number.isFinite(at.getTime())) throw new Error("Invalid schedule time");
    // Keep a permanent, reference-only tombstone for one-shot operations. Polls
    // get fresh ids and the exclusive singleton index covers all live attempts.
    const once = task.type !== "print.reconcile";
    const id = await this.boss.send(WORK, task, {
      ...(once && { id: key.slice(0, 32), deleteAfterSeconds: 0 }),
      db, singletonKey: key, startAfter: at, group: { id: task.vendor, tier: task.vendor },
    });
    return id !== null;
  }

  private async transaction<T>(run: (db: Db) => Promise<T>) {
    const tx = await this.boss.getDb().beginTransaction!();
    try {
      const result = await run(tx.db);
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    }
  }

  async cancel(task: PrintTask) {
    return this.transaction(async db => {
      const { rows } = await db.executeSql(`SELECT id FROM ${this.schema}.job
        WHERE name=$1 AND singleton_key=$2 AND state < 'active' FOR UPDATE`, [WORK, printKey(task)]);
      return rows.length > 0 && (await this.boss.cancel(WORK, rows[0].id, { db })).affected === 1;
    });
  }

  async stats(): Promise<QueueStats> {
    const { rows } = await this.boss.getDb().executeSql(`
      SELECT count(*) FILTER (WHERE name=$1 AND state<'active')::int pending,
        count(*) FILTER (WHERE name=$1 AND state='active')::int active,
        count(*) FILTER (WHERE name=$1 AND state='retry')::int retrying,
        count(*) FILTER (WHERE name=$2)::int dead,
        count(*) FILTER (WHERE state='active' AND
          (started_on + expire_seconds * interval '1 second' < now()
           OR heartbeat_on + heartbeat_seconds * interval '1 second' < now()))::int stuck,
        greatest(0, extract(epoch FROM now() - min(start_after)
          FILTER (WHERE name=$1 AND state<'active')))::int "oldestPendingSeconds"
      FROM ${this.schema}.job WHERE name=$2 OR (name=$1 AND state<='active')`, [WORK, DEAD]);
    return rows[0];
  }

  // Reserve capacity in Postgres, shared by all worker processes. Cancellation
  // budgets both the availability check and the optional action.
  private async throttle({ data, signal }: Job<PrintTask>) {
    const interval = (data.type === "print.cancel" ? 2 : 1) * 3600000 / this.limits[data.vendor].requestsPerHour;
    const { rows } = await this.boss.getDb().executeSql(`
      INSERT INTO ${this.schema}.vendor_rate AS r VALUES ($1, clock_timestamp() + $2 * interval '1 ms')
      ON CONFLICT (vendor) DO UPDATE SET available_at =
        greatest(r.available_at, clock_timestamp()) + $2 * interval '1 ms'
      RETURNING extract(epoch FROM available_at - clock_timestamp()) * 1000 - $2 AS wait`,
      [data.vendor, interval]);
    const delay = Math.ceil(Number(rows[0].wait));
    if (delay > 0) await sleep(delay, undefined, { signal });
    signal.throwIfAborted();
  }

  async work(handle: PrintHandler) {
    const { prodigi, cardly } = this.limits;
    await this.boss.work<PrintTask>(WORK, {
      pollingIntervalSeconds: 0.5, burstWhenBatchFull: true,
      localConcurrency: prodigi.concurrency + cardly.concurrency,
      groupConcurrency: { default: 1, tiers: { prodigi: prodigi.concurrency, cardly: cardly.concurrency } },
    }, async ([job]) => {
      if (!job) return;
      try {
        await this.throttle(job);
        const next = await handle(job.data, printKey(job.data), job.signal);
        if (next) {
          if (job.data.type !== "print.reconcile") throw new Error("Only polls can repeat");
          await this.transaction(async db => {
            const result = await this.boss.complete(WORK, job, null, { db });
            if (result.affected && !await this.send(job.data, next, db)) throw new Error("Poll conflict");
          });
        }
      } catch (error) {
        // Never put raw exception text (URLs, bodies or credentials) in pg-boss.
        if (error instanceof Error && "retryAfterMs" in error && typeof error.retryAfterMs === "number") {
          await this.transaction(async db => {
            const result = await this.boss.fail(WORK, job, "Vendor throttled", { db });
            if (result.affected) await db.executeSql(`UPDATE ${this.schema}.job
              SET start_after=greatest(start_after, now() + $2 * interval '1 ms')
              WHERE name=$3 AND id=$1 AND state='retry'`, [job.id, error.retryAfterMs, WORK]);
          });
          return;
        }
        throw new Error("Print attempt failed");
      }
    });
  }

  async stop() {
    await this.boss.offWork(WORK, { wait: true });
    await this.boss.stop({ graceful: true });
  }
}
