import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { CheckpointIssuer } from "../../src/cards/checkpoints.js";
import { CardLedger, type CardGrant } from "../../src/cards/ledger.js";
import { createStoresFromEnv } from "../../src/config/index.js";
import { RecoveryFailClosedError, StorageUnavailableError, UnwitnessedPrefixError } from "../../src/ledger/errors.js";
import { acquireCheckpointLock } from "../../src/ledger/lease.js";
import { TwoPhaseLedger, canonicalJson, sha256Hex } from "../../src/ledger/wal.js";
import { FakeS3, runtime, testEnv } from "../storage/fakes.js";

afterEach(() => void vi.useRealTimers());

const batch = (n: number): CardGrant => ({
  opId: `card-batch-${n}`, opType: "BATCH_MINTED", payload: { batch_id: `batch_${n}`, edition_id: "edition_1", key_id: "0a1b2c3d", size: 1 },
});
type Hook = (request: Request, next: () => Promise<Response>) => Promise<Response>;

function setup() {
  const fake = new FakeS3();
  fake.pageSize = 1000;
  const env = testEnv();
  const checkpoints = { ledgerId: "cards", ...generateKeyPairSync("ed25519") };
  const clock = { now: Date.UTC(2027, 0, 1) };
  function start(onRequest: Hook = (_, next) => next()) {
    const { logA, witnessB, cipher } = createStoresFromEnv(env, { ...runtime, fetch: (request) => onRequest(request, () => fake.fetch(request)) });
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
    const events: object[] = [];
    const cards = new CardLedger(ledger);
    const issuer = new CheckpointIssuer(ledger, logA, cards, (event) => events.push(event), () => new Date(clock.now));
    return { ledger, logA, events, issuer, cards };
  }
  /** Withdrawals, because each is a single record. */
  async function fill(count: number, from = 0) {
    const { ledger } = start();
    for (let n = from; n < from + count; n++) {
      await ledger.recordRestriction({ epoch: 1, op_id: `w_${n}`, op_type: "WITHDRAW_COPY", payload: { copy_id: `copy_${n}` } });
    }
  }
  return { fake, clock, start, fill };
}
const log = (fake: FakeS3) => [...fake.r2].filter(([key]) => key.startsWith("log/seq-")).sort().map(([, { body }]) => JSON.parse(body));
const ofCheckpoints = (fake: FakeS3, kind: string) => {
  const names = new Set(log(fake).filter((e) => e.op_type === "BASELINE_CHECKPOINT").map((e) => e.op_id));
  return log(fake).filter((e) => e.kind === kind && names.has(e.op_id)).length;
};

it("issues a checkpoint after 500 records, and the next one 500 later", async () => {
  const { fake, start, fill } = setup();
  await fill(499);
  const { issuer, events } = start();
  await issuer.check();
  expect([events, log(fake).length]).toEqual([[], 499]);
  await fill(1, 499);
  await issuer.check();
  await issuer.check();
  expect(events).toEqual([{ checkpoint: "issued", sequence: 502, ms: 0 }]);
  await fill(497, 500);
  await start().issuer.check(); // another process, which knows it from the locator
  expect(log(fake)).toHaveLength(999);
  await fill(3, 997);
  await start().issuer.check();
  expect(ofCheckpoints(fake, "COMMIT")).toBe(2);
  expect((await start().ledger.audit()).withdrawnCopies.size).toBe(1000);
}, 60_000);

/** Everything below uses a ledger that is already due. Building one is slow, so they share it. */
let full: { r2: FakeS3["r2"]; versions: FakeS3["versions"]; world: ReturnType<typeof setup> } | undefined;
async function due() {
  if (!full) {
    const world = setup();
    await world.fill(500);
    full = { world, r2: new Map(world.fake.r2), versions: [...world.fake.versions] };
  }
  const { world, r2, versions } = full;
  world.fake.r2.clear();
  for (const [key, value] of r2) world.fake.r2.set(key, value);
  world.fake.versions.splice(0, Infinity, ...versions);
  world.fake.requests.length = 0;
  world.fake.failWrites = false;
  world.clock.now = Date.UTC(2027, 0, 1);
  return world;
}

