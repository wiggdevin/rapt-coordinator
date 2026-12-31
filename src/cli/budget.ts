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

/** One attempt, from when it is sent to the end of its body. The storage client's own default. */
const ATTEMPT_MS = 15_000;

/** How long close() waits for what was cut off, so that one that never ends cannot keep a run from reporting. */
const CLOSE_GRACE_MS = 10_000;

export type Spent = "requests" | "pages" | "bytes" | "time";

/** A response error, so the S3 client passes it on instead of trying again. */
export class ReadBudgetError extends StorageResponseError {
  override name = "ReadBudgetError";
  constructor() {
    super("Read budget reached");
  }
}

/** Settles as `work` does, or throws as soon as the signal aborts, whether or not `work` ever settles. */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let drop!: () => void;
  const dropped = new Promise<never>((_, reject) => {
    drop = () => reject(signal.reason);
  });
  if (signal.aborted) drop();
  else signal.addEventListener("abort", drop);
  try {
    return await Promise.race([work, dropped]);
  } finally {
    signal.removeEventListener("abort", drop);
  }
}

export function budgeted(runtime: StorageRuntime, limits: Limits, closeGraceMs = CLOSE_GRACE_MS) {
  const inner = runtime.fetch ?? fetch;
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
  /**
   * Node stops passing an abort on once the Request that carries it has been
   * collected, so both Requests of an attempt are held until it is done with.
   */
  const held = new Set<Request[]>();

  // Cuts off whatever is in flight or waiting: at the deadline, and when the run is over.
  const cut = new AbortController();
  /** A pause ends with the run, so that no timer outlives it. */
  const pause = runtime.sleep ?? ((ms: number) => delay(ms, undefined, { signal: cut.signal }));
  /** Requests and the cancellation of bodies that have not ended yet. close() waits for all of them. */
  const unfinished = new Set<Promise<void>>();
  function follow(work: Promise<unknown>) {
    const ignore = () => {};
    const ended: Promise<void> = work.then(ignore, ignore).then(() => void unfinished.delete(ended));
    unfinished.add(ended);
  }
  /** No timer can be set for longer than this. */
  const whole = Math.min(limits.milliseconds, 2 ** 31 - 1);
  const abort = () => {
    cut.abort();
    for (const wake of waiting.splice(0)) wake();
  };
  /** The first limit to run out ends every read, not only the one that met it. */
  const exhaust = (reason: Spent) => {
    spent ??= reason;
    abort();
  };
  const timer = setTimeout(() => {
    expired = true;
    exhaust("time");
  }, whole);

  const late = () => expired || now() - started > limits.milliseconds;
  const stop = (reason: Spent): never => {
    exhaust(reason);
    throw new ReadBudgetError();
  };
  /**
   * What a read that failed is reported as. One the run cut off is a budget stop: passed on as it came,
   * the storage client would call it an outage.
   */
  const why = (error: unknown) => {
    if (late()) exhaust("time");
    return cut.signal.aborted ? new ReadBudgetError() : error;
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

  /** A place is free once what was cancelled for it has ended, or the run is over. */
  function freeAfter(ending: Promise<unknown>, free: () => void) {
    follow(ending);
    void unlessAborted(ending, cut.signal).then(free, free);
  }

  /**
   * Counts a response body. Its request stays in flight until the body has been read, or until the rest
   * of it is cancelled: by the reader, or because its attempt was cut off, read or not.
   */
  function read(body: ReadableStream<Uint8Array>, signal: AbortSignal, free: () => void) {
    const reader = body.getReader();
    let over = false;
    let cutOff!: () => void;
    /** True the first time only. */
    const finish = () => {
      if (over) return false;
      over = true;
      signal.removeEventListener("abort", cutOff);
      return true;
    };
    const drop = () => {
      if (finish()) freeAfter(reader.cancel(), free);
    };
    const counted = new ReadableStream<Uint8Array>({
      start(controller) {
        cutOff = () => {
          drop();
          controller.error(why(signal.reason));
        };
        if (signal.aborted) cutOff();
        else signal.addEventListener("abort", cutOff);
      },
      async pull(controller) {
        try {
          const chunk = await unlessAborted(reader.read(), signal);
          if (late()) stop("time");
          // A cancelled reader says it is done: a body cut short is not a whole one.
          signal.throwIfAborted();
          const { done, value } = chunk;
          if (done) {
            if (finish()) free();
            controller.close();
            return;
          }
          bytes += value.byteLength;
          if (bytes > limits.bytes) stop("bytes");
          controller.enqueue(value);
        } catch (error) {
          drop();
          controller.error(why(error));
        }
      },
      cancel: drop,
    }, { highWaterMark: 0 });
    return { body: counted, drop };
  }

  async function send(request: Request): Promise<Response> {
    const release = await slot();
    let attempt: Request[] | undefined;
    let patience: ReturnType<typeof setTimeout> | undefined;
    const free = () => {
      clearTimeout(patience);
      if (attempt) held.delete(attempt);
      release();
    };
    // close() waits for this, so that an answer is either handed over or dropped before it returns.
    let settled!: () => void;
    follow(new Promise<void>((resolve) => {
      settled = resolve;
    }));
    /** A cancellation this attempt still waits on before its place is free. */
    let ending: Promise<unknown> | undefined;
    /** Set once the body has the place to give back. */
    let counted: ReturnType<typeof read> | undefined;
    try {
      check();
      // The client gave this attempt up while it waited for a place: nothing is sent or counted.
      request.signal.throwIfAborted();
      if (++requests > limits.requests) stop("requests");
      const query = new URL(request.url).searchParams;
      if ((query.has("list-type") || query.has("versions")) && ++pages > limits.pages) stop("pages");
      // The attempt's own time runs from here. The client's ran from when the request was signed, a wait
      // for a place included, so the runtime handed to it gives that one the whole run instead.
      const own = new AbortController();
      patience = setTimeout(() => own.abort(new DOMException("The attempt timed out", "TimeoutError")),
        runtime.timeoutMs ?? ATTEMPT_MS);
      const signal = AbortSignal.any([request.signal, cut.signal, own.signal]);
      const copy = new Request(request, { signal });
      held.add(attempt = [request, copy]);
      const sent = inner(copy);
      let response: Response;
      try {
        response = await unlessAborted(sent, signal);
      } catch (error) {
        // A fetch that ignores the signal may still answer: its body is dropped.
        ending = sent.then((answer) => answer.body?.cancel());
        throw why(error);
      }
      // The run ended while the answer was on its way here.
      if (cut.signal.aborted || late()) {
        ending = response.body?.cancel();
        check();
      }
      if (!response.body) {
        free();
        return response;
      }
      counted = read(response.body, signal, free);
      return new Response(counted.body, { status: response.status, headers: response.headers });
    } catch (error) {
      // A body with a status that cannot be handed on is dropped with it.
      if (counted) counted.drop();
      else if (ending) freeAfter(ending, free);
      else free();
      throw error;
    } finally {
      settled();
    }
  }

  /** A wait between reads, the client's own back-off included, counts against the same deadline. */
  async function sleep(ms: number) {
    check();
    if (now() - started + ms > limits.milliseconds) stop("time");
    await unlessAborted(pause(ms), cut.signal).catch((error: unknown) => {
      if (!cut.signal.aborted) throw error;
    });
    check();
  }

  return {
    runtime: { ...runtime, fetch: send, sleep, timeoutMs: whole } satisfies StorageRuntime,
    /** Also true when the deadline passed after the last request. */
    spent: (): Spent | null => spent ?? (late() ? "time" : null),
    /**
     * Called before the report is made: what is still running is cut off and
     * nothing more is sent. True once every request has settled and every
     * dropped body is cancelled, false if something had not ended in time.
     */
    async close(): Promise<boolean> {
      closed = true;
      clearTimeout(timer);
      // This cuts off every body still open, through the signal of its attempt.
      abort();
      let over: ReturnType<typeof setTimeout> | undefined;
      const tooLong = new Promise<false>((resolve) => {
        over = setTimeout(() => resolve(false), closeGraceMs);
      });
      // Ending one can start the cancellation of another.
      const drained = async () => {
        while (unfinished.size) await Promise.all(unfinished);
        return true as const;
      };
      try {
        return await Promise.race([drained(), tooLong]);
      } finally {
        clearTimeout(over);
      }
    },
  };
}
