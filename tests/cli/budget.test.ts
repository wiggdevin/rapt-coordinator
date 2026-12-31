/** What one run may read, when it is cut off, and that nothing is still going once it has been closed. */
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { budgeted, LIMITS, type Limits } from "../../src/cli/budget.js";
import { R2ObjectStore, type StorageRuntime } from "../../src/storage/index.js";

type Fetch = NonNullable<StorageRuntime["fetch"]>;

const ask = (query = "") => new Request(`https://example.invalid/bucket/key${query}`);
const REACHED = "Read budget reached";

function budget(fetch: Fetch, limits: Partial<Limits> = {}, runtime: StorageRuntime = {}, grace?: number) {
  return budgeted({ ...runtime, fetch }, { ...LIMITS, ...limits }, grace);
}

const client = (runtime: StorageRuntime) => new R2ObjectStore({
  endpoint: "https://example.invalid", region: "test", bucket: "bucket",
  accessKeyId: "fixture", secretAccessKey: "fixture",
}, runtime);

/** A body that is never finished. `cancelled` counts the cancellations that have ended. */
function hanging(cancelTakes = 0) {
  const seen = { cancelled: 0 };
  const response = () => new Response(new ReadableStream({
    async cancel() {
      await delay(cancelTakes);
      seen.cancelled++;
    },
  }));
  return { seen, response };
}

/** A request that stays open until it is cut off, and then takes a while to settle. */
function slowToStop(takes: number) {
  const seen = { asked: 0, settled: 0 };
  const fetch: Fetch = (request) => new Promise((_resolve, reject) => {
    seen.asked++;
    request.signal.addEventListener("abort", () => setTimeout(() => {
      seen.settled++;
      reject(request.signal.reason);
    }, takes));
  });
  return { seen, fetch };
}