it("leaves a sound ledger with a checkpoint, wherever it stops", async () => {
  let writes = 0;
  const commits = new Set<number>();
  for (const lost of [false, true]) {
    for (let stopAt = 1; ; stopAt++) {
      const { fake, clock, start } = await due();
      let count = 0;
      const first = start(async (request, next) => {
        if (request.method !== "GET") count++;
        if (count < stopAt || (count === stopAt && request.method === "GET")) return next();
        if (count === stopAt && lost) await next();
        count = Infinity;
        throw new TypeError("gone");
      });
      await first.issuer.check();
      if (count !== Infinity) { writes = stopAt - 1; break; }
      clock.now += 31 * 60_000; // the lock of the one that is gone has ended
      const { issuer, events } = start();
      await issuer.check();
      await issuer.check();
      expect(events.filter((event) => "failure" in event), `write ${stopAt}`).toEqual([]);
      const state = await start().ledger.audit();
      expect([state.orphanedDecisions.size, state.withdrawnCopies.size], `write ${stopAt}`).toEqual([0, 500]);
      // One that was decided is completed first. The next one follows, because nobody knew of it yet.
      const committed = ofCheckpoints(fake, "COMMIT");
      expect(ofCheckpoints(fake, "PROPOSE") - ofCheckpoints(fake, "ABORT"), `write ${stopAt}`).toBe(committed);
      commits.add(committed);
    }
  }
  expect(writes).toBeGreaterThanOrEqual(8);
  expect([...commits].sort()).toEqual([1, 2]);
}, 120_000);

it("starts a new checkpoint after a failure, and aborts the one it left", async () => {
  const { fake, start } = await due();
  let down = true;
  const { issuer, events } = start(async (request, next) =>
    down && request.method === "PUT" && request.url.includes("/decisions/") ? new Response(null, { status: 503 }) : next());
  await issuer.check();
  expect(events).toEqual([{ checkpoint: "failed", failure: "StorageUnavailableError", records: 500 }]);
  down = false;
  await issuer.check();
  await issuer.check();
  expect([ofCheckpoints(fake, "PROPOSE"), ofCheckpoints(fake, "COMMIT"), ofCheckpoints(fake, "ABORT")]).toEqual([2, 1, 1]);
  expect(events.slice(1)).toMatchObject([{ checkpoint: "issued" }]);
});

it("stops before it writes anything once its lock has ended", async () => {
  const { fake, clock, start } = await due();
  // A checkpoint of its successor, which the one that was held up would abort.
  const other = start();
  vi.spyOn(other.ledger, "commitGrant").mockRejectedValueOnce(new StorageUnavailableError("gone"));
  await other.ledger.writeBaselineCheckpoint(0, "successor").catch(() => {});
  const before = log(fake).length;
  const { issuer, events, ledger } = start();
  const write = ledger.writeBaselineCheckpoint.bind(ledger);
  vi.spyOn(ledger, "writeBaselineCheckpoint").mockImplementation(async (...args) => {
    clock.now += 31 * 60_000;
    return write(...args);
  });
  await issuer.check();
  expect(events).toEqual([{ checkpoint: "busy", records: 501 }]);
  expect(log(fake)).toHaveLength(before);
});

it("completes nothing of another process once its lock has ended", async () => {
  const { fake, clock, start } = await due();
  const other = start((request, next) =>
    request.method === "PUT" && request.url.includes("/witness/") ? Promise.resolve(new Response(null, { status: 503 })) : next());
  await other.cards.record(batch(1)).catch(() => {}); // in Log A and not in B
  const before = [log(fake).length, fake.versions.length];
  expect(before[0]).toBeGreaterThan(before[1]!);
  const { issuer, events, ledger } = start();
  const write = ledger.writeBaselineCheckpoint.bind(ledger);
  vi.spyOn(ledger, "writeBaselineCheckpoint").mockImplementation(async (...args) => {
    clock.now += 31 * 60_000;
    return write(...args);
  });
  await issuer.check();
  expect(events).toMatchObject([{ checkpoint: "busy" }]);
  expect([log(fake).length, fake.versions.length]).toEqual(before);
});

