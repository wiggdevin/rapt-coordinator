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
import { budgeted } from "../../src/cli/budget.js";
import { LIMITS } from "../../src/cli/index.js";
import { readTarget } from "../../src/cli/settings.js";
import { StorageUnavailableError } from "../../src/ledger/wal.js";
import { healthy, localServer } from "./helpers.js";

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
  const env = {
    ...localServer(await healthy()).env,
    RAPT_OPS_LOCAL_ENDPOINT: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  };
  return { seen, env };
}

/** Reads one object while garbage is collected, and returns how the read ended. */
async function read(env: Record<string, string | undefined>, timeoutMs: number, milliseconds: number) {
  const target = readTarget(env, { replay: false }, { timeoutMs }, { ...LIMITS, milliseconds });
  const sweep = setInterval(collect, 25);
  try {
    return await target.logA.get("log/seq-000000000001.json").then(() => null, (error: unknown) => error);
  } finally {
    clearInterval(sweep);
    target.close();
  }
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
    const { seen, env } = await stalled(answer);
    const error = await read(env, 250, 60_000);
    expect(error).toBeInstanceOf(StorageUnavailableError);
    expect(seen.asked).toBe(3);
    expect(await closed(seen)).toBe(0);
  }, 15_000);

  it("is dropped at the run's deadline", async () => {
    const { seen, env } = await stalled(answer);
    expect(await read(env, 60_000, 400)).toBeInstanceOf(Error);
    expect(await closed(seen)).toBe(0);
  }, 15_000);
});

/** The test above passes by luck of what V8 keeps in a waiting frame; this asks for it outright. */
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
    budget.close();
  });
});

it("drops the body of an answer that arrives past the deadline", async () => {
  let time = 0;
  let dropped = 0;
  const budget = budgeted({
    now: () => new Date(time),
    fetch: async () => {
      time = 10_000;
      return new Response(new ReadableStream({ cancel: () => void dropped++ }));
    },
  }, { ...LIMITS, milliseconds: 5_000 });
  await expect(budget.runtime.fetch(new Request("http://127.0.0.1/"))).rejects.toThrow("Read budget reached");
  expect(dropped).toBe(1);
  budget.close();
});
