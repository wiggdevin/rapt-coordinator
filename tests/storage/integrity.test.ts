import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  AesGcmPayloadCipher, InMemoryObjectStore, InMemoryWitnessStore, PayloadDecryptionError,
  PlaintextTestCipher, PreconditionFailedError, PrimaryHookError, ReconcileBusyError,
  RecoveryFailClosedError, StorageUnavailableError, TwoPhaseLedger, canonicalJson, sha256Hex,
} from "../../src/ledger/wal.js";
import { entryKey, toWitness } from "../../src/ledger/protocol.js";
import { acquireReconcileLock } from "../../src/ledger/lease.js";
import { StorageAuthError, UnsupportedConditionalError } from "../../src/storage/index.js";
import { runtime } from "./fakes.js";

const grant = { op_id: "grant", op_type: "REINSTATE_COPY" as const, epoch: 1, payload: { copy_id: "c" } };
const restrict = { ...grant, op_id: "restrict", op_type: "WITHDRAW_COPY" as const };
const cipher = new PlaintextTestCipher();

function shared() {
  const log = new InMemoryObjectStore();
  const witness = new InMemoryWitnessStore();
  const open = () => new TwoPhaseLedger(log, witness, { cipher });
  return { log, witness, open, ledger: open() };
}

describe("reconciliation and integrity", () => {
  it("recovers lost lock ACKs, reports contention, fences expiry and surfaces release failure", async () => {
    const { log, ledger } = shared();
    const put = log.putIfAbsent.bind(log);
    log.putIfAbsent = async (k, b) => { await put(k, b); throw new StorageUnavailableError(); };
    let time = Date.now();
    const first = await acquireReconcileLock(log, () => new Date(time));
    await expect(ledger.reconcilePendingDecisions(1)).rejects.toBeInstanceOf(ReconcileBusyError);
    time += 300001;
    const second = await acquireReconcileLock(log, () => new Date(time));
    expect(() => first.check()).toThrow(ReconcileBusyError);
    await expect(first.release()).rejects.toBeInstanceOf(PreconditionFailedError);
    await second.release();
    const replace = log.putIfMatch.bind(log);
    log.putIfMatch = async (k, b, etag) => {
      if (JSON.parse(b).state === "released") throw new StorageUnavailableError();
      return replace(k, b, etag);
    };
    await expect(ledger.reconcilePendingDecisions(1)).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  it("propagates fork, auth, unsupported operation and hook failures separately from outages", async () => {
    for (const error of [new RecoveryFailClosedError("fork"), new StorageAuthError(), new UnsupportedConditionalError()]) {
      const { witness, ledger } = shared();
      witness.commitHead = async () => { throw error; };
      await expect(ledger.recordRestriction(restrict)).rejects.toBe(error);
    }
    const { witness, log } = shared();
    const ledger = new TwoPhaseLedger(log, witness, { cipher, primaryHook: {
      async markPendingDurable() {},
      async finalizeRestriction() { throw new Error(); },
    } });
    await expect(ledger.recordRestriction(restrict)).rejects.toBeInstanceOf(PrimaryHookError);
    expect((await witness.getHead())?.seq).toBe(1);
  });

  it("fails every lookup when a listed object disappears", async () => {
    const { log, ledger } = shared();
    log.list = async () => [entryKey(1)];
    await expect(ledger.findProposalForOp("x")).rejects.toThrow(/missing/);
    await expect(ledger.findSequencedDecisionForOp("x")).rejects.toThrow(/missing/);
    await expect(ledger.recordRestriction(restrict)).rejects.toThrow(/missing/);
  });

  it.each(["duplicate", "digest", "reference", "intent"])("rejects a validly chained decision with invalid %s", async (bad) => {
    const { log, witness, ledger } = shared();
    const { entry } = await ledger.proposeGrant(grant);
    const dec = await ledger.writeAtomicDecision({ op_id: grant.op_id, decision: "COMMIT", ref_seq: 1 });
    const base = { epoch: 1, seq: 2, prev_hash: entry.entry_hash, kind: "COMMIT" as const, op_id: grant.op_id,
      ref_seq: bad === "reference" ? 2 : 1, ref_intent_id: bad === "intent" ? "x" : undefined,
      decision_hash: bad === "digest" ? undefined : dec.hash, ts: runtime.now().toISOString() };
    for (let seq = 2; seq <= (bad === "duplicate" ? 3 : 2); seq++) {
      const fields = { ...base, seq };
      const e = { ...fields, entry_hash: sha256Hex(canonicalJson(fields)) };
      await log.putIfAbsent(entryKey(seq), JSON.stringify(e));
      await witness.commitHead(toWitness(e));
      base.prev_hash = e.entry_hash;
    }
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
  });
});

it("requires a cipher, copies and hides key material, binds context and supports rotation", async () => {
  const { log, witness } = shared();
  // @ts-expect-error missing configuration also fails at runtime
  expect(() => new TwoPhaseLedger(log, witness)).toThrow(/cipher required/);
  const key = randomBytes(32);
  const rotated = new AesGcmPayloadCipher(new Map([["old", key], ["current", randomBytes(32)]]), "current");
  const old = new AesGcmPayloadCipher(key, "old");
  key.fill(0);
  const body = old.encrypt("hello", grant);
  expect(rotated.decrypt(body, grant)).toBe("hello");
  expect(JSON.stringify(old)).toBe("{}");
  expect(inspect(old).includes("Buffer")).toBe(false);
  for (const change of [{ epoch: 2 }, { op_id: "other" }, { op_type: "other" }]) {
    expect(() => rotated.decrypt(body, { ...grant, ...change })).toThrow(PayloadDecryptionError);
  }
  for (const change of [{ iv: "AA==" }, { tag: "AAAAAA==" }, { kid: "missing" }]) {
    expect(() => rotated.decrypt(JSON.stringify({ ...JSON.parse(body), ...change }), grant)).toThrow(PayloadDecryptionError);
  }
  await new TwoPhaseLedger(log, witness, { cipher: old }).proposeGrant(grant);
  await expect(new TwoPhaseLedger(log, witness, { cipher: new AesGcmPayloadCipher(randomBytes(32)) })
    .reconcilePendingDecisions(1)).rejects.toBeInstanceOf(PayloadDecryptionError);
});

it("recovers a lost unwitnessed COMMIT without allowing it to lift a later withdrawal", async () => {
  const { ledger, log, witness } = shared();
  await ledger.proposeGrant(grant);
  const commit = witness.commitHead.bind(witness);
  witness.commitHead = async () => { throw new StorageUnavailableError(); };
  expect((await ledger.commitGrant({ op_id: grant.op_id, ref_seq: 1, epoch: 1 })).witnessed).toBe(false);
  witness.commitHead = commit;
  log._chaosDelete(entryKey(2));
  expect((await ledger.reconstruct()).orphanedDecisions.size).toBe(1);
  await ledger.recordRestriction(restrict);
  await ledger.reconcilePendingDecisions(1);
  expect((await ledger.reconstruct()).withdrawnCopies.has("c")).toBe(true);
});

it("recognizes a restriction retried across a takeover epoch without moving its sequence", async () => {
  const { ledger, open } = shared();
  const first = await ledger.recordRestriction(restrict);
  await ledger.recordRestriction({ op_id: "bump", epoch: 2, op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2 } });
  const retry = await open().recordRestriction({ ...restrict, epoch: 2 });
  expect(retry.entry).toEqual(first.entry);
  expect((await open().reconstruct()).logASeq).toBe(2);
  await expect(open().recordRestriction({ ...restrict, epoch: 2, payload: { copy_id: "different" } }))
    .rejects.toBeInstanceOf(PreconditionFailedError);
});
