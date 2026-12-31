/** A limit on what one run may read from both stores together, retries and second looks included. */
import { setTimeout as delay } from "node:timers/promises";
import { StorageResponseError, type StorageRuntime } from "../storage/index.js";

export interface Limits {
  /** GET attempts, listing pages included. */
  requests: number;
  pages: number;
  /** Response bytes. */
  bytes: number;
  /** Requests in flight, each until its response body has been read. */
  concurrent: number;
  /** One deadline for the whole run, from when the stores are built to the end of the last response. */
  milliseconds: number;
}

export const LIMITS: Limits = {
  requests: 100_000, pages: 2_000, bytes: 512 * 1024 * 1024, concurrent: 16, milliseconds: 15 * 60_000,
};

export const SPENT = ["requests", "pages", "bytes", "time"] as const;
export type Spent = typeof SPENT[number];

/** A response error, so the S3 client passes it on instead of trying again. */
export class ReadBudgetError extends StorageResponseError {
  override name = "ReadBudgetError";
  constructor() {
    super("Read budget reached");
  }
}

export function budgeted(runtime: StorageRuntime, limits: Limits) {
  const inner = runtime.fetch ?? fetch;
  const pause = runtime.sleep ?? ((ms: number) => delay(ms));
  const now = () => (runtime.now?.() ?? new Date()).getTime();
  const started = now();
  let spent: Spent | null = null;
  let requests = 0;
  let pages = 0;
  let bytes = 0;
  let active = 0;
  let expired = false;
  let closed = false;
  const waiting: Array<() => void> = [];
  /** Ends one response body that is still being read. */
  const open = new Set<() => void>();

  // Cuts off whatever is in flight or waiting: at the deadline, and when the run is over.
  const cut = new AbortController();
  const over = new Promise<never>((_, reject) => {
    cut.signal.addEventListener("abort", () => reject(new ReadBudgetError()), { once: true });
  });
  over.catch(() => {});
  const abort = () => {
    cut.abort();
    for (const wake of waiting.splice(0)) wake();
  };
  const timer = setTimeout(() => {
    expired = true;
    abort();
  }, Math.min(limits.milliseconds, 2 ** 31 - 1));

  const late = () => expired || now() - started > limits.milliseconds;
  const stop = (reason: Spent): never => {
    spent ??= reason;
    if (reason === "time") abort();
    throw new ReadBudgetError();
  };
  /** Nothing starts after the run is over, the budget is spent or the deadline is past. */
  const check = () => {
    if (closed) throw new ReadBudgetError();
    if (spent) stop(spent);
    if (late()) stop("time");
  };

  async function slot() {
    while (active >= limits.concurrent) {
      check();
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      active--;
      waiting.shift()?.();
    };
  }

  /** Counts a response body and keeps its request in flight until it has all been read. */
  function read(body: ReadableStream<Uint8Array>, release: () => void) {
    const reader = body.getReader();
    const end = () => {
      open.delete(end);
      release();
      void reader.cancel().catch(() => {});
    };
    open.add(end);
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await Promise.race([reader.read(), over]);
          if (late()) stop("time");
          if (done) {
            end();
            controller.close();
            return;
          }
          bytes += value.byteLength;
          if (bytes > limits.bytes) stop("bytes");
          controller.enqueue(value);
        } catch (error) {
          end();
          controller.error(error);
        }
      },
      cancel: end,
    }, { highWaterMark: 0 });
  }

  async function send(request: Request): Promise<Response> {
    const release = await slot();
    try {
      check();
      if (++requests > limits.requests) stop("requests");
      const query = new URL(request.url).searchParams;
      if ((query.has("list-type") || query.has("versions")) && ++pages > limits.pages) stop("pages");
      const sent = inner(new Request(request, { signal: AbortSignal.any([request.signal, cut.signal]) }));
      let response: Response;
      try {
        response = await Promise.race([sent, over]);
      } catch (error) {
        // A fetch that ignores the signal may still answer: its body is dropped.
        sent.then((answer) => answer.body?.cancel()).catch(() => {});
        if (late()) stop("time");
        throw error;
      }
      if (late()) stop("time");
      if (!response.body) {
        release();
        return response;
      }
      return new Response(read(response.body, release), { status: response.status, headers: response.headers });
    } catch (error) {
      release();
      throw error;
    }
  }

  /** A wait between reads, the client's own back-off included, counts against the same deadline. */
  async function sleep(ms: number) {
    check();
    if (now() - started + ms > limits.milliseconds) stop("time");
    await Promise.race([pause(ms), over]);
    check();
  }

  return {
    runtime: { ...runtime, fetch: send, sleep } satisfies StorageRuntime,
    sleep,
    /** Also true when the deadline passed after the last request. */
    spent: (): Spent | null => spent ?? (late() ? "time" : null),
    /** Called before the report is made: what is still running is cut off and nothing more is sent. */
    close() {
      closed = true;
      clearTimeout(timer);
      abort();
      for (const end of [...open]) end();
    },
  };
}
