import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import { deleteOrderIn } from "../../src/cards/deletions.js";
import { createStoresFromEnv } from "../../src/config/index.js";
import { TwoPhaseLedger } from "../../src/ledger/wal.js";
import { FakeS3, runtime, testEnv } from "../storage/fakes.js";

/** One Log A and one Witness B, and any number of workers that come and go. */
function setup() {
  const fake = new FakeS3();
  fake.pageSize = 1000;
  const env = testEnv();
  const checkpoints = { ledgerId: "cards", ...generateKeyPairSync("ed25519") };
  function start(onRequest: (request: Request, next: () => Promise<Response>) => Promise<Response> = (_, next) => next()) {
    const { logA, witnessB, cipher } = createStoresFromEnv(env, { ...runtime, fetch: (request) => onRequest(request, () => fake.fetch(request)) });
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
    const failures: string[][] = [];
    return { ledger, failures, remove: deleteOrderIn(ledger, (...failure) => failures.push(failure)) };
  }
  return { fake, start, state: () => start().ledger.reconstruct() };
}
const entries = (fake: FakeS3) => [...fake.r2.keys()].filter((key) => key.startsWith("log/seq-")).length;
const raise = (ledger: TwoPhaseLedger, epoch: number) =>
  ledger.recordRestriction({ epoch, op_id: `epoch_${epoch}`, op_type: "EPOCH_INCREMENT", payload: { new_epoch: epoch } });

it("gives the number and hash of one entry, each time it is asked", async () => {
  const { fake, start, state } = setup();
  const first = await start().remove("order_1", 2);
  expect(first).toEqual({ ledgerSeq: 1, headHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const { remove, ledger } = start();
  expect(await remove("order_2", 2)).toMatchObject({ ledgerSeq: 2 });
  expect(await remove("order_1", 2)).toEqual(first);
  await raise(ledger, 2); // what comes later changes nothing
  expect(await start().remove("order_1", 2)).toEqual(first);
  expect(await remove("order_3", 2)).toMatchObject({ ledgerSeq: 4 }); // and a new one is taken at the new epoch
  const { deletedOrders, epoch, witnessedSeq } = await state();
  expect({ deletedOrders: [...deletedOrders].sort(), epoch, witnessedSeq, entries: entries(fake) })
    .toEqual({ deletedOrders: ["order_1", "order_2", "order_3"], epoch: 2, witnessedSeq: 4, entries: 4 });
});

it("gives one entry, wherever the worker stops", async () => {
  let writes = 0;
  for (const lost of [false, true]) {
    for (let stopAt = 1; ; stopAt++) {
      const { fake, start, state } = setup();
      let count = 0;
      const { remove } = start(async (request, next) => {
        if (request.method !== "GET") count++;
        if (count < stopAt || (count === stopAt && request.method === "GET")) return next();
        if (count === stopAt && lost) await next(); // it arrived, and nobody heard
        count = Infinity;
        throw new TypeError("gone");
      });
      const answer = await remove("order_1", 2).catch(() => null);
      if (count !== Infinity) {
        expect(answer).not.toBeNull();
        writes = stopAt - 1;
        break;
      }
      const again = await start().remove("order_1", 2);
      if (answer) expect(again).toEqual(answer);
      expect([again.ledgerSeq, entries(fake), (await state()).witnessedSeq], `write ${stopAt}`).toEqual([1, 1, 1]);
    }
  }
  expect(writes).toBeGreaterThanOrEqual(2);
});

it("gives one entry to two workers at once", async () => {
  const { fake, start } = setup();
  await Promise.allSettled([start(), start()].map(({ remove }) => remove("order_1", 2)));
  const [one, two] = [await start().remove("order_1", 2), await start().remove("order_1", 2)];
  expect(one).toEqual(two);
  expect(entries(fake)).toBe(1);
});

it("does not answer before Witness B has it", async () => {
  const { fake, start } = setup();
  await start().remove("order_0", 2);
  const { remove, failures } = start();
  fake.failWrites = true; // those of B
  await expect(remove("order_1", 2)).rejects.toThrow("not witnessed yet");
  fake.failWrites = false;
  expect(failures).toEqual([["delete-order-order_1-2", "RecoveryFailClosedError"]]);
  expect(entries(fake)).toBe(2); // Log A has it already
  expect(await start().remove("order_1", 2)).toMatchObject({ ledgerSeq: 2 });
  expect(entries(fake)).toBe(2);
});

it("answers nothing while the ledger is fenced, also for an order it knows", async () => {
  const { fake, start } = setup();
  const { remove } = start();
  await remove("order_1", 2);
  await remove("order_0", 2);
  fake.versions.pop(); // B loses its first record
  await expect(start().ledger.audit()).rejects.toThrow();
  expect(fake.r2.has("audit/fence.json")).toBe(true);
  for (const again of [remove, start().remove]) {
    for (const orderId of ["order_1", "order_2"]) await expect(again(orderId, 2)).rejects.toThrow();
  }
});

it("refuses what is no order, and never quotes it", async () => {
  const { fake, start } = setup();
  const { remove, failures } = start();
  for (const request of [["a secret", 2], ["order_1", 0], ["order_1", 1.5], [null, 2]]) {
    await expect(remove(...request as [string, number])).rejects.toThrow("Not a deletion of an order");
  }
  expect(new Set(failures.flat())).toEqual(new Set(["unreadable", "TypeError"]));
  expect(fake.requests).toEqual([]);
});
