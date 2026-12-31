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

/** Sends only GET. `plainHttp` serves a local S3-compatible store: the signature does not cover the scheme. */
export function guardTransport(runtime: StorageRuntime = {}, plainHttp = false) {
  const inner = runtime.fetch ?? fetch;
  let refused = 0;
  const guarded: StorageRuntime = {
    ...runtime,
    fetch: async (request: Request) => {
      if (request.method !== "GET") {
        // The S3 client reports a throwing fetch as an outage, so count it here.
        refused++;
        refuse();
      }
      if (!plainHttp) return inner(request);
      const url = new URL(request.url);
      url.protocol = "http:";
      return inner(new Request(url, { headers: request.headers, redirect: "error", signal: request.signal }));
    },
  };
  return { runtime: guarded, refused: () => refused };
}

export function readOnlyObjects(store: ConditionalObjectStore): ConditionalObjectStore {
  return {
    ...(store.listObjects && { listObjects: store.listObjects.bind(store) }),
    get: store.get.bind(store),
    list: store.list.bind(store),
    putIfAbsent: async () => refuse(),
    putIfMatch: async () => refuse(),
    deleteIfMatch: async () => refuse(),
  };
}

export function readOnlyWitness(store: WitnessStore): WitnessStore {
  return {
    // These three only fill or empty an in-memory cache.
    ...(store.exportVersions && { exportVersions: store.exportVersions.bind(store) }),
    ...(store.resetVersions && { resetVersions: store.resetVersions.bind(store) }),
    ...(store.primeVersions && { primeVersions: store.primeVersions.bind(store) }),
    ...(store.getHistory && { getHistory: store.getHistory.bind(store) }),
    getHead: store.getHead.bind(store),
    commitHead: async () => refuse(),
    commitBatch: async () => refuse(),
  };
}
