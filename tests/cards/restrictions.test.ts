import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import { CardLedger } from "../../src/cards/ledger.js";
import { deleteOrderIn, withdrawCopyIn } from "../../src/cards/restrictions.js";
import { createStoresFromEnv } from "../../src/config/index.js";
import { TwoPhaseLedger } from "../../src/ledger/wal.js";
import { FakeS3, runtime, testEnv } from "../storage/fakes.js";

/** One Log A and one Witness B, and any number of workers that come and go. */
function setup(signed = true) {
  const fake = new FakeS3();
  fake.pageSize = 1000;
  const env = testEnv();
  const checkpoints = { ledgerId: "cards", ...generateKeyPairSync("ed25519") };
  function start(onRequest: (request: Request, next: () => Promise<Response>) => Promise<Response> = (_, next) => next()) {
    const { logA, witnessB, cipher } = createStoresFromEnv(env, { ...runtime, fetch: (request) => onRequest(request, () => fake.fetch(request)) });
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher, ...(signed && { checkpoints }) });
    const failures: string[][] = [];
    const onFailure = (...failure: string[]) => void failures.push(failure);
    return { ledger, failures, remove: deleteOrderIn(ledger, onFailure), withdraw: withdrawCopyIn(ledger, onFailure) };
  }
  return { fake, start, state: () => start().ledger.reconstruct() };
}
const witnessHost = new URL(testEnv().WITNESS_B_ENDPOINT!).hostname;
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
  await expect(remove("order_1", 2)).rejects.toThrow();
  fake.failWrites = false;
  expect(failures).toEqual([["delete-order-order_1-2", expect.any(String)]]);
  expect(entries(fake)).toBe(2); // Log A has it already
  expect(await start().remove("order_1", 2)).toMatchObject({ ledgerSeq: 2 });
  expect(entries(fake)).toBe(2);
});

it("gets the entry into a Witness B that is slower than a restriction waits for", async () => {
  const { fake, start, state } = setup();
  const { remove, failures } = start(async (request, next) => {
    const { hostname, searchParams } = new URL(request.url);
    if (hostname === witnessHost && searchParams.has("versions")) await new Promise((resolve) => setTimeout(resolve, 1_100));
    return next();
  });
  const first = await remove("order_1", 2);
  expect(first).toMatchObject({ ledgerSeq: 1 });
  expect(await remove("order_1", 2)).toEqual(first);
  expect([entries(fake), (await state()).witnessedSeq, failures]).toEqual([1, 1, []]);
}, 30_000);

it("answers within rapt-private's 10 seconds from a slow Witness B with a long history, also when asked again", async () => {
  for (const checkpoint of [false, true]) {
    const { fake, start, state } = setup();
    let wait = 0;
    let listings = 0;
    const { ledger, withdraw } = start(async (request, next) => {
      const { hostname, searchParams } = new URL(request.url);
      if (hostname === witnessHost && searchParams.has("versions")) {
        listings++;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      return next();
    });
    for (let i = 0; i < 8; i++) await withdraw(`old_${i}`, 1);
    if (checkpoint) await ledger.writeBaselineCheckpoint(1, "base");
    fake.pageSize = 1;
    [wait, listings] = [1_100, 0];
    for (const copy of ["new", "new", "old_0"]) { // old_0 is the first entry of all
      const from = performance.now();
      await withdraw(copy, 1);
      expect(performance.now() - from, `${copy}, ${checkpoint ? "with" : "without"} a checkpoint`).toBeLessThan(9_000);
    }
    expect(listings).toBeLessThan(20);
    wait = 0;
    fake.pageSize = 1000;
    const { withdrawnCopies } = await state();
    expect([withdrawnCopies.size, withdrawnCopies.has("new")]).toEqual([9, true]);
  }
}, 90_000);

it.each([["keys but no checkpoint", true], ["no checkpoint keys", false]])("does not witness from memory what Log A has lost, with %s", async (_, signed) => {
  const { fake, start } = setup(signed);
  const { ledger, withdraw } = start();
  for (const copy of ["one", "two", "three"]) await withdraw(copy, 1);
  const { entry } = await ledger.recordRestriction({ epoch: 1, op_id: "withdraw-copy-one-1", op_type: "WITHDRAW_COPY", payload: { copy_id: "one" } });
  expect(entry.seq).toBe(1);
  await ledger.witnessEntry(entry);
  const [first] = [...fake.r2.keys()].filter((key) => key.startsWith("log/seq-")).sort();
  fake.r2.delete(first!);
  await expect(ledger.witnessEntry(entry)).rejects.toThrow();
});

it("answers nothing if the ledger is found broken during the last write", async () => {
  const { fake, start } = setup();
  await start().remove("order_0", 2);
  const { remove, failures } = start(async (request, next) => {
    const answer = await next();
    if (new URL(request.url).hostname === witnessHost && request.method === "PUT") fake.r2.set("audit/fence.json", { body: "{}", etag: '"broken"' });
    return answer;
  });
  await expect(remove("order_1", 2)).rejects.toThrow();
  expect(fake.versions).toHaveLength(2); // B has the entry, so only the fence speaks against it
  expect(failures).toHaveLength(1);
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

it("withdraws the very copy that the grant names, and only a later reinstatement undoes that", async () => {
  const { fake, start, state } = setup();
  const { ledger, withdraw } = start();
  const card = (n: number) => ({
    opId: `card-${n}`, opType: "CREDENTIAL_MAPPED" as const,
    payload: { credential_hash: String(n).repeat(64), copy_id: `copy_${n}`, order_id: "order_1", edition_id: "edition", batch_id: "batch" },
  });
  const cards = new CardLedger(ledger);
  for (const n of [1, 2]) await cards.record(card(n));
  const first = await withdraw("copy_1", 1);
  expect(await start().withdraw("copy_1", 1)).toEqual(first);
  await withdraw("copy_3", 1); // before its grant, which comes too late then
  await cards.record(card(3));
  const off = async () => {
    const { withdrawnCopies, credentialMappings } = await state();
    return [...credentialMappings.values()].map(({ copy_id }) => String(copy_id)).filter((id) => withdrawnCopies.has(id)).sort();
  };
  expect(await off()).toEqual(["copy_1", "copy_3"]);

  const { entry } = await ledger.proposeGrant({ epoch: 1, op_id: "back", op_type: "REINSTATE_COPY", payload: { copy_id: "copy_1" } });
  await ledger.commitGrant({ epoch: 1, op_id: "back", ref_seq: entry.seq });
  expect(await off()).toEqual(["copy_3"]);
  const before = entries(fake);
  expect(await withdraw("copy_1", 1)).toEqual(first); // the old one, so it changes nothing
  expect([entries(fake), await off()]).toEqual([before, ["copy_3"]]);
  await withdraw("copy_1", 2);
  expect(await off()).toEqual(["copy_1", "copy_3"]);
});

it("does not call a card withdrawn before Witness B has it", async () => {
  const { fake, start, state } = setup();
  const { withdraw, failures } = start();
  await withdraw("copy_0", 1);
  fake.failWrites = true;
  await expect(withdraw("copy_1", 1)).rejects.toThrow();
  await expect(withdraw("a secret", 1)).rejects.toThrow("Not a withdrawal of a card");
  fake.failWrites = false;
  expect(failures).toEqual([["withdraw-copy-copy_1-1", expect.any(String)], ["unreadable", "TypeError"]]);
  expect(await start().withdraw("copy_1", 1)).toMatchObject({ ledgerSeq: 2 });
  expect([...(await state()).withdrawnCopies].sort()).toEqual(["copy_0", "copy_1"]);
});