it.each(["looks whether one is due", "looks again with the lock", "issues one"])(
  "tries again with the cards paused if B was never the same twice while it %s", async (step) => {
    const { fake, start } = await due();
    const other = start();
    let left = 0;
    const { issuer, events, ledger, cards } = start(async (request, next) => {
      if (left > 0 && request.method === "GET" && new URL(request.url).searchParams.has("versions")) {
        await other.ledger.recordRestriction({ epoch: 1, op_id: `more_${left}`, op_type: "WITHDRAW_COPY", payload: { copy_id: `more_${left--}` } });
      }
      return next();
    });
    const failures: unknown[] = [];
    const busy = async <T>(call: Promise<T>): Promise<T> => call.catch((error: Error) => { failures.push(error.constructor.name); throw error; });
    const look = ledger.checkpointPosition.bind(ledger);
    const write = ledger.writeBaselineCheckpoint.bind(ledger);
    const MORE = 9; // the first list and one after each of eight passes
    const looks = vi.spyOn(ledger, "checkpointPosition");
    if (step === "looks again with the lock") looks.mockImplementationOnce(look);
    if (step === "issues one") vi.spyOn(ledger, "writeBaselineCheckpoint").mockImplementationOnce((...args) => (left = MORE, busy(write(...args))));
    else looks.mockImplementationOnce(() => (left = MORE, busy(look())));
    const quietly = vi.spyOn(cards, "quietly");
    await issuer.check();
    expect([failures, quietly.mock.calls.length, left]).toEqual([["WitnessBusyError"], 1, 0]);
    expect(events).toMatchObject([{ checkpoint: "issued" }]);
    expect(ofCheckpoints(fake, "COMMIT")).toBe(1);
  });

it("leaves it to one of two processes", async () => {
  const { fake, start } = await due();
  const two = [start(), start()];
  await Promise.all(two.map(({ issuer }) => issuer.check()));
  await Promise.all(two.map(({ issuer }) => issuer.check()));
  const events = two.flatMap((one) => one.events);
  expect(events.filter((event) => !("checkpoint" in event && event.checkpoint === "busy"))).toMatchObject([{ checkpoint: "issued" }]);
  expect(ofCheckpoints(fake, "PROPOSE")).toBe(1);
});

it("waits for another issuer's lock, and looks again once it has the lock", async () => {
  const { fake, clock, start } = await due();
  const other = start();
  const lock = await acquireCheckpointLock(other.logA, () => new Date(clock.now));
  const { issuer, events, ledger } = start();
  await issuer.check();
  expect([events.splice(0), log(fake).length]).toEqual([[{ checkpoint: "busy", records: 500 }], 500]);
  await lock.release();
  const position = ledger.checkpointPosition.bind(ledger);
  vi.spyOn(ledger, "checkpointPosition").mockImplementationOnce(async () => {
    const before = await position();
    await other.ledger.writeBaselineCheckpoint(0, "other");
    return before;
  });
  await issuer.check();
  expect([events, ofCheckpoints(fake, "PROPOSE")]).toEqual([[], 1]);
});

it("does not take down a fence", async () => {
  const { fake, start } = await due();
  fake.r2.set("audit/fence.json", { body: "integrity/someone", etag: '"1"' });
  const { issuer, events } = start();
  await issuer.check();
  expect(events).toEqual([{ checkpoint: "failed", failure: "AuditFencedError" }]);
  expect([fake.r2.has("audit/fence.json"), log(fake).length]).toEqual([true, 500]);
});

