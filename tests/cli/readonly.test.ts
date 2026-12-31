/** Only reads leave the process, and only reads are offered to a command. */
import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import { guardTransport, readOnlyObjects, readOnlyWitness } from "../../src/cli/readonly.js";
import { createStoresFromEnv } from "../../src/config/index.js";
import { fakeStores, runtime } from "../storage/fakes.js";
import { InMemoryObjectStore, sha256Hex, TwoPhaseLedger } from "../../src/ledger/wal.js";
import { InMemoryWitnessStore } from "../../src/ledger/witness.js";
import { R2ObjectStore } from "../../src/storage/index.js";

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve((server.address() as { port: number }).port);
  }));
const stop = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe("the transport", () => {
  it("lets only GET through and counts the rest", async () => {
    const sent: string[] = [];
    const guard = guardTransport({ fetch: async (request) => (sent.push(request.method), new Response()) });
    for (const method of ["GET", "PUT", "DELETE", "POST", "PATCH", "HEAD"]) {
      await guard.runtime.fetch!(new Request("https://example.invalid/x", { method })).catch(() => {});
    }
    expect(sent).toEqual(["GET"]);
    expect(guard.refused()).toBe(5);
  });

  it("follows no redirect over https either, and keeps the rest of the request and the runtime", async () => {
    let got: Request | undefined;
    const now = () => new Date(0);
    const guard = guardTransport({ timeoutMs: 7, now, fetch: async (sent) => (got = sent, new Response()) });
    const caller = new AbortController();
    const request = new Request("https://example.invalid/x", {
      headers: { authorization: "fixture" }, redirect: "follow", signal: caller.signal,
    });
    await guard.runtime.fetch!(request);
    expect(got).toMatchObject({ url: "https://example.invalid/x", method: "GET", redirect: "manual" });
    expect(got!.headers.get("authorization")).toBe("fixture");
    caller.abort();
    expect(got!.signal.aborted).toBe(true);
    expect(guard.runtime).toMatchObject({ timeoutMs: 7, now });
  });

  it.each<[string, boolean, string]>([
    ["a local store, over plain HTTP", true, "https"],
    ["a store asked as it was signed", false, "http"],
  ])("sends the signature and follows no redirect: %s", async (_name, plain, scheme) => {
    let followed = 0;
    let signature: string | undefined;
    const elsewhere = createServer((_request, response) => (followed++, response.end("{}")));
    const other = await listen(elsewhere);
    const server = createServer((request, response) => {
      signature = request.headers.authorization;
      response.writeHead(302, { location: `http://127.0.0.1:${other}/elsewhere` });
      response.end();
    });
    const port = await listen(server);
    try {
      const guard = guardTransport({}, plain);
      const signed = new Request(`${scheme}://127.0.0.1:${port}/bucket/key`, { headers: { authorization: "fixture" } });
      expect((await guard.runtime.fetch!(signed)).status).toBe(302);
      expect(signature).toBe("fixture");
      expect(followed).toBe(0);
    } finally {
      await stop(server);
      await stop(elsewhere);
    }
  });

  it("cancels a stalled redirect body and refuses the status in one request", async () => {
    let asked = 0;
    let cancelled = 0;
    const guard = guardTransport({
      timeoutMs: 250, sleep: async () => {},
      fetch: async request => {
        asked++;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            request.signal.addEventListener("abort", () => controller.error(request.signal.reason));
          },
          cancel() { cancelled++; },
        });
        return new Response(body, { status: 307, headers: { location: "/elsewhere" } });
      },
    });
    const store = new R2ObjectStore({
      endpoint: "https://example.invalid", region: "test", bucket: "bucket",
      accessKeyId: "fixture", secretAccessKey: "fixture",
    }, guard.runtime);
    await expect(store.get("key")).rejects.toThrow("Unsupported S3 response");
    expect(asked).toBe(1);
    expect(cancelled).toBe(1);
  });

  it("leaves the client to refuse a redirect, at once and not as an outage", async () => {
    let asked = 0;
    const server = createServer((_request, response) => {
      asked++;
      response.writeHead(307, { location: "http://127.0.0.1:1/elsewhere" });
      response.end();
    });
    const port = await listen(server);
    try {
      const store = new R2ObjectStore({
        endpoint: `https://127.0.0.1:${port}`, region: "test", bucket: "bucket",
        accessKeyId: "fixture", secretAccessKey: "fixture",
      }, guardTransport({}, true).runtime);
      await expect(store.get("key")).rejects.toThrow("Unsupported S3 response");
      expect(asked).toBe(1);
    } finally {
      await stop(server);
    }
  });
});

