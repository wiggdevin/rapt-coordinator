import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { CardLedger, type CardGrant } from "../../src/cards/ledger.js";
import { createStoresFromEnv } from "../../src/config/index.js";
import { TwoPhaseLedger } from "../../src/ledger/wal.js";
import { FakeS3, runtime, testEnv } from "../storage/fakes.js";

const card = (n: number): CardGrant => ({
  opId: `card-copy-copy_${n}`, opType: "CREDENTIAL_MAPPED",
  payload: { credential_hash: String(n).padStart(64, "0"), copy_id: `copy_${n}`, order_id: "order_1", edition_id: "edition_1", batch_id: "batch_1" },
});
const batch: CardGrant = {
  opId: "card-batch-batch_1", opType: "BATCH_MINTED", payload: { batch_id: "batch_1", edition_id: "edition_1", key_id: "0a1b2c3d", size: 2 },
};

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
    return { ledger, failures, cards: new CardLedger(ledger, (...failure) => failures.push(failure)) };
  }
  return { fake, start, state: () => start().ledger.reconstruct() };
}
const raise = (ledger: TwoPhaseLedger, epoch: number) =>
  ledger.recordRestriction({ epoch, op_id: `epoch_${epoch}`, op_type: "EPOCH_INCREMENT", payload: { new_epoch: epoch } });
/** Everything the ledger holds on to for good: one proposal and one decision for each grant, and the epochs. */
const entries = (fake: FakeS3) => [...fake.r2.keys()].filter((key) => key.startsWith("log/seq-")).length;

it("records a batch and its cards for good", async () => {
  const { fake, start, state } = setup();
  const { cards } = start();
  for (const grant of [batch, card(1), card(2)]) await cards.record(grant);
  const { batches, credentialMappings, epoch, pendingLogACommits, witnessedSeq } = await state();
  expect([...batches.values()]).toMatchObject([batch.payload]);
  expect([...credentialMappings.values()]).toMatchObject([card(1).payload, card(2).payload]);
  expect({ epoch, witnessedSeq, pending: pendingLogACommits.size }).toEqual({ epoch: 1, witnessedSeq: 6, pending: 0 });

  fake.requests.length = 0;
  await cards.record(card(1));
  expect(fake.requests).toHaveLength(0);
  await start().cards.record(card(1)); // after a restart it asks the ledger
  expect(entries(fake)).toBe(6);
});

// Payload, proposal, its witness, a marker, the decision, its entry, its witness, and the marker's removal.
it("gives one grant, wherever the worker stops", async () => {
  const writes: number[] = [];
  for (const lost of [false, true]) {
    for (let stopAt = 1; ; stopAt++) {
      const { fake, start, state } = setup();
      await start().cards.record(batch);
      let count = 0;
      const { cards, failures } = start(async (request, next) => {
        if (request.method !== "GET") count++;
        if (count < stopAt || (count === stopAt && request.method === "GET")) return next();
        if (count === stopAt && lost) await next(); // it arrived, and nobody heard
        count = Infinity;
        throw new TypeError("gone");
      });
      const done = await cards.record(card(1)).then(() => true, () => false);
      if (count !== Infinity) {
        expect(done).toBe(true);
        writes.push(stopAt - 1);
        break;
      }
      if (!done) expect(failures).toHaveLength(1);
      await start().cards.record(card(1));
      const { credentialMappings, pendingLogACommits } = await state();
      expect([...credentialMappings.values()], `write ${stopAt}`).toMatchObject([card(1).payload]);
      expect([entries(fake), pendingLogACommits.size], `write ${stopAt}`).toEqual([4, 0]);
    }
  }
  expect(writes[0]).toBeGreaterThanOrEqual(6);
}, 30_000);

it("gives one grant to two workers at once, and asks once for calls that overlap", async () => {
  const { fake, start, state } = setup();
  const one = start(); const two = start();
  const results = await Promise.allSettled([one, one, two].map(({ cards }) => cards.record(card(1))));
  expect(results[0]).toEqual(results[1]);
  expect(one.failures.length).toBeLessThanOrEqual(1);
  await Promise.all([one, two].map(({ cards }) => cards.record(card(1))));
  expect((await state()).credentialMappings.size).toBe(1);
  expect(entries(fake)).toBe(2);
});

it("joins a call that is still going on", async () => {
  const { start } = setup();
  const { cards, ledger } = start();
  const find = vi.spyOn(ledger, "findGrant");
  await Promise.all([cards.record(card(1)), cards.record(card(1))]);
  expect(find).toHaveBeenCalledTimes(1);
});