it("believes only a locator that names a checkpoint in the log, and repairs any other", async () => {
  const { fake, start, fill } = await due();
  const locator = "checkpoint-index/latest.json";
  const entry = (seq: number) => log(fake)[seq - 1];
  await start().issuer.check();
  await start().cards.record(batch(1)); // 503 and 504
  const good = fake.r2.get(locator)!.body;
  expect(await start().ledger.checkpointPosition()).toEqual({ witnessedSeq: 504, coveredSeq: 500 });
  const wrong = [
    "{",
    JSON.stringify({ proposal: 90_000, commit: 90_001, hash: "0".repeat(64) }),
    JSON.stringify({ proposal: 501, commit: 502, hash: "0".repeat(64) }),
    JSON.stringify({ proposal: 499, commit: 500, hash: entry(500).entry_hash }),
    JSON.stringify({ proposal: 500, commit: 502, hash: entry(502).entry_hash }),
    JSON.stringify({ proposal: 503, commit: 504, hash: entry(504).entry_hash }),
    JSON.stringify({ proposal: 501, commit: 504, hash: entry(504).entry_hash }),
    JSON.stringify({ proposal: 505, commit: 506, hash: "0".repeat(64) }), // where the next checkpoint will be
  ];
  const now = { r2: new Map(fake.r2), versions: [...fake.versions] };
  for (const body of wrong) {
    fake.r2.set(locator, { body, etag: '"1"' });
    const first = start();
    expect(await first.ledger.checkpointPosition(), body).toEqual({ witnessedSeq: 504, coveredSeq: 0 });
    await first.issuer.check();
    expect(JSON.parse(fake.r2.get(locator)!.body), body).toMatchObject({ proposal: 505, commit: 506 });
    // So the next process knows.
    await start().issuer.check();
    expect(log(fake), body).toHaveLength(506);
    fake.r2.clear();
    for (const [key, value] of now.r2) fake.r2.set(key, value);
    fake.versions.splice(0, Infinity, ...now.versions);
  }
  // A later checkpoint is no reason to name an earlier one.
  expect(fake.r2.get(locator)!.body).toBe(good);
  await fill(1, 500);
  const { ledger } = start();
  await ledger.writeBaselineCheckpoint(0, "later");
  const late = fake.r2.get(locator)!.body;
  const { checkpoints } = ledger as unknown as { checkpoints: { publish: (proposal: number, commit: object) => Promise<void> } };
  await checkpoints.publish(501, entry(502));
  expect(fake.r2.get(locator)!.body).toBe(late);
});

it("does not believe a locator whose commit is not the one that was verified", async () => {
  const { fake, start, fill } = await due();
  const { ledger, issuer } = start();
  await issuer.check();
  await fill(1, 500);
  expect(await ledger.checkpointPosition()).toEqual({ witnessedSeq: 503, coveredSeq: 500 });
  const [key, stored] = [...fake.r2].find(([name, { body }]) => name.startsWith("log/") && JSON.parse(body).seq === 502)!;
  const { entry_hash: _, ...fields } = JSON.parse(stored.body);
  const forged = { ...fields, ts: new Date(0).toISOString() };
  const entry_hash = sha256Hex(canonicalJson(forged));
  fake.r2.set(key, { ...stored, body: JSON.stringify({ ...forged, entry_hash }) });
  fake.r2.set("checkpoint-index/latest.json", { body: JSON.stringify({ proposal: 501, commit: 502, hash: entry_hash }), etag: '"1"' });
  expect(await ledger.checkpointPosition()).toEqual({ witnessedSeq: 503, coveredSeq: 0 });
});

it("does not count a checkpoint that Witness B has not seen", async () => {
  const { fake, start } = await due();
  await start().issuer.check();
  fake.versions.shift(); // the newest
  expect(await start().ledger.checkpointPosition()).toEqual({ witnessedSeq: 501, coveredSeq: 0 });
});

