import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { PgBoss, type Db, type JobWithMetadata, type JobResult } from "pg-boss";
import { failure, PrintHttpError, UncertainCancel } from "../print/http.js";
import { AcceptancePending } from "../print/pipeline.js";
import { priority, printKey, type PrintHandler, type PrintTask, type QueuePort, type QueueStats, type Vendor } from "./port.js";

const WORK = "print_work";
const DEAD = "print_dead";
const HOUR = 3600000;
const YEAR = 365 * 86400;
class Cooldown extends Error {
  readonly delay: number;
  constructor(delay: number) {
    super("cooldown");
    this.delay = Math.max(0, Math.min(HOUR, Math.ceil(delay)));
  }
}
function progress(job: JobWithMetadata<PrintTask>) {
  const output = job.output as { deferrals?: number; internalAlerted?: boolean; cancelAlerted?: boolean; replay?: boolean } | null;
  return {
    replay: output?.replay === true, deferrals: output?.deferrals ?? 0,
    internalAlerted: output?.internalAlerted === true, cancelAlerted: output?.cancelAlerted === true,
  };
}

type Limit = { concurrency: number; requestsPerHour: number };
export interface PrintQueueOptions {
  schema?: string;
  max?: number;
  schedule?: boolean;
  reindex?: boolean;
  monitorIntervalSeconds?: number;
  superviseIntervalSeconds?: number;
  stopTimeoutMs?: number;
  limits?: Partial<Record<Vendor, Limit>>;
  expireSeconds?: number;
  retryLimit?: number;
  onError?: (error: Error) => void;
}

function isDirectUrl(url: URL) {
  if (!["postgres:", "postgresql:"].includes(url.protocol)) return false;
  const validPorts = (value: string) => value.split(",").every(port =>
    /^\d+$/.test(port) && ![6432, 6543].includes(Number(port)));
  const validHost = (value: string) => !!value.trim() && !/-pooler\.|\uFFFD|%(?![a-f\d]{2})/i.test(value);
  // pg decodes the authority, then uses a lowercase host query option in preference.
  let host: string;
  try { host = decodeURIComponent(url.hostname); } catch { return false; }
  if (host && !validHost(host)) return false;
  if (!host && !url.searchParams.get("host")) return false;
  if (url.port && !validPorts(url.port)) return false;
  for (const [name, value] of url.searchParams) {
    if (/^port$/i.test(name) && !validPorts(value)) return false;
    if (/^host$/i.test(name) && !validHost(value)) return false;
    if (/^pgbouncer$/i.test(name) && /^(true|1)$/i.test(value.trim())) return false;
    if (/^pool_mode$/i.test(name) && /^transaction$/i.test(value.trim())) return false;
  }
  return !!(url.port || url.searchParams.get("port")) || validPorts(process.env.PGPORT || "5432");
}

function isDirectPostgres(raw: string | undefined) {
  if (!raw) return false;
  const url = URL.parse(raw);
  if (!url || !isDirectUrl(url)) return false;

  // pg-connection-string rewrites the entire URL on spaces or malformed escapes.
  // Refuse a rewrite that changes which host or port option reaches the driver.
  if (!/ |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(raw)) return true;
  let rewritten: URL | null;
  try { rewritten = URL.parse(encodeURI(raw).replace(/%25(\d\d)/g, "%$1")); }
  catch { return false; }
  if (!rewritten || !isDirectUrl(rewritten)) return false;
  return url.hostname === rewritten.hostname && url.port === rewritten.port &&
    url.searchParams.getAll("host").at(-1) === rewritten.searchParams.getAll("host").at(-1) &&
    url.searchParams.getAll("port").at(-1) === rewritten.searchParams.getAll("port").at(-1);
}

export class PostgresPrintQueue implements QueuePort {
  private readonly stopping = new AbortController();
  private readonly boss: PgBoss;
  private readonly schema: string;
  private readonly limits: Record<Vendor, Limit>;

