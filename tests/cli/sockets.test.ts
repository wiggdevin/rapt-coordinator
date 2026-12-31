/**
 * Over a real socket. Node's fetch stops following a signal once the Request
 * that carries it has been collected, so these collect garbage while a request
 * hangs. A fake fetch cannot show this.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { budgeted, LIMITS } from "../../src/cli/budget.js";
import { guardTransport } from "../../src/cli/readonly.js";
import { StorageUnavailableError } from "../../src/ledger/wal.js";
import { R2ObjectStore } from "../../src/storage/index.js";

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => {
  server?.closeAllConnections();
  if (server) server.close(() => resolve());
  else resolve();
  server = undefined;
}));

/** A server that takes every request and never finishes answering it. */
async function stalled(answer: (response: ServerResponse) => void) {
  const seen = { asked: 0, open: 0 };
  server = createServer((_request, response) => {
    seen.asked++;
    seen.open++;
    response.on("close", () => seen.open--);
    answer(response);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { seen, port: (server.address() as { port: number }).port };
}

/** Reads one object while garbage is collected. Gives how the read ended, and whether closing did. */
async function read(port: number, timeoutMs: number, milliseconds: number) {
  // Counted here: a busy machine can give up an attempt before the server has seen it.
  let attempts = 0;
  const transport = guardTransport({}, true).runtime;
  const budget = budgeted({
    ...transport, timeoutMs, fetch: (request) => (attempts++, transport.fetch!(request)),
  }, { ...LIMITS, milliseconds });
  const store = new R2ObjectStore({
    endpoint: `https://127.0.0.1:${port}`, region: "test", bucket: "bucket",
    accessKeyId: "fixture", secretAccessKey: "fixture",
  }, budget.runtime);
  const sweep = setInterval(collect, 25);
  let error: unknown;
  let ended: boolean;
  try {
    error = await store.get("log/seq-000000000001.json").then(() => null, (failed: unknown) => failed);
  } finally {
    clearInterval(sweep);
    ended = await budget.close();
  }
  return { error, ended, attempts };
}

async function closed(seen: { open: number }) {
  for (let i = 0; i < 100 && seen.open; i++) await delay(10);
  return seen.open;
}

describe.each([
  ["no answer", () => {}],
  ["half a body", (response: ServerResponse) => {
    response.writeHead(200, { "content-length": "10" });
    response.write("{");
  }],
])("a request that gets %s", (_name, answer) => {
  it("is given up at each attempt's own timeout", async () => {
    const { seen, port } = await stalled(answer);
    const { error, ended, attempts } = await read(port, 250, 60_000);
    expect(error).toBeInstanceOf(StorageUnavailableError);
    expect(ended).toBe(true);
    expect(attempts).toBe(3);
    expect(seen.asked).toBeGreaterThan(0);
    expect(await closed(seen)).toBe(0);
  }, 15_000);

  it("is dropped at the run's deadline", async () => {
    const { seen, port } = await stalled(answer);
    const { error, ended } = await read(port, 60_000, 400);
    expect(error).toBeInstanceOf(Error);
    expect(ended).toBe(true);
    expect(await closed(seen)).toBe(0);
  }, 15_000);
});

/** The tests above pass by luck of what V8 keeps in a waiting frame; this asks for it outright. */
describe("the Requests of an attempt", () => {
  it("are held until the body has been read, and then let go", async () => {
    const requests: WeakRef<Request>[] = [];
    const budget = budgeted({
      fetch: async (request) => {
        requests[1] = new WeakRef(request);
        return new Response("{}");
      },
    }, LIMITS);
    const send = () => {
      const request = new Request("http://127.0.0.1/");
      requests[0] = new WeakRef(request);
      return budget.runtime.fetch(request);
    };
    const alive = async () => {
      await delay(0);
      collect();
      return requests.map((request) => request.deref() !== undefined);
    };
    let response: Response | undefined = await send();
    expect(await alive()).toEqual([true, true]);
    await response.text();
    response = undefined;
    expect(await alive()).toEqual([false, false]);
    await budget.close();
  });
});