it("does not call a grant final that Witness B has not seen", async () => {
  const { fake, start, state } = setup();
  let writes = 0;
  const { cards, failures } = start(async (request, next) => {
    // The second write to B is the decision's.
    if (request.method === "PUT" && new URL(request.url).hostname === "witness.invalid" && ++writes >= 2) return new Response(null, { status: 503 });
    return next();
  });
  await expect(cards.record(card(1))).rejects.toThrow("not witnessed");
  expect(failures).toEqual([["card-copy-copy_1", "RecoveryFailClosedError"]]);
  expect(entries(fake)).toBe(2);
  await start().cards.record(card(1));
  expect((await state()).credentialMappings.size).toBe(1);
  expect(entries(fake)).toBe(2);
});

it("goes on after the epoch has changed, and never changes it", async () => {
  const { fake, start, state } = setup();
  const { cards, ledger } = start();
  await cards.record(card(1));
  const { opId: op_id, opType: op_type, payload } = card(2);
  await ledger.proposeGrant({ epoch: 1, op_id, op_type, payload });
  await raise(ledger, 2);
  const again = start().cards;
  for (const n of [1, 2, 3]) await again.record(card(n));
  const { epoch, credentialMappings } = await state();
  expect([epoch, credentialMappings.size, entries(fake)]).toEqual([2, 3, 7]);
});

it("grants under the next name once an epoch has voided the decision, as often as it takes", async () => {
  const { fake, start, state } = setup();
  const { ledger } = start();
  const { opId, opType: op_type, payload } = card(1);
  for (const [epoch, op_id] of [[1, opId], [2, `${opId}.2`]] as const) {
    const { entry } = await ledger.proposeGrant({ epoch, op_id, op_type, payload });
    await ledger.writeAtomicDecision({ epoch, op_id, decision: "COMMIT", ref_seq: entry.seq });
    await raise(ledger, epoch + 1);
  }
  await start().cards.record(card(1));
  await start().cards.record(card(1)); // and finds it there again
  expect([...(await state()).credentialMappings.values()]).toMatchObject([payload]);
  expect(entries(fake)).toBe(6);
  expect((await ledger.findGrant(`${opId}.3`)).proposal?.epoch).toBe(3);
});

it("keeps the name when the epoch changes before the decision", async () => {
  const { start, state } = setup();
  const { cards, ledger } = start();
  const commit = ledger.commitGrant.bind(ledger);
  vi.spyOn(ledger, "commitGrant").mockImplementationOnce(async (params) => {
    await raise(start().ledger, 2);
    return commit(params);
  });
  await expect(cards.record(card(1))).rejects.toThrow("superseded");
  await cards.record(card(1));
  expect((await state()).credentialMappings.size).toBe(1);
  expect((await ledger.findGrant("card-copy-copy_1.2")).proposal).toBeNull();
});

it("refuses another card under a known name, an aborted grant, and anything else", async () => {
  const { fake, start } = setup();
  const { cards, ledger, failures } = start();
  await cards.record(card(1));
  const other = { ...card(1), payload: { ...card(2).payload } } as CardGrant;
  await expect(cards.record(other)).rejects.toThrow("Conflicting");

  const { opId: op_id, opType: op_type, payload } = card(3);
  const { entry } = await ledger.proposeGrant({ epoch: 1, op_id, op_type, payload });
  await ledger.abortGrant({ epoch: 1, op_id, ref_seq: entry.seq });
  await expect(cards.record(card(3))).rejects.toThrow("aborted");

  const before = entries(fake);
  failures.length = 0;
  const bad = [
    { ...card(4), opType: "REINSTATE_COPY" }, { ...card(4), opId: "a.2" }, { ...card(4), email: "x" }, { ...card(4), opId: undefined },
    { ...card(4), payload: { ...card(4).payload, secret: "x" } }, { ...card(4), payload: batch.payload }, null,
  ];
  for (const grant of bad) await expect(cards.record(grant as CardGrant)).rejects.toThrow(/^Not a card grant$/);
  expect(failures).toEqual(bad.map(() => ["unreadable", "TypeError"]));
  expect(entries(fake)).toBe(before);
});

it("gives up on a grant that is void every time, and survives a broken log", async () => {
  const { ledger } = setup().start();
  const { SupersededByEpochError } = await import("../../src/ledger/wal.js");
  vi.spyOn(ledger, "proposeGrant").mockRejectedValue(new SupersededByEpochError(2));
  const outcome = vi.spyOn(ledger, "getDecisionOutcome").mockResolvedValue({ status: "superseded", epoch: 2 });
  const cards = new CardLedger(ledger, () => { throw new Error("log is full"); });
  await expect(cards.record(card(1))).rejects.toThrow("void");
  expect(outcome.mock.calls.map(([id]) => id).slice(0, 3)).toEqual(["card-copy-copy_1", "card-copy-copy_1.2", "card-copy-copy_1.3"]);
  expect(outcome).toHaveBeenCalledTimes(10);
});
