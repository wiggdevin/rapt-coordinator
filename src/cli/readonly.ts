/**
 * The keys that cannot write are the real boundary. These two guards make a
 * mistake in this code fail loudly instead of relying on that alone.
 */
import type { StorageRuntime } from "../storage/index.js";
import type { ConditionalObjectStore, WitnessStore } from "../ledger/wal.js";

export class WriteRefusedError extends Error {
  override name = "WriteRefusedError";
  constructor() {
    super("The operator CLI is read-only");
  }
}

function refuse(): never {
  throw new WriteRefusedError();
}

/**
 * Sends only GET and follows no redirect. `plainHttp` serves a local S3-compatible store: the signature
 * does not cover the scheme.
 */
export function guardTransport(runtime: StorageRuntime = {}, plainHttp = false) {
  const inner = runtime.fetch ?? fetch;
  // Node drops an abort once the Request carrying it is collected: a copy lives as long as its original.
  const copies = new WeakMap<Request, Request>();
  let refused = 0;
  const guarded: StorageRuntime = {
    ...runtime,
    fetch: async (request: Request) => {
      if (request.method !== "GET") {
        // The S3 client reports a throwing fetch as an outage, so count it here.
        refused++;
        refuse();
      }
      // "manual" hands a redirect to the client, which refuses it. With "error" the client reads it as an
      // outage, and once garbage is collected its unfinished body is out of the signal's reach.
      let copy: Request;
      if (plainHttp) {
        const url = new URL(request.url);
        url.protocol = "http:";
        copy = new Request(url, { headers: request.headers, redirect: "manual", signal: request.signal });
      } else {
        copy = new Request(request, { redirect: "manual" });
      }
      copies.set(request, copy);
      return inner(copy);
    },
  };
  return { runtime: guarded, refused: () => refused };
}

/** A write call is counted before it throws: some callers catch what a write throws. */
function refusing(attempted: () => void) {
  return async (): Promise<never> => {
    attempted();
    refuse();
  };
}

// Commands read the full inventory without importing cache bundles.
// A verified witness version can be reused by the same store.

export function readOnlyObjects(store: ConditionalObjectStore, attempted = () => {}): ConditionalObjectStore {
  const write = refusing(attempted);
  return {
    get: store.get.bind(store),
    list: store.list.bind(store),
    putIfAbsent: write,
    putIfMatch: write,
    deleteIfMatch: write,
  };
}

export function readOnlyWitness(store: WitnessStore, attempted = () => {}): WitnessStore {
  const write = refusing(attempted);
  return {
    ...(store.getHistory && { getHistory: store.getHistory.bind(store) }),
    ...(store.acceptVersion && { acceptVersion: store.acceptVersion.bind(store) }),
    getHead: store.getHead.bind(store),
    commitHead: write,
    commitBatch: write,
  };
}
