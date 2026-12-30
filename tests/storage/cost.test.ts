import { expect, it } from "vitest";
import { createStoresFromEnv } from "../../src/config/index.js";
import { RecoveryFailClosedError, TwoPhaseLedger, canonicalJson, sha256Hex } from "../../src/ledger/wal.js";
import { entryKey, toWitness } from "../../src/ledger/protocol.js";
import { fakeStores, runtime } from "./fakes.js";

it("bounds warm requests at 2,500 entries and restores from an authenticated checkpoint", async () => {
  const { logA, witnessB, fake, env, cipher } = fakeStores();
  fake.pageSize = 1000;
  let prev_hash = "0".repeat(64);
  for (let seq = 1; seq <= 2500; seq++) {
    const base = {
      epoch: 1, seq, prev_hash, kind: "RESTRICT" as const, op_type: "WITHDRAW_COPY" as const,
      op_id: String(seq), payload: { copy_id: String(seq) }, ts: runtime.now().toISOString(),
    };
    const entry = { ...base, entry_hash: sha256Hex(canonicalJson(base)) };
    prev_hash = entry.entry_hash;
    fake.r2.set(entryKey(seq), { body: JSON.stringify(entry), etag: `"${seq}"` });
    fake.addVersion(`witness/${String(seq).padStart(20, "0")}.json`, canonicalJson(toWitness(entry)));
  }
  const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
  expect((await ledger.reconstruct()).withdrawnCopies.size).toBe(2500);
  fake.requests.length = 0;
  await ledger.proposeGrant({ epoch: 1, op_id: "undo", op_type: "REINSTATE_COPY", payload: { copy_id: "1" } });
  await ledger.commitGrant({ epoch: 1, op_id: "undo", ref_seq: 2501 });
  const grant = fake.requests.length;
  expect(grant).toBeLessThanOrEqual(20);
  fake.requests.length = 0;
  await ledger.reconcilePendingDecisions(1);
  const reconcile = fake.requests.length;
  expect(reconcile).toBeLessThanOrEqual(20);
  await ledger.writeBaselineCheckpoint(1, "baseline");
  await ledger.recordRestriction({ epoch: 1, op_id: "later", op_type: "WITHDRAW_COPY", payload: { copy_id: "new" } });
  fake.requests.length = 0;
  const cold = () => {
    const stores = createStoresFromEnv(env, { ...runtime, fetch: fake.fetch });
    return new TwoPhaseLedger(stores.logA, stores.witnessB, { cipher: stores.cipher });
  };
  const restored = await cold().reconstruct();
  expect(restored.withdrawnCopies.has("new")).toBe(true);
  expect(restored.withdrawnCopies.has("1")).toBe(false);
  const bodies = fake.requests.filter((r) => r.method === "GET" && r.key);
  expect(bodies).toHaveLength(3);
  expect(bodies.some((r) => r.key === entryKey(2505))).toBe(true);
  console.info({ grant, reconcile, cold: fake.requests.length, bodies: bodies.length });
  fake.r2.delete(entryKey(1));
  await expect(cold().reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
}, 30_000);