describe("the limits", () => {
  it("stops at the request limit and sends nothing more", async () => {
    let sent = 0;
    const reads = budget(async () => (sent++, new Response("{}")), { requests: 2 });
    for (let i = 0; i < 2; i++) await (await reads.runtime.fetch(ask())).text();
    expect(reads.spent()).toBeNull();
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    expect(sent).toBe(2);
    expect(reads.spent()).toBe("requests");
    await reads.close();
  });

  it.each(["?list-type=2", "?versions="])("counts a listing page: %s", async (query) => {
    let sent = 0;
    const reads = budget(async () => (sent++, new Response("{}")), { pages: 1 });
    await (await reads.runtime.fetch(ask(query))).text();
    await (await reads.runtime.fetch(ask())).text();
    await expect(reads.runtime.fetch(ask(query))).rejects.toThrow(REACHED);
    expect(sent).toBe(2);
    expect(reads.spent()).toBe("pages");
    await reads.close();
  });

  it("counts response bytes across requests", async () => {
    const reads = budget(async () => new Response("12345678"), { bytes: 12 });
    expect(await (await reads.runtime.fetch(ask())).text()).toBe("12345678");
    await expect((await reads.runtime.fetch(ask())).text()).rejects.toThrow(REACHED);
    expect(reads.spent()).toBe("bytes");
    expect(await reads.close()).toBe(true);
  });

  it("counts bytes across the storage client's retry backoff", async () => {
    let sent = 0;
    const reads = budget(async () => {
      sent++;
      return new Response("ab", { status: 503 });
    }, { bytes: 5 }, { sleep: async () => {} });
    try {
      await expect(client(reads.runtime).get("key")).rejects.toThrow(REACHED);
      expect(sent).toBe(3);
      expect(reads.spent()).toBe("bytes");
    } finally { await reads.close(); }
  });

  it("counts a four-byte chunk before handing it to the reader", async () => {
    const reads = budget(async () => new Response("abcd"), { bytes: 3 });
    try {
      const response = await reads.runtime.fetch(ask());
      await expect(response.body!.getReader().read()).rejects.toThrow(REACHED);
      expect(reads.spent()).toBe("bytes");
    } finally { await reads.close(); }
  });

  it("sends nothing more once one limit is spent, whichever it was", async () => {
    let sent = 0;
    const reads = budget(async () => (sent++, new Response("12345678")), { bytes: 4 });
    await expect((await reads.runtime.fetch(ask())).text()).rejects.toThrow(REACHED);
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    expect(sent).toBe(1);
    await reads.close();
  });

  it("allows exactly the byte limit, and hands on nothing of a chunk that goes over it", async () => {
    const reads = budget(async () => new Response("12345678"), { bytes: 8 });
    expect(await (await reads.runtime.fetch(ask())).text()).toBe("12345678");
    await expect((await reads.runtime.fetch(ask())).body!.getReader().read()).rejects.toThrow(REACHED);
    await reads.close();
  });

  it.each<[string, Partial<Limits>, string]>([
    ["requests", { requests: 2 }, "?more"],
    ["pages", { pages: 0 }, "?list-type=2"],
    ["bytes", { bytes: 4 }, "?more"],
  ])("ends every read still going at the first limit to run out: %s", async (reason, limits, trigger) => {
    const reads = budget(async (request) => {
      const { search } = new URL(request.url);
      // As a socket does: no answer until the signal ends it.
      if (search === "?silent") {
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason));
        });
      }
      return search === "?stalled" ? hanging().response() : new Response("12345678");
    }, limits);
    const silent = expect(reads.runtime.fetch(ask("?silent"))).rejects.toThrow(REACHED);
    const stalled = expect((await reads.runtime.fetch(ask("?stalled"))).text()).rejects.toThrow(REACHED);
    await expect(reads.runtime.fetch(ask(trigger)).then((answer) => answer.text())).rejects.toThrow(REACHED);
    await Promise.all([silent, stalled]);
    expect(reads.spent()).toBe(reason);
    expect(await reads.close()).toBe(true);
  });

  it("calls a body cut off on the client's last attempt a budget stop, not an outage", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let sent = 0;
      let third!: () => void;
      const arrived = new Promise<void>((resolve) => {
        third = resolve;
      });
      const reads = budget(async () => {
        if (++sent < 3) throw new TypeError("reset");
        third();
        return hanging().response();
      }, { milliseconds: 60_000 }, {
        now: () => new Date(0), sleep: async () => {}, random: () => 0, timeoutMs: 120_000,
      });
      const failed = expect(client(reads.runtime).get("key")).rejects.toThrow(REACHED);
      await arrived;
      await delay(10);
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      expect(sent).toBe(3);
      expect(reads.spent()).toBe("time");
      vi.useRealTimers();
      await reads.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("calls a body that fails past the deadline, before its timer, a budget stop", async () => {
    let time = 0;
    let sent = 0;
    const reads = budget(async () => {
      if (++sent < 3) throw new TypeError("reset");
      return new Response(new ReadableStream({
        pull(controller) {
          time = 10_000;
          controller.error(new TypeError("reset"));
        },
      }, { highWaterMark: 0 }));
    }, { milliseconds: 5_000 }, { now: () => new Date(time), sleep: async () => {}, random: () => 0 });
    await expect(client(reads.runtime).get("key")).rejects.toThrow(REACHED);
    expect(sent).toBe(3);
    await reads.close();
  });

  /** A body whose cancellation ends when the test says so. */
  function slow() {
    let ends = () => {};
    const response = () => new Response(new ReadableStream({
      cancel: () => new Promise<void>((resolve) => {
        ends = resolve;
      }),
    }));
    return { response, end: () => ends() };
  }

  it("frees the place of a cancelled body only once the cancellation has ended", async () => {
    let sent = 0;
    const { response, end } = slow();
    const reads = budget(async () => (sent++ ? new Response("{}") : response()), { concurrent: 1 });
    const first = await reads.runtime.fetch(ask());
    const second = reads.runtime.fetch(ask());
    void first.body!.cancel();
    await delay(10);
    expect(sent).toBe(1);
    end();
    await (await second).text();
    expect(sent).toBe(2);
    await reads.close();
  });

  it("holds the place of an answer that came too late until its body is cancelled", async () => {
    let sent = 0;
    let answer!: (response: Response) => void;
    const { response, end } = slow();
    // A fetch that does not heed the signal.
    const reads = budget(() => (sent++ ? Promise.resolve(new Response("{}")) : new Promise((resolve) => {
      answer = resolve;
    })), { concurrent: 1 }, { timeoutMs: 20 });
    const first = expect(reads.runtime.fetch(ask())).rejects.toThrow("timed out");
    const second = reads.runtime.fetch(ask());
    await first;
    await delay(10);
    expect(sent).toBe(1);
    answer(response());
    await delay(10);
    expect(sent).toBe(1);
    end();
    await (await second).text();
    expect(sent).toBe(2);
    expect(await reads.close()).toBe(true);
  });

  it("ends a body nobody reads when its attempt times out, and frees the place", async () => {
    let sent = 0;
    const { seen, response } = hanging();
    const reads = budget(async () => (sent++, response()), { concurrent: 1 }, { timeoutMs: 30 });
    const first = await reads.runtime.fetch(ask());
    await reads.runtime.fetch(ask());
    expect([sent, seen.cancelled]).toEqual([2, 1]);
    await expect(first.text()).rejects.toThrow("timed out");
    expect(reads.spent()).toBeNull();
    await reads.close();
  });

  it("keeps the request limit when a cancelled fetch fails past the deadline", async () => {
    let time = 0;
    const reads = budget(request => new Promise<Response>((_, reject) => {
      request.signal.addEventListener("abort", () => {
        time = 6_000;
        reject(new Error("late failure"));
      });
    }), { requests: 1, milliseconds: 5_000 }, { now: () => new Date(time) });
    try {
      const first = reads.runtime.fetch(ask());
      const next = reads.runtime.fetch(ask());
      await Promise.all([first, next].map(read => expect(read).rejects.toThrow(REACHED)));
      expect(time).toBe(6_000);
      expect(reads.spent()).toBe("requests");
    } finally { await reads.close(); }
  });

  it("stops for the reason it met first", async () => {
    let time = 0;
    const reads = budget(async () => new Response("{}"), { requests: 1, milliseconds: 5_000 },
      { now: () => new Date(time) });
    const first = await reads.runtime.fetch(ask());
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    time = 6_000;
    await expect(first.text()).rejects.toThrow(REACHED);
    expect(reads.spent()).toBe("requests");
    await reads.close();
  });

  it.each<[string, () => Response]>([
    ["failed", () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("reset")) },
      { highWaterMark: 0 }))],
    ["was not there", () => new Response(null, { status: 204 })],
  ])("gives the place back when a body %s", async (_name, response) => {
    let sent = 0;
    const reads = budget(async () => (sent++, response()), { concurrent: 1 });
    await (await reads.runtime.fetch(ask())).text().catch(() => {});
    await reads.runtime.fetch(ask());
    expect(sent).toBe(2);
    await reads.close();
  });

  it("keeps the place of a body that is all there but unread, and gives it to one waiter only", async () => {
    let sent = 0;
    const whole = () => new Response(new ReadableStream({ start: (controller) => controller.close() }));
    const reads = budget(async () => (sent++, whole()), { concurrent: 1 });
    const first = await reads.runtime.fetch(ask());
    const waiting = reads.runtime.fetch(ask()).catch(() => {});
    await delay(10);
    expect(sent).toBe(1);
    // The waiter is woken, and a request made in the same turn must not get a place beside it.
    void first.body!.cancel();
    const late = reads.runtime.fetch(ask()).catch(() => {});
    await delay(10);
    expect(sent).toBe(2);
    await reads.close();
    await Promise.all([waiting, late]);
  });

  it("times an attempt from when it is sent, not from when it began to wait for a place", async () => {
    let sent = 0;
    const answer: Fetch = (request) => new Promise((resolve, reject) => {
      sent++;
      const ready = setTimeout(() => resolve(new Response("{}", { headers: { etag: '"1"' } })), 100);
      request.signal.addEventListener("abort", () => {
        clearTimeout(ready);
        reject(request.signal.reason);
      });
    });
    const reads = budget(answer, { concurrent: 1 }, { timeoutMs: 400 });
    const store = client(reads.runtime);
    await Promise.all([1, 2, 3, 4, 5, 6].map((n) => store.get(`key-${n}`)));
    expect(sent).toBe(6);
    await reads.close();
  });

  it("is passed on by the storage client as a budget stop", async () => {
    const reads = budget(async () => new Response("busy", { status: 503 }), { requests: 2 }, { sleep: async () => {} });
    const store = client(reads.runtime);
    await expect(store.get("key")).rejects.toThrow(REACHED);
    await reads.close();
  });

  it("gives a place back once, however often a body is ended", async () => {
    let sent = 0;
    const reads = budget(async () => (sent++, hanging().response()), { concurrent: 2 });
    const first = (await reads.runtime.fetch(ask())).body!.getReader();
    await reads.runtime.fetch(ask());
    const pending = first.read();
    await first.cancel();
    await pending;
    const more = [1, 2, 3].map(() => reads.runtime.fetch(ask()).catch(() => null));
    await delay(20);
    expect(sent).toBe(3);
    await reads.close();
    await Promise.all(more);
  });

  it("gives the place back and drops the body of an answer it cannot hand on", async () => {
    let cancelled = 0;
    const odd = () => ({
      status: 999, headers: new Headers(), body: new ReadableStream({ cancel: () => void cancelled++ }),
    }) as unknown as Response;
    const reads = budget(async () => odd(), { concurrent: 1 });
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(RangeError);
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(RangeError);
    expect(cancelled).toBe(2);
    expect(await reads.close()).toBe(true);
  });

  it("neither sends nor counts an attempt that was given up while it waited for a place", async () => {
    let sent = 0;
    const reads = budget(async () => (sent++, new Response("{}")), { concurrent: 1, requests: 2 });
    const first = await reads.runtime.fetch(ask());
    const given = new AbortController();
    const second = expect(reads.runtime.fetch(new Request(ask(), { signal: given.signal }))).rejects.toThrow("gave up");
    given.abort(new Error("gave up"));
    await first.text();
    await second;
    await (await reads.runtime.fetch(ask())).text();
    expect(sent).toBe(2);
    expect(reads.spent()).toBeNull();
    await reads.close();
  });

  it("keeps a request in flight until its body has been read", async () => {
    let sent = 0;
    const reads = budget(async () => (sent++, new Response("{}")), { concurrent: 2 });
    const first = await reads.runtime.fetch(ask());
    await reads.runtime.fetch(ask());
    const third = reads.runtime.fetch(ask());
    await delay(20);
    expect(sent).toBe(2);
    await first.text();
    await third;
    expect(sent).toBe(3);
    await reads.close();
  });

  it("refuses a request that is waiting for a place when the run is closed", async () => {
    let sent = 0;
    const reads = budget(async () => (sent++, new Response("{}")), { concurrent: 1 });
    await reads.runtime.fetch(ask());
    const second = expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    await reads.close();
    await second;
    expect(sent).toBe(1);
  });
});

