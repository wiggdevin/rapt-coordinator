/**
 * Over a real socket. Node's fetch stops following a signal once the Request
 * that carries it has been collected, so these collect garbage while a request
 * hangs. A fake fetch cannot show this.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { budgeted, LIMITS, ReadBudgetError } from "../../src/cli/budget.js";
import { guardTransport } from "../../src/cli/readonly.js";
import { StorageUnavailableError } from "../../src/ledger/wal.js";
import { R2ObjectStore } from "../../src/storage/index.js";

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

let server: Server | undefined;
let sweep: ReturnType<typeof setInterval> | undefined;
afterEach(() => {
  clearInterval(sweep);
  vi.useRealTimers();
  return new Promise<void>((resolve) => {
    server?.closeAllConnections();
    if (server) server.close(() => resolve());
    else resolve();
    server = undefined;
  });
});

/** A server that takes every request and never finishes answering it. */
async function stalled(answer: (response: ServerResponse) => void) {
  const seen = { asked: 0, open: 0 };
  let arrived = () => {};
  server = createServer((_request, response) => {
    seen.asked++;
    seen.open++;
    response.on("close", () => seen.open--);
    answer(response);
    arrived();
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  /** Settles once the server has taken that many requests. */
  const received = (count: number) => new Promise<void>((resolve) => {
    arrived = () => {
      if (seen.asked >= count) resolve();
    };
    arrived();
  });
  return { seen, received, port: (server.address() as { port: number }).port };
}

/**
 * Starts reading one object while garbage is collected. The budget's timers are
 * faked from here, so that one runs out only when a test says the server has
 * the request. Sockets, the client's back-off and the collector run as always.
 */
function read(port: number, timeoutMs: number, milliseconds: number) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const transport = guardTransport({}, true).runtime;
  const budget = budgeted({ ...transport, timeoutMs }, { ...LIMITS, milliseconds });
  const store = new R2ObjectStore({
    endpoint: `https://127.0.0.1:${port}`, region: "test", bucket: "bucket",
    accessKeyId: "fixture", secretAccessKey: "fixture",
  }, budget.runtime);
  sweep = setInterval(collect, 25);
  const error = store.get("log/seq-000000000001.json").then(() => null, (failed: unknown) => failed);
  return { error, budget };
}

/** Lets a timer run out once the request has had a moment to reach its wait, and been collected over. */
async function runOut(milliseconds: number) {
  await delay(60);
  collect();
  await vi.advanceTimersByTimeAsync(milliseconds);
}

async function closed(seen: { open: number }) {
  await vi.waitFor(() => expect(seen.open).toBe(0), 5_000);
}

describe.each([
  ["no answer", () => {}],
  ["half a body", (response: ServerResponse) => {
    response.writeHead(200, { "content-length": "10" });
    response.write("{");
  }],
])("a request that gets %s", (_name, answer) => {
  it("is given up at each attempt's own timeout", async () => {
    const { seen, received, port } = await stalled(answer);
    const { error, budget } = read(port, 1_000, 600_000);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await received(attempt);
      await runOut(1_000);
    }
    expect(await error).toBeInstanceOf(StorageUnavailableError);
    vi.useRealTimers();
    expect(await budget.close()).toBe(true);
    expect(seen.asked).toBe(3);
    await closed(seen);
  }, 15_000);

  it("is dropped at the run's deadline, as a budget stop", async () => {
    const { seen, received, port } = await stalled(answer);
    const { error, budget } = read(port, 120_000, 60_000);
    await received(1);
    await runOut(60_000);
    expect(await error).toBeInstanceOf(ReadBudgetError);
    expect(budget.spent()).toBe("time");
    vi.useRealTimers();
    expect(await budget.close()).toBe(true);
    expect(seen.asked).toBe(1);
    await closed(seen);
  }, 15_000);
});

describe("the copy the guard makes of a request it sends as signed", () => {
  it("still passes an abort on after garbage has been collected", async () => {
    const { received, port } = await stalled(() => {});
    const caller = new AbortController();
    const request = new Request(`http://127.0.0.1:${port}/`, { signal: caller.signal });
    const guard = guardTransport();
    const outcome = guard.runtime.fetch!(request).then(() => "answered", () => "aborted");
    await received(1);
    for (let i = 0; i < 10; i++) {
      await delay(10);
      collect();
    }
    caller.abort();
    expect(await Promise.race([outcome, delay(2_000, "still waiting")])).toBe("aborted");
    // Both held to here, as the budget holds its transport and the request of an attempt.
    expect([request.method, guard.refused()]).toEqual(["GET", 0]);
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
    // What is let go is collected in its own time.
    await vi.waitFor(async () => expect(await alive()).toEqual([false, false]), 5_000);
    await budget.close();
  });
});
