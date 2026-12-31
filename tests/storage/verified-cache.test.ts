import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import { createStoresFromEnv } from "../../src/config/index.js";
import { AuditFencedError } from "../../src/ledger/audit-fence.js";
import { entryKey } from "../../src/ledger/protocol.js";
import { decisionKey, LedgerIntegrityError, TwoPhaseLedger } from "../../src/ledger/wal.js";
import { fakeStores, runtime } from "./fakes.js";

const fence = "audit/fence.json";
const witness = "witness/00000000000000000001.json";

async function fixture(sequenced = true) {
  const { fake, env, logA, witnessB, cipher } = fakeStores();
  const checkpoints = { ledgerId: "test", ...generateKeyPairSync("ed25519") };
  const writer = new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
  const grant = { op_id: "restore", epoch: 1, op_type: "REINSTATE_COPY" as const, payload: { copy_id: "copy" } };
  const { entry } = await writer.proposeGrant(grant);
  const ref = { op_id: grant.op_id, epoch: 1, ref_seq: entry.seq };
  if (sequenced) await writer.commitGrant(ref);
  else await writer.writeAtomicDecision({ ...ref, decision: "COMMIT" });
  fake.requests.length = 0;
  const keys = { log: entryKey(1), witness, decision: decisionKey(grant.op_id), payload: entry.payload_blob_key! };
  const reads = (key: string) => fake.requests.filter(r => r.method === "GET" && r.key === key).length;
  const open = (fetch = fake.fetch) => {
    const stores = createStoresFromEnv(env, { ...runtime, fetch });
    return new TwoPhaseLedger(stores.logA, stores.witnessB, { cipher, checkpoints });
  };
  return { fake, env, keys, reads, open };
}

it.each(["log", "witness", "witness hash", "decision", "payload"] as const)(
  "keeps only verified %s bodies across an explicit audit", async kind => {
    const { fake, keys, reads, open } = await fixture();
    const key = kind === "witness hash" ? witness : keys[kind];
    const ledger = open(async request => {
      const response = await fake.fetch(request);
      if (new URL(request.url).pathname.endsWith("/" + key) && reads(key) === 1) {
        const body = await response.text();
        const invalid = kind === "witness hash" ? body.replace(/[0-9a-f]{64}/, "0".repeat(64))
          : kind === "decision" ? body.replace('"epoch":1', '"epoch":2') : body.slice(0, -1);
        return new Response(invalid, { headers: response.headers });
      }
      return response;
    });
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(LedgerIntegrityError);
    expect(fake.r2.has(fence)).toBe(true);
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(AuditFencedError);
    expect(reads(key)).toBe(1);
    await expect(ledger.audit()).resolves.toMatchObject({ witnessedSeq: 2 });
    expect(fake.r2.has(fence)).toBe(false);
    expect(reads(key)).toBe(2);
    await ledger.audit();
    expect(reads(key)).toBe(2);
  });

it.each(["log", "witness"] as const)("keeps the fence while stored %s data fails verification", async kind => {
  const { fake, keys, reads, open } = await fixture();
  const key = keys[kind];
  const object = kind === "log" ? fake.r2.get(key)! : fake.versions.find(v => v.key === key)!;
  object.body = "{";
  const ledger = open();
  await expect(ledger.reconstruct()).rejects.toBeInstanceOf(LedgerIntegrityError);
  await expect(ledger.audit()).rejects.toBeInstanceOf(LedgerIntegrityError);
  expect(fake.r2.has(fence)).toBe(true);
  await expect(open().reconstruct()).rejects.toBeInstanceOf(AuditFencedError);
  expect(reads(key)).toBe(2);
});

it("keeps candidate versions local to the reader confirming its inventory", async () => {
  const { fake, env, reads } = await fixture();
  const confirming = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let lists = 0;
  const { witnessB } = createStoresFromEnv(env, { ...runtime, fetch: async request => {
    const url = new URL(request.url);
    if (url.searchParams.has("versions") && ++lists === 2) {
      confirming.resolve();
      await resume.promise;
    }
    const response = await fake.fetch(request);
    return url.pathname.endsWith("/" + witness) && reads(witness) === 1
      ? new Response("{", { headers: response.headers }) : response;
  } });
  const first = witnessB.getHistory();
  await confirming.promise;
  try {
    expect(witnessB.exportVersions()).toHaveLength(0);
    await expect(witnessB.getHistory()).resolves.toHaveLength(2);
  } finally {
    resume.resolve();
    await expect(first).rejects.toBeInstanceOf(LedgerIntegrityError);
  }
  await expect(witnessB.getHistory()).resolves.toHaveLength(2);
  expect(reads(witness)).toBe(2);
});

it("only remembers a pending decision after its signature verifies", async () => {
  const { fake, keys, reads, open } = await fixture(false);
  const ledger = open(async request => {
    const response = await fake.fetch(request);
    if (new URL(request.url).pathname.endsWith("/" + keys.decision) && reads(keys.decision) === 1) {
      return new Response((await response.text()).replace('"epoch":1', '"epoch":2'), { headers: response.headers });
    }
    return response;
  });
  expect((await ledger.audit()).orphanedDecisions.size).toBe(0);
  expect((await ledger.audit()).orphanedDecisions.has("restore")).toBe(true);
  expect((await ledger.audit()).orphanedDecisions.has("restore")).toBe(true);
  expect(reads(keys.decision)).toBe(2);
});