describe("the deadline", () => {
  it("cuts off a request that never settles", async () => {
    const reads = budget(() => new Promise(() => {}), { milliseconds: 30 }, {}, 30);
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    expect(reads.spent()).toBe("time");
    expect(await reads.close()).toBe(false);
  });

  it("cuts off a body that never ends", async () => {
    const { seen, response } = hanging();
    const reads = budget(async () => response(), { milliseconds: 30 });
    await expect((await reads.runtime.fetch(ask())).text()).rejects.toThrow();
    expect(await reads.close()).toBe(true);
    expect(seen.cancelled).toBe(1);
  });

  it("wakes a request that is waiting for a place", async () => {
    const reads = budget(async () => hanging().response(), { concurrent: 1, milliseconds: 30 });
    await reads.runtime.fetch(ask());
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    await reads.close();
  });

  it("expires by its timer when the clock does not move, and ends a read begun after that", async () => {
    const reads = budget(async () => hanging().response(), { milliseconds: 20 }, { now: () => new Date(0) });
    const early = await reads.runtime.fetch(ask());
    await delay(60);
    expect(reads.spent()).toBe("time");
    await expect(early.text()).rejects.toThrow();
    await reads.close();
  });

  it("takes a deadline longer than a timer can hold", async () => {
    const reads = budget(async () => new Response("{}"), { milliseconds: Number.MAX_SAFE_INTEGER });
    await delay(20);
    expect(reads.spent()).toBeNull();
    await reads.close();
  });

  it("cuts off what is in flight as soon as the clock says the time is up", async () => {
    let time = 0;
    const reads = budget(() => new Promise(() => {}), { milliseconds: 5_000 }, { now: () => new Date(time) }, 20);
    const first = expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    await delay(5);
    time = 6_000;
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    await first;
    await reads.close();
  });

  it("refuses a chunk that arrives past it", async () => {
    let time = 0;
    const reads = budget(async () => new Response(new ReadableStream({
      pull(controller) {
        time = 10_000;
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }, { highWaterMark: 0 })), { milliseconds: 5_000 }, { now: () => new Date(time) });
    await expect((await reads.runtime.fetch(ask())).text()).rejects.toThrow(REACHED);
    await reads.close();
  });

  it("drops the body of an answer that arrives past it", async () => {
    let time = 0;
    const { seen, response } = hanging(20);
    const reads = budget(async () => {
      time = 10_000;
      return response();
    }, { milliseconds: 5_000 }, { now: () => new Date(time) });
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    await reads.close();
    expect(seen.cancelled).toBe(1);
  });

  it("is noticed after the last request", async () => {
    let time = 0;
    const reads = budget(async () => new Response("{}"), { milliseconds: 5_000 }, { now: () => new Date(time) });
    await (await reads.runtime.fetch(ask())).text();
    expect(reads.spent()).toBeNull();
    time = 5_001;
    expect(reads.spent()).toBe("time");
    await reads.close();
  });

  it("counts a wait, and refuses one that would end past it", async () => {
    const waits: number[] = [];
    const reads = budget(async () => new Response("{}"), { milliseconds: 5_000 }, {
      now: () => new Date(0), sleep: async (ms) => void waits.push(ms),
    });
    await reads.runtime.sleep(10);
    await reads.runtime.sleep(20);
    await expect(reads.runtime.sleep(5_001)).rejects.toThrow(REACHED);
    expect(waits).toEqual([10, 20]);
    expect(reads.spent()).toBe("time");
    await reads.close();
  });
});

describe("a wait", () => {
  it("is refused without waiting once a limit is spent", async () => {
    const waits: number[] = [];
    const reads = budget(async () => new Response("{}"), { requests: 0 }, { sleep: async (ms) => void waits.push(ms) });
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    await expect(reads.runtime.sleep(5)).rejects.toThrow(REACHED);
    expect(waits).toEqual([]);
    await reads.close();
  });

  it("does not outlast the run, even when the sleep given ignores that", async () => {
    const reads = budget(async () => new Response("{}"), {}, { sleep: () => new Promise(() => {}) });
    const waited = expect(reads.runtime.sleep(10)).rejects.toThrow(REACHED);
    await delay(5);
    await reads.close();
    await waited;
  });

  it("passes on a failure of its own", async () => {
    const reads = budget(async () => new Response("{}"), {}, { sleep: async () => {
      throw new Error("no timer");
    } });
    await expect(reads.runtime.sleep(1)).rejects.toThrow("no timer");
    await reads.close();
  });
});

describe("closing", () => {
  it("leaves no timer behind a cancellation that never ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stuck = () => new Response(new ReadableStream({ cancel: () => new Promise<void>(() => {}) }));
      const reads = budget(async () => stuck(), {}, { timeoutMs: 60_000 }, 10);
      await reads.runtime.fetch(ask());
      const closing = reads.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(await closing).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after ten seconds by default", async () => {
    vi.useFakeTimers();
    try {
      const reads = budget(() => new Promise(() => {}));
      reads.runtime.fetch(ask()).catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      let ended: boolean | undefined;
      void reads.close().then((value) => {
        ended = value;
      });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(ended).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(ended).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns only when every request it cut off has settled", async () => {
    const { seen, fetch } = slowToStop(30);
    const reads = budget(fetch);
    const both = Promise.allSettled([reads.runtime.fetch(ask()), reads.runtime.fetch(ask())]);
    await delay(10);
    expect(seen).toEqual({ asked: 2, settled: 0 });
    expect(await reads.close()).toBe(true);
    expect(seen.settled).toBe(2);
    expect((await both).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  });

  it.each([0, 1, 2, 3, 4, 5, 6])("leaves no body behind when an answer is arriving, %i ticks in", async (ticks) => {
    const { seen, response } = hanging(10);
    let answer!: (response: Response) => void;
    const reads = budget(() => new Promise((resolve) => {
      answer = resolve;
    }));
    const asked = reads.runtime.fetch(ask()).catch(() => null);
    await delay(0);
    answer(response());
    for (let i = 0; i < ticks; i++) await null;
    expect(await reads.close()).toBe(true);
    expect(seen.cancelled).toBe(1);
    await asked;
  });

  it("does not let a body it cut short read as a whole one", async () => {
    const half = () => new Response(new ReadableStream({
      start: (controller) => controller.enqueue(new TextEncoder().encode("half")),
    }));
    const reads = budget(async () => half());
    const during = expect((await reads.runtime.fetch(ask())).text()).rejects.toThrow();
    const after = await reads.runtime.fetch(ask());
    await delay(10);
    await reads.close();
    await during;
    await expect(after.text()).rejects.toThrow();
  });

  it("leaves no timer behind", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const before = timers();
    const reads = budget(async () => new Response("{}"), { milliseconds: 60_000 });
    const waited = expect(reads.runtime.sleep(60_000)).rejects.toThrow(REACHED);
    await reads.close();
    await waited;
    expect(timers()).toBe(before);
  });

  it("returns only when every body it dropped is cancelled", async () => {
    const { seen, response } = hanging(30);
    const reads = budget(async () => response());
    await reads.runtime.fetch(ask());
    await reads.runtime.fetch(ask());
    expect(await reads.close()).toBe(true);
    expect(seen.cancelled).toBe(2);
  });

  it("also cancels an answer that a fetch gives after it was cut off", async () => {
    const { seen, response } = hanging(10);
    const reads = budget(() => new Promise((resolve) => setTimeout(() => resolve(response()), 30)));
    const dropped = expect(reads.runtime.fetch(ask())).rejects.toThrow();
    await delay(5);
    expect(await reads.close()).toBe(true);
    expect(seen.cancelled).toBe(1);
    await dropped;
  });

  it("says when something did not end in time", async () => {
    const { response } = hanging(10_000);
    const reads = budget(async () => response(), {}, {}, 30);
    await reads.runtime.fetch(ask());
    expect(await reads.close()).toBe(false);
  });

  it("ends a wait and lets nothing more be sent", async () => {
    let sent = 0;
    const reads = budget(async () => (sent++, new Response("{}")));
    const waited = expect(reads.runtime.sleep(60_000)).rejects.toThrow(REACHED);
    await reads.close();
    await waited;
    await expect(reads.runtime.fetch(ask())).rejects.toThrow(REACHED);
    expect(sent).toBe(0);
  });
});