describe("the views a command gets", () => {
  it("give what the store holds, calling the store's own methods", async () => {
    const objects = new InMemoryObjectStore();
    await objects.putIfAbsent("k", "v");
    const witness = new InMemoryWitnessStore();
    const head = { seq: 1, epoch: 1, head_hash: sha256Hex("head"), updated_at: new Date(0).toISOString() };
    await witness.commitHead(head);
    expect((await readOnlyObjects(objects).get("k"))?.body).toBe("v");
    expect(await readOnlyObjects(objects).list("")).toEqual(["k"]);
    expect((await readOnlyWitness(witness).getHead())?.seq).toBe(1);
    expect(await readOnlyWitness(witness).getHistory!()).toHaveLength(1);
  });

  it("reuses verified witness versions on a second read-only audit", async () => {
    const { fake, env, logA, witnessB, cipher } = fakeStores();
    const writer = new TwoPhaseLedger(logA, witnessB, { cipher });
    await writer.recordRestriction({ epoch: 1, op_id: "first", op_type: "WITHDRAW_COPY", payload: { copy_id: "copy" } });
    const stores = createStoresFromEnv(env, { ...runtime, fetch: fake.fetch });
    const reader = new TwoPhaseLedger(readOnlyObjects(stores.logA), readOnlyWitness(stores.witnessB), { cipher });
    fake.requests.length = 0;
    const first = await reader.audit();
    expect(first.witnessedSeq).toBe(1);
    const cold = fake.requests.length;
    expect(fake.requests.filter(r => r.versionId)).toHaveLength(1);
    fake.requests.length = 0;
    expect(await reader.audit()).toEqual(first);
    expect(fake.requests.length).toBeLessThan(cold);
    expect(fake.requests.some(r => r.witness)).toBe(true);
    expect(fake.requests.every(r => r.method === "GET" && !r.versionId)).toBe(true);
  });

  it("offer no history where the store has none", async () => {
    class Bare {
      #head = null;
      async getHead() {
        return this.#head;
      }
    }
    const view = readOnlyWitness(new Bare() as never);
    expect("getHistory" in view).toBe(false);
    expect("acceptVersion" in view).toBe(false);
    expect(await view.getHead()).toBeNull();
  });

  it("offer only the reads, and count every write even when the refusal is caught", async () => {
    let attempts = 0;
    const objects = readOnlyObjects(new InMemoryObjectStore(), () => attempts++);
    const witness = readOnlyWitness(new InMemoryWitnessStore(), () => attempts++);
    expect(Object.keys(objects).sort()).toEqual(["deleteIfMatch", "get", "list", "putIfAbsent", "putIfMatch"]);
    expect(Object.keys(witness).sort()).toEqual(["acceptVersion", "commitBatch", "commitHead", "getHead", "getHistory"]);
    const head = { seq: 1, epoch: 1, head_hash: sha256Hex("head"), updated_at: new Date(0).toISOString() };
    for (const write of [
      () => objects.putIfAbsent("k", "v"), () => objects.putIfMatch("k", "v", "e"),
      () => objects.deleteIfMatch("k", "e"), () => witness.commitHead(head), () => witness.commitBatch!([head], []),
    ]) {
      await expect(write()).rejects.toThrow("read-only");
    }
    expect(attempts).toBe(5);
    expect(await objects.list("")).toEqual([]);
    expect(await witness.getHead()).toBeNull();
  });
});