  private constructor(private readonly options: PrintQueueOptions) {
    const direct = process.env.DATABASE_DIRECT_URL?.trim();
    const connectionString = direct || process.env.DATABASE_URL?.trim();
    if ((!direct && process.env.NODE_ENV === "production") || !isDirectPostgres(connectionString))
      throw new Error("Direct Postgres connection required");
    this.schema = options.schema ?? "print_queue";
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(this.schema)) throw new Error("Invalid queue schema");
    this.limits = {
      prodigi: options.limits?.prodigi ?? { concurrency: 4, requestsPerHour: 700 },
      cardly: options.limits?.cardly ?? { concurrency: 2, requestsPerHour: 500 },
    };
    for (const { concurrency, requestsPerHour } of Object.values(this.limits)) {
      if (![concurrency, requestsPerHour].every(n => Number.isSafeInteger(n) && n > 0))
        throw new Error("Invalid vendor limits");
    }
    const expiry = options.expireSeconds ?? 300;
    const timeout = options.stopTimeoutMs ?? 30000;
    if (!Number.isSafeInteger(expiry) || expiry < 1 || !Number.isSafeInteger(timeout) || timeout < 1000)
      throw new Error("Invalid print worker options");
    // The longest path is lookup + actions + cancel + confirmation.
    if (Object.values(this.limits).some(l => 4 * l.concurrency * 3600 / l.requestsPerHour >= expiry / 2))
      throw new Error("Vendor limits incompatible with job expiry");
    const { max = 10, schedule = false, reindex = false, superviseIntervalSeconds, monitorIntervalSeconds } = options;
    if (!Number.isSafeInteger(max) || max < 1)
      throw new Error("Invalid print worker options");
    try {
      this.boss = new PgBoss({ connectionString, schema: this.schema, max, schedule, reindex,
        ...(superviseIntervalSeconds !== undefined && { superviseIntervalSeconds }),
        ...(monitorIntervalSeconds !== undefined && { monitorIntervalSeconds }) });
    } catch { throw new Error("Invalid Postgres worker configuration"); }
    this.boss.on("error", () => options.onError?.(new Error("Print queue database error")));
  }

  static async open(options: PrintQueueOptions = {}) {
    const queue = new PostgresPrintQueue(options);
    try {
      await queue.initialize();
      return queue;
    } catch {
      await queue.boss.stop().catch(() => {});
      throw new Error("Print queue unavailable. Check direct Postgres configuration");
    }
  }

  private async initialize() {
    await this.boss.start();
    await this.boss.createQueue(DEAD, { retryLimit: 0, retentionSeconds: YEAR, deleteAfterSeconds: 0 });
    await this.boss.createQueue(WORK, {
      policy: "exclusive", deadLetter: DEAD, retryLimit: this.options.retryLimit ?? 20,
      retryDelay: 2, retryBackoff: true, retryDelayMax: 3600,
      expireInSeconds: this.options.expireSeconds ?? 300, heartbeatSeconds: 30,
      retentionSeconds: YEAR,
    });
    await this.transaction(async db => {
      await db.executeSql("SELECT pg_advisory_xact_lock(hashtext($1))", [this.schema + ".vendor_rate"]);
      await db.executeSql(`CREATE TABLE IF NOT EXISTS ${this.schema}.vendor_rate (
        vendor text PRIMARY KEY, available_at timestamptz NOT NULL
      )`);
      await db.executeSql(`ALTER TABLE ${this.schema}.vendor_rate ADD COLUMN IF NOT EXISTS
        blocked_until timestamptz NOT NULL DEFAULT 'epoch'`);
    });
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
      db, priority: priority[task.type], singletonKey: key, startAfter: at, group: { id: task.vendor, tier: task.vendor },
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
        WHERE name=$1 AND singleton_key=$2 AND state='created' AND started_on IS NULL
          AND retry_count=0 AND source_root_id IS NULL FOR UPDATE`, [WORK, printKey(task)]);
      return rows.length > 0 && (await this.boss.cancel(WORK, rows[0].id, { db })).affected === 1;
    });
  }

  async stats(): Promise<QueueStats> {
    const { rows } = await this.boss.getDb().executeSql(`
      SELECT count(*) FILTER (WHERE name=$1 AND state='created')::int pending,
        count(*) FILTER (WHERE name=$1 AND state='active')::int active,
        count(*) FILTER (WHERE name=$1 AND state='retry')::int retrying,
        count(*) FILTER (WHERE name=$2 AND state<'active' AND source_name=$1)::int dead,
        count(*) FILTER (WHERE name=$2 AND state='failed' AND output->>'reason'='redrive_conflict')::int "redriveConflicts",
        count(*) FILTER (WHERE name=$1 AND state='active' AND
          (started_on + expire_seconds * interval '1 second' < now()
           OR heartbeat_on + heartbeat_seconds * interval '1 second' < now()))::int stuck,
        greatest(0, extract(epoch FROM now() - min(start_after)
          FILTER (WHERE name=$1 AND state<'active')))::int "oldestPendingSeconds"
      FROM ${this.schema}.job WHERE name IN ($1,$2)
        AND state IN ('created','retry','active','failed')`, [WORK, DEAD]);
    return rows[0];
  }

  /** Shared callback read gate. The row key is a digest, never the callback URL or token. */
  async claimCallback(vendorOrderId: string): Promise<boolean> {
    const digest = createHash("sha256").update(vendorOrderId).digest("hex");
    const result = await this.boss.getDb().executeSql(`
      INSERT INTO ${this.schema}.vendor_rate AS r (vendor, available_at)
      VALUES ($1, clock_timestamp() + interval '30 seconds')
      ON CONFLICT (vendor) DO UPDATE SET available_at=excluded.available_at
      WHERE r.available_at <= clock_timestamp() RETURNING 1`, ["callback-" + digest]);
    // Commit the claim before acquiring any other callback row lock.
    await this.boss.getDb().executeSql(`DELETE FROM ${this.schema}.vendor_rate WHERE vendor IN (
      SELECT vendor FROM ${this.schema}.vendor_rate WHERE vendor LIKE 'callback-%' AND available_at <= now()
      ORDER BY vendor LIMIT 100 FOR UPDATE SKIP LOCKED)`);
    return result.rows.length === 1;
  }

  async redrive(task: PrintTask) {
    printKey(task);
    return this.boss.redrive(DEAD, { sourceName: WORK, data: task, limit: 1 });
  }

  private async checkBlock(vendor: Vendor, tx?: Db) {
    const { rows } = await (tx ?? this.boss.getDb()).executeSql(`SELECT
      extract(epoch FROM greatest(blocked_until, clock_timestamp()) - clock_timestamp()) * 1000 AS blocked
      FROM ${this.schema}.vendor_rate WHERE vendor=$1 ${tx ? "FOR SHARE" : ""}`, [vendor]);
    const blocked = Number(rows[0]?.blocked ?? 0);
    if (blocked > 0) throw new Cooldown(blocked);
  }

  // A 429 can commit during the final submission check. Serialize only fetch
  // initiation with block(), never the network round trip.
  private async dispatch<T>(vendor: Vendor, start: () => Promise<T>): Promise<T> {
    let response: Promise<T> | undefined;
    try {
      await this.transaction(async db => {
        await db.executeSql("SET LOCAL idle_in_transaction_session_timeout = '5s'");
        await this.checkBlock(vendor, db);
        response = start();
        // A fast rejection can precede COMMIT. Return the original promise below.
        void response.catch(() => {});
      });
    } catch (error) {
      if (!response) throw error;
      // The request started. Preserve its outcome even if releasing the lock failed.
      this.report("internal");
    }
    return response!;
  }

  // Only reserve at the HTTP boundary. Recheck a shared cooldown after sleeping
  // so a concurrent 429 also stops requests already waiting for a slot.
  private async throttle({ data, signal, expireInSeconds }: JobWithMetadata<PrintTask>, firstRequest: boolean) {
    const waitSignal = AbortSignal.any([signal, this.stopping.signal]);
    waitSignal.throwIfAborted();
    const maxWait = expireInSeconds * 1000 / 8;
    const interval = 3600000 / this.limits[data.vendor].requestsPerHour;
    const db = this.boss.getDb();
    const { rows } = await db.executeSql(`
      INSERT INTO ${this.schema}.vendor_rate AS r (vendor, available_at)
      VALUES ($1, clock_timestamp() + $2 * interval '1 ms')
      ON CONFLICT (vendor) DO UPDATE
        SET available_at=greatest(r.available_at, clock_timestamp()) + $2 * interval '1 ms'
        WHERE r.blocked_until <= clock_timestamp()
          AND r.available_at <= clock_timestamp() + $3 * interval '1 ms'
      RETURNING extract(epoch FROM available_at - clock_timestamp()) * 1000 - $2 AS wait`,
      // Leave a slot of headroom on entry. Follow-up calls can use the
      // whole wait window so lookup cannot perpetually crowd out create.
      [data.vendor, interval, firstRequest ? maxWait - interval : maxWait]);
    // Only RETURNING a row proves that this request owns a slot. A later read
    // may shorten the deferral, but can never grant permission to send.
    if (!rows.length) {
      const { rows: [rate] } = await db.executeSql(`SELECT
        extract(epoch FROM greatest(available_at, blocked_until) - clock_timestamp()) * 1000 AS delay
        FROM ${this.schema}.vendor_rate WHERE vendor=$1`, [data.vendor]);
      throw new Cooldown(Number(rate.delay));
    }
    const delay = Math.ceil(Number(rows[0].wait));
    if (delay > 0) {
      await sleep(delay, undefined, { signal: waitSignal });
      await this.checkBlock(data.vendor);
    }
    waitSignal.throwIfAborted();
  }

  private async block(vendor: Vendor, delay: number) {
    await this.boss.getDb().executeSql(`WITH cooldown AS (
      INSERT INTO ${this.schema}.vendor_rate AS r (vendor, available_at, blocked_until)
      VALUES ($1, clock_timestamp(), clock_timestamp() + $2 * interval '1 ms')
      ON CONFLICT (vendor) DO UPDATE SET blocked_until=greatest(r.blocked_until, excluded.blocked_until)
      RETURNING blocked_until)
      UPDATE ${this.schema}.job SET start_after=cooldown.blocked_until FROM cooldown
      WHERE name=$3 AND group_id=$1 AND state<'active' AND NOT blocked AND start_after<cooldown.blocked_until`,
      [vendor, Math.min(HOUR, delay), WORK]);
  }

  // Use a new physical id so a late acknowledgement for the old claim cannot
  // complete the next one. The first row remains the one-shot tombstone.
  private async defer(job: JobWithMetadata<PrintTask>, delay: number,
    { pending = false, replay = false, uncertain = false }: { pending?: boolean; replay?: boolean; uncertain?: boolean }) {
    const alert = await this.transaction(async db => {
      const result = await this.boss.complete(WORK, job, null, { db });
      if (!result.affected) return;
      const { data, retryCount, sourceRootId, createdOn } = job;
      const id = await this.boss.send(WORK, data, {
        db, priority: priority[data.type], singletonKey: printKey(data),
        group: { id: data.vendor, tier: data.vendor },
      });
      if (!id) throw new Error("Deferral conflict");
      const { deferrals, internalAlerted, cancelAlerted, replay: priorReplay } = progress(job);
      replay ||= priorReplay || retryCount > 0;
      const state = pending || replay || this.stopping.signal.aborted ? "retry" : "created";
      await db.executeSql(`UPDATE ${this.schema}.job SET state=$3, created_on=$4, retry_count=$5,
        source_root_id=$6, start_after=clock_timestamp()+$7*interval '1 ms',
        output=$8::jsonb WHERE name=$1 AND id=$2`,
        [WORK, id, state, createdOn, retryCount, sourceRootId, delay,
          JSON.stringify({ internalAlerted, cancelAlerted: cancelAlerted || uncertain, replay, deferrals: deferrals + 1 })]);
      return uncertain && !cancelAlerted;
    });
    if (alert) this.report("uncertain_cancel");
  }

  private report(code: string) {
    try { this.options.onError?.(new Error(code)); } catch { /* Reporting cannot undo settlement. */ }
  }

  private async process(job: JobWithMetadata<PrintTask>, handle: PrintHandler): Promise<JobResult> {
    const { id } = job;
    let admitted = false, priorAdmission = false;
    try {
      // Also cover new arrivals and claims racing the bulk hold in block().
      await this.checkBlock(job.data.vendor);
      const next = await handle(job.data, printKey(job.data), job.signal, {
        replay: job.retryCount > 0 || !!job.sourceRootId || progress(job).replay, redriven: !!job.sourceRootId,
        beforeRequest: async () => {
          await this.throttle(job, !admitted);
          admitted = true;
        },
        dispatch: start => {
          // A first create blocked before fetch remains cancellable.
          admitted = priorAdmission;
          return this.dispatch(job.data.vendor, () => {
            priorAdmission = true;
            admitted = true;
            return start();
          });
        },
        reportWarning: () => this.report("vendor_attention"),
      });
      if (next) {
        if (job.data.type !== "print.reconcile") throw new Error("Only polls can repeat");
        await this.transaction(async db => {
          const result = await this.boss.complete(WORK, job, null, { db });
          if (result.affected && !await this.send(job.data, next, db)) throw new Error("Poll conflict");
        });
      }
      return { id, status: "completed" };
    } catch (error) {
      // pg-boss already owns recovery when it aborts an expired or stopped lease.
      if (job.signal.aborted) return { id, status: "failed", output: progress(job) };
      if (error instanceof Cooldown || this.stopping.signal.aborted && error instanceof Error && error.name === "AbortError") {
        // A prior request may already have changed the order, even while confirmation waits.
        await this.defer(job, error instanceof Cooldown ? error.delay : 0, { replay: admitted });
        return { id, status: "completed" };
      }
      const reason = error instanceof AcceptancePending ? error.uncertainCancel : error;
      const http = reason instanceof UncertainCancel ? reason.confirmation : reason;
      if (http instanceof PrintHttpError && (http.status === 429 || http.retryAfterMs)) {
        const hint = http.retryAfterMs;
        const delay = hint !== undefined && Number.isFinite(hint) && hint > 0 ? Math.max(1000, hint) : 60000;
        await this.block(job.data.vendor, delay);
        if (http.status === 429) {
          await this.defer(job, Math.min(HOUR, delay), { pending: true, replay: true });
          return { id, status: "completed" };
        }
      }
      // A cleanup task may beat the in-flight create. Await the binding
      // without consuming the vendor error budget or declaring false success.
      const deadline = error instanceof AcceptancePending && error.deadline !== undefined
        ? error.deadline : job.createdOn.getTime() + 8 * 3600000;
      if (error instanceof AcceptancePending && Date.now() < deadline) {
        const delay = Math.min(deadline - Date.now(), 300000, 2000 * 2 ** Math.min(8, progress(job).deferrals));
        await this.defer(job, delay, { pending: true, uncertain: !!error.uncertainCancel, replay: admitted || !!error.uncertainCancel });
        return { id, status: "completed" };
      }
      return this.failed(job, error instanceof AcceptancePending
        ? { code: "unresolved_acceptance", retry: false } : failure(error, job.retryCount));
    }
  }

  private failed(job: JobWithMetadata<PrintTask>, { code, retry }: ReturnType<typeof failure>): JobResult {
    const terminal = !retry || job.retryCount >= job.retryLimit;
    const { internalAlerted: alerted, cancelAlerted } = progress(job);
    if (terminal || (code === "internal" && !alerted)) this.report(code);
    const output = { code, ...(!terminal && (alerted || code === "internal") && { internalAlerted: true }),
      ...(!terminal && cancelAlerted && { cancelAlerted: true }) };
    return { id: job.id, status: terminal ? "deadletter" : "failed", output };
  }

  async work(handle: PrintHandler) {
    const { prodigi, cardly } = this.limits;
    await this.boss.work(WORK, {
      pollingIntervalSeconds: 0.5, burstWhenBatchFull: true, includeMetadata: true, perJobResults: true,
      localConcurrency: prodigi.concurrency + cardly.concurrency,
      groupConcurrency: { default: 1, tiers: { prodigi: prodigi.concurrency, cardly: cardly.concurrency } },
    }, async ([job]: JobWithMetadata<PrintTask>[]) => {
      if (!job) return [];
      try { return [await this.process(job, handle)]; }
      catch { return [this.failed(job, { code: "internal", retry: true })]; }
    });
  }

  async stop() {
    this.stopping.abort();
    await this.boss.stop({ graceful: true, timeout: this.options.stopTimeoutMs ?? 30000 });
  }
}
