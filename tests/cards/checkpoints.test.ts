import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { CheckpointIssuer } from "../../src/cards/checkpoints.js";
import { CardLedger, type CardGrant } from "../../src/cards/ledger.js";
import { createStoresFromEnv } from "../../src/config/index.js";
import { RecoveryFailClosedError, StorageUnavailableError } from "../../src/ledger/errors.js";
import { acquireCheckpointLock } from "../../src/ledger/lease.js";
import { TwoPhaseLedger } from "../../src/ledger/wal.js";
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
    const issuer = new CheckpointIssuer(ledger, logA, (event) => events.push(event), () => new Date(clock.now));
    return { ledger, logA, events, issuer, cards: new CardLedger(ledger) };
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
  await fill(499, 500);
  await start().issuer.check(); // another process, which knows it from the locator
  expect(log(fake)).toHaveLength(1001);
  await fill(1, 999);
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

it("goes on with its own checkpoint after a failure", async () => {
  const { fake, start } = await due();
  let down = true;
  const { issuer, events } = start(async (request, next) =>
    down && request.method === "PUT" && request.url.includes("/decisions/") ? new Response(null, { status: 503 }) : next());
  await issuer.check();
  expect(events).toEqual([{ checkpoint: "failed", failure: "StorageUnavailableError", records: 500 }]);
  down = false;
  await issuer.check();
  expect([ofCheckpoints(fake, "PROPOSE"), ofCheckpoints(fake, "COMMIT"), ofCheckpoints(fake, "ABORT")]).toEqual([1, 1, 0]);
});

it("takes a new name once its checkpoint was aborted", async () => {
  const { fake, start } = await due();
  const { issuer, events, ledger } = start();
  const write = ledger.writeBaselineCheckpoint.bind(ledger);
  const names: string[] = [];
  vi.spyOn(ledger, "writeBaselineCheckpoint").mockImplementation(async (epoch, opId) => {
    names.push(opId);
    if (names.length === 1) {
      vi.spyOn(ledger, "commitGrant").mockRejectedValueOnce(new StorageUnavailableError("gone"));
      await write(epoch, opId).catch(() => {});
      await start().ledger.writeBaselineCheckpoint(0, "other"); // aborts it
      vi.spyOn(ledger, "checkpointPosition").mockResolvedValue({ witnessedSeq: 2000, checkpointSeq: 0 });
    }
    return write(epoch, opId);
  });
  await issuer.check();
  expect(events).toMatchObject([{ checkpoint: "failed" }]);
  await issuer.check();
  expect(events[1]).toMatchObject({ checkpoint: "issued" });
  expect(new Set(names).size).toBe(2);
  expect(ofCheckpoints(fake, "COMMIT")).toBe(2);
});

it("leaves it to one of two processes", async () => {
  const { fake, start } = await due();
  const two = [start(), start()];
  await Promise.all(two.map(({ issuer }) => issuer.check()));
  await Promise.all(two.map(({ issuer }) => issuer.check()));
  expect(two.flatMap(({ events }) => events)).toMatchObject([{ checkpoint: "issued" }]);
  expect(ofCheckpoints(fake, "PROPOSE")).toBe(1);
});

it("waits for another issuer's lock, and looks again once it has the lock", async () => {
  const { fake, clock, start } = await due();
  const other = start();
  const lock = await acquireCheckpointLock(other.logA, () => new Date(clock.now));
  const { issuer, events, ledger } = start();
  await issuer.check();
  expect([events, log(fake).length]).toEqual([[], 500]);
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

it("does not issue again and again if the locator cannot be used", async () => {
  const { fake, start } = await due();
  for (const body of ["{", JSON.stringify({ proposal: 90_000, commit: 90_001, hash: "0".repeat(64) })]) {
    fake.r2.set("checkpoint-index/latest.json", { body, etag: '"1"' });
    expect(await start().ledger.checkpointPosition()).toEqual({ witnessedSeq: 500, checkpointSeq: 0 });
  }
  const { issuer, events, ledger } = start();
  vi.spyOn(ledger, "checkpointPosition").mockResolvedValue({ witnessedSeq: 502, checkpointSeq: 0 });
  await issuer.check();
  await issuer.check();
  expect(events).toMatchObject([{ checkpoint: "issued", sequence: 502 }]);
});

it("keeps the ledger's epoch, zero included", async () => {
  const { start } = setup();
  const { ledger, issuer, events } = start();
  await ledger.recordRestriction({ epoch: 0, op_id: "w", op_type: "WITHDRAW_COPY", payload: { copy_id: "c" } });
  vi.spyOn(ledger, "checkpointPosition").mockResolvedValue({ witnessedSeq: 500, checkpointSeq: 0 });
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

it("tries again at once if a card was halfway recorded, and not for anything else", async () => {
  const { fake, start } = await due();
  const { issuer, events, ledger } = start();
  const write = vi.spyOn(ledger, "writeBaselineCheckpoint");
  const halfway = new RecoveryFailClosedError("Checkpoint requires witnessed prefix");
  for (let n = 0; n < 4; n++) write.mockRejectedValueOnce(halfway);
  await issuer.check();
  expect([write.mock.calls.length, ofCheckpoints(fake, "COMMIT"), events.length]).toEqual([5, 1, 1]);
  const busy = start();
  const always = vi.spyOn(busy.ledger, "writeBaselineCheckpoint").mockRejectedValue(halfway);
  vi.spyOn(busy.ledger, "checkpointPosition").mockResolvedValue({ witnessedSeq: 2000, checkpointSeq: 0 });
  await busy.issuer.check();
  expect([always.mock.calls.length, busy.events]).toEqual([5, [{ checkpoint: "failed", failure: "RecoveryFailClosedError", records: 2000 }]]);
  always.mockClear().mockRejectedValue(new StorageUnavailableError("gone"));
  await busy.issuer.check();
  expect(always).toHaveBeenCalledTimes(1);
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
  const position = vi.fn(async () => ({ witnessedSeq: 0, checkpointSeq: 0 }));
  const issuer = new CheckpointIssuer({ checkpointPosition: position, writeBaselineCheckpoint: vi.fn() }, {} as never, () => {});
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
  position.mockResolvedValue({ witnessedSeq: 0, checkpointSeq: 0 });
  await vi.advanceTimersByTimeAsync(65 * 60_000);
  expect(position).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(1);
});
