/** A limit on what one run may read from both stores together, retries and second looks included. */
import { StorageResponseError, type StorageRuntime } from "../storage/index.js";

export interface Limits {
  /** GET attempts, listing pages included. */
  requests: number;
  pages: number;
  /** Response bytes. */
  bytes: number;
  /** Requests in flight. */
  concurrent: number;
  /** From the first request. No new request starts after this. */
  milliseconds: number;
}

export const LIMITS: Limits = {
  requests: 100_000, pages: 2_000, bytes: 512 * 1024 * 1024, concurrent: 16, milliseconds: 15 * 60_000,
};

export type Spent = "requests" | "pages" | "bytes" | "time";

/** A response error, so the S3 client passes it on instead of trying again. */
export class ReadBudgetError extends StorageResponseError {
  override name = "ReadBudgetError";
  constructor() {
    super("Read budget reached");
  }
}

export function budgeted(runtime: StorageRuntime, limits: Limits) {
  const inner = runtime.fetch ?? fetch;
  const now = () => (runtime.now?.() ?? new Date()).getTime();
  let spent: Spent | null = null;
  let requests = 0;
  let pages = 0;
  let bytes = 0;
  let started: number | undefined;
  let active = 0;
  const waiting: Array<() => void> = [];

  const stop = (reason: Spent): never => {
    spent ??= reason;
    throw new ReadBudgetError();
  };

  function count(body: ReadableStream<Uint8Array>) {
    return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > limits.bytes) {
          spent ??= "bytes";
          controller.error(new ReadBudgetError());
        } else controller.enqueue(chunk);
      },
    }));
  }

  const limited: StorageRuntime = {
    ...runtime,
    fetch: async (request: Request) => {
      while (active >= limits.concurrent) await new Promise<void>((resolve) => waiting.push(resolve));
      active++;
      try {
        if (spent) stop(spent);
        started ??= now();
        if (now() - started > limits.milliseconds) stop("time");
        if (++requests > limits.requests) stop("requests");
        const query = new URL(request.url).searchParams;
        if ((query.has("list-type") || query.has("versions")) && ++pages > limits.pages) stop("pages");
        const response = await inner(request);
        if (!response.body) return response;
        return new Response(count(response.body), { status: response.status, headers: response.headers });
      } finally {
        active--;
        waiting.shift()?.();
      }
    },
  };
  return { runtime: limited, spent: () => spent };
}