it("does not issue again and again if the locator cannot be written", async () => {
  const { fake, start } = await due();
  const { issuer, events } = start(async (request, next) =>
    request.method === "PUT" && request.url.includes("checkpoint-index") ? new Response(null, { status: 403 }) : next());
  await issuer.check();
  await issuer.check();
  expect(events).toMatchObject([{ checkpoint: "issued", sequence: 502 }]);
  expect(ofCheckpoints(fake, "COMMIT")).toBe(1);
});

it("goes on if its events cannot be written", async () => {
  for (const sink of [() => { throw new Error("EPIPE"); }, async () => { throw new Error("EPIPE"); }]) {
    const { fake, start } = await due();
    const { ledger, logA, cards } = start();
    await new CheckpointIssuer(ledger, logA, cards, sink).check();
    expect(ofCheckpoints(fake, "COMMIT")).toBe(1);
  }
});

it("keeps the ledger's epoch, zero included", async () => {
  const { start } = setup();
  const { ledger, issuer, events } = start();
  await ledger.recordRestriction({ epoch: 0, op_id: "w", op_type: "WITHDRAW_COPY", payload: { copy_id: "c" } });
  vi.spyOn(ledger, "checkpointPosition").mockResolvedValue({ witnessedSeq: 500, coveredSeq: 0 });
  await issuer.check();
  expect(events).toMatchObject([{ checkpoint: "issued" }]);
  expect((await ledger.audit()).epoch).toBe(0);
});

it("lets cards through while it works, and covers or keeps each of them", async () => {
  const { fake, start } = await due();
  let grants: Promise<void>[] = [];
  let writes = 0;
  const { issuer, events, cards } = start(async (request, next) => {
    // At every write of the issuance, the same process and another one record a card each.
    if (request.method !== "GET" && writes < 12 && grants.length < 6) {
      const n = ++writes;
      grants.push((n % 2 ? cards : other.cards).record(batch(n)));
    }
    return next();
  });
  const other = start();
  await issuer.check();
  const results = await Promise.allSettled(grants);
  await issuer.check();
  await issuer.check();
  expect(events.at(-1)).toMatchObject({ checkpoint: "issued" });
  for (let n = 1; n <= results.length; n++) await other.cards.record(batch(n));
  const state = await start().ledger.audit();
  expect([state.batches.size, state.withdrawnCopies.size, ofCheckpoints(fake, "COMMIT")]).toEqual([results.length, 500, 1]);
  const fromCheckpoint = await start().ledger.reconstruct();
  expect(fromCheckpoint.batches).toEqual(state.batches);
}, 30_000);

it("gets through although cards are recorded all the time", async () => {
  const { fake, start } = await due();
  let run = true;
  let made = 0;
  const { issuer, events, cards } = start(async (request, next) => {
    await new Promise((resolve) => setImmediate(resolve)); // as a network would, so that everything interleaves
    return next();
  });
  const lanes = [0, 1, 2].map(async (lane) => {
    for (let n = lane; run && n < 300; n += 3) {
      await cards.record(batch(n));
      made++;
    }
  });
  await issuer.check();
  const during = made;
  run = false;
  await Promise.all(lanes);
  expect(events).toMatchObject([{ checkpoint: "issued" }]);
  expect(made).toBeGreaterThan(during); // and the cards went on
  expect((await start().ledger.audit()).batches.size).toBe(made);
  expect(ofCheckpoints(fake, "COMMIT")).toBe(1);
}, 60_000);

it("holds new cards back for a while at most, and lets those under way finish", async () => {
  const order: string[] = [];
  const ends = new Map<string, () => void>();
  const ledger = {
    checkGrant: async () => {},
    findGrant: (opId: string) => new Promise<never>((_, reject) => {
      order.push(`start ${opId}`);
      ends.set(opId, () => { order.push(`end ${opId}`); reject(new Error("enough")); });
    }),
  };
  const cards = new CardLedger(ledger as never);
  const record = (n: number) => cards.record(batch(n)).catch(() => {});
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const first = record(1);
  await turn();
  let finish!: () => void;
  const quiet = cards.quietly(() => { order.push("quiet"); return new Promise<void>((resolve) => { finish = resolve; }); });
  const second = record(2);
  await turn();
  expect(order).toEqual(["start card-batch-1"]);
  ends.get("card-batch-1")!();
  await turn();
  expect(order.slice(1)).toEqual(["end card-batch-1", "quiet"]);
  finish();
  await quiet;
  await turn();
  expect(order.slice(3)).toEqual(["start card-batch-2"]);
  // Nothing under way ends, and the work does not either.
  const stuck = cards.quietly(() => new Promise(() => {}), 20);
  void stuck;
  const third = record(3);
  await turn();
  expect(order).toHaveLength(4);
  await vi.waitFor(() => expect(order[4]).toBe("start card-batch-3"));
  for (const end of ends.values()) end();
  await Promise.all([first, second, third]);
});

it("tries again at once if a card was halfway recorded, and not for anything else", async () => {
  const { fake, start } = await due();
  const { issuer, events, ledger, cards } = start();
  const write = vi.spyOn(ledger, "writeBaselineCheckpoint");
  const quietly = vi.spyOn(cards, "quietly");
  const halfway = new UnwitnessedPrefixError("Checkpoint requires witnessed prefix");
  for (let n = 0; n < 4; n++) write.mockRejectedValueOnce(halfway);
  await issuer.check();
  expect([write.mock.calls.length, ofCheckpoints(fake, "COMMIT"), events.length]).toEqual([5, 1, 1]);
  expect(new Set(write.mock.calls.map(([, opId]) => opId)).size).toBe(1);
  expect(quietly).toHaveBeenCalledTimes(1);
  const busy = start();
  const always = vi.spyOn(busy.ledger, "writeBaselineCheckpoint").mockRejectedValue(halfway);
  vi.spyOn(busy.ledger, "checkpointPosition").mockResolvedValue({ witnessedSeq: 2000, coveredSeq: 0 });
  await busy.issuer.check();
  expect([always.mock.calls.length, busy.events]).toEqual([5, [{ checkpoint: "failed", failure: "UnwitnessedPrefixError", records: 2000 }]]);
  for (const error of [new StorageUnavailableError("gone"), new RecoveryFailClosedError("Witness B gap")]) {
    always.mockClear().mockRejectedValue(error);
    await busy.issuer.check();
    expect(always).toHaveBeenCalledTimes(1);
  }
});

it("survives an epoch that begins while it works", async () => {
  const { fake, start } = await due();
  const { issuer, events, ledger } = start();
  const commit = ledger.commitGrant.bind(ledger);
  vi.spyOn(ledger, "commitGrant").mockImplementationOnce(async (params) => {
    await start().ledger.recordRestriction({ epoch: 2, op_id: "epoch_2", op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2 } });
    return commit(params);
  });
  await issuer.check();
  await issuer.check();
  expect(events).toMatchObject([{ checkpoint: "failed", failure: "SupersededByEpochError" }, { checkpoint: "issued" }]);
  const { epoch } = await start().ledger.audit();
  expect([epoch, ofCheckpoints(fake, "COMMIT")]).toEqual([2, 1]);
});

it("checks every five minutes, and less often while it fails", async () => {
  vi.useFakeTimers();
  const position = vi.fn(async () => ({ witnessedSeq: 0, coveredSeq: 0 }));
  const issuer = new CheckpointIssuer({ checkpointPosition: position, writeBaselineCheckpoint: vi.fn() }, {} as never, {} as never);
  issuer.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(position).toHaveBeenCalledTimes(0); // the first grant is not to wait for it
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(position).toHaveBeenCalledTimes(2);
  position.mockRejectedValue(new Error("down"));
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  position.mockClear();
  for (const minutes of [10, 20, 40, 60, 60]) {
    await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
    expect(position).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(position).toHaveBeenCalledTimes(1);
    position.mockClear();
  }
  position.mockResolvedValue({ witnessedSeq: 0, coveredSeq: 0 });
  await vi.advanceTimersByTimeAsync(65 * 60_000);
  expect(position).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(1);
});
