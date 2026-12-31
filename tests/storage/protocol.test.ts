import { PlaintextTestCipher } from "./plaintext.js";
import { SerializedShellCoordinator, SHELL_LEASE_KEY } from "../../src/coordinator/vercel.js";
import { describe, expect, it, vi } from "vitest";
import {
  InMemoryObjectStore, InMemoryWitnessStore,
  PreconditionFailedError,
  RecoveryFailClosedError, TwoPhaseLedger,
} from "../../src/ledger/wal.js";
import { createStoresFromEnv } from "../../src/config/index.js";
const entryKey = (n: number) => `log/seq-${String(n).padStart(12, "0")}.json`;
import { fakeStores, runtime } from "./fakes.js";

const grant = { op_id: "grant", op_type: "REINSTATE_COPY" as const, epoch: 1, payload: { copy_id: "c" } };
const restrict = { ...grant, op_id: "restrict", op_type: "WITHDRAW_COPY" as const };
const decision = { op_id: grant.op_id, epoch: 1, ref_seq: 1 };
const cipher = new PlaintextTestCipher();

function shared() {
  const log = new InMemoryObjectStore();
  const witness = new InMemoryWitnessStore();
  const open = () => new TwoPhaseLedger(log, witness, { cipher });
  return { log, witness, open, ledger: open() };
}

describe("cross-process sequencing", () => {
  it("deduplicates simultaneous randomized proposals from independent writers", async () => {
    const { env, fake } = fakeStores();
    const writers = Array.from({ length: 4 }, () => {
      const s = createStoresFromEnv(env, { ...runtime, fetch: fake.fetch });
      return new TwoPhaseLedger(s.logA, s.witnessB, { cipher: s.cipher });
    });
    const results = await Promise.all(writers.map((w) => w.proposeGrant(grant)));
    expect(new Set(results.map((r) => r.entry.seq))).toEqual(new Set([1]));
    expect((await writers[0]!.reconstruct()).logASeq).toBe(1);
    await expect(writers[1]!.proposeGrant({ ...grant, payload: { copy_id: "different" } })).rejects.toThrow(/Conflicting/);
  });

  it.each(["commitGrant", "abortGrant"] as const)("reconciler wins while %s is paused before sequence CAS", async (method) => {
    const { log, ledger, open } = shared();
    await ledger.proposeGrant(grant);
    const put = log.putIfAbsent.bind(log);
    let pause = true;
    log.putIfAbsent = async (k, b) => {
      if (pause && k === entryKey(2)) {
        pause = false;
        await open().reconcilePendingDecisions(1);
      }
      return put(k, b);
    };
    expect((await ledger[method](decision)).entry.seq).toBe(2);
    expect((await open().reconstruct()).logASeq).toBe(2);
  });

  it("keeps an intent ABORT effective across a delayed proposal", async () => {
    const { log, ledger, open } = shared();
    const put = log.putIfAbsent.bind(log);
    log.putIfAbsent = async (k, b) => {
      const result = await put(k, b);
      if (k.startsWith("decisions/")) await open().proposeGrant(grant);
      return result;
    };
    await ledger.abortGrant({ epoch: 1, op_id: grant.op_id, ref_intent_id: "intent" });
    expect((await open().reconstruct()).logASeq).toBe(2);
    await expect(open().commitGrant(decision)).rejects.toBeInstanceOf(PreconditionFailedError);
  });

  it("refuses to heal a truncated withdrawal by append or repair", async () => {
    const { log, ledger, open } = shared();
    await ledger.proposeGrant(grant);
    await ledger.writeAtomicDecision({ op_id: grant.op_id, decision: "COMMIT", ref_seq: 1 });
    await ledger.recordRestriction(restrict);
    log._chaosDelete(entryKey(2));
    await expect(open().recordRestriction({ ...restrict, op_id: "other" })).rejects.toThrow(/truncated/);
    await expect(ledger.reconcilePendingDecisions(1)).rejects.toBeInstanceOf(RecoveryFailClosedError);
    expect(await log.get(entryKey(2))).toBeNull();
  });

  it("catches up in order and recognizes the delayed writer", async () => {
    const { log, witness, ledger, open } = shared();
    const put = log.putIfAbsent.bind(log);
    log.putIfAbsent = async (k, b) => {
      const result = await put(k, b);
      if (k === entryKey(1)) await open().proposeGrant(grant);
      return result;
    };
    expect((await ledger.recordRestriction(restrict)).witnessed).toBe(true);
    expect((await witness.getHistory()).map((v) => v.seq)).toEqual([1, 2]);
    expect((await open().reconstruct()).withdrawnCopies.has("c")).toBe(true);
  });

  it("replays tail restrictions and holds grants pending during a healthy concurrent append", async () => {
    const { witness, ledger, open } = shared();
    await ledger.proposeGrant(grant);
    const real = witness.getHistory.bind(witness);
    vi.spyOn(witness, "getHistory").mockImplementationOnce(async () => {
      const snapshot = await real();
      await open().commitGrant(decision);
      await open().recordRestriction(restrict);
      return snapshot;
    });
    const state = await ledger.reconstruct();
    expect(state.pendingLogACommits.has(grant.op_id)).toBe(true);
    expect(state.withdrawnCopies.has("c")).toBe(true);
    expect(state.witnessedSeq).toBe(1);
    expect(state.logASeq).toBe(3);
  });

  it("resumes every operation after lost conditional responses without repeating entries", async () => {
    const { env, fake } = fakeStores();
    const open = () => {
      const stores = createStoresFromEnv(env, { ...runtime, fetch: async (req) => {
        const response = await fake.fetch(req);
        if (req.method === "PUT" && req.headers.has("if-none-match") && response.ok) throw new Error();
        return response;
      } });
      return new TwoPhaseLedger(stores.logA, stores.witnessB, { cipher: stores.cipher });
    };
    for (let i = 0; i < 2; i++) {
      await open().proposeGrant(grant);
      await open().commitGrant(decision);
      await open().recordRestriction(restrict);
      await open().abortGrant({ op_id: "other", epoch: 1, ref_intent_id: "before" });
    }
    expect((await open().reconstruct()).logASeq).toBe(4);
    expect((await open().reconcilePendingDecisions(1)).drivenCommits).toEqual([]);
  });

  it("reuses a deterministic payload after append failure", async () => {
    const { log, ledger } = shared();
    const put = log.putIfAbsent.bind(log);
    log.putIfAbsent = async (k, b) => {
      if (k.startsWith("log/")) throw new Error("append unavailable");
      return put(k, b);
    };
    await expect(ledger.proposeGrant(grant)).rejects.toThrow();
    log.putIfAbsent = put;
    expect((await ledger.proposeGrant(grant)).entry.seq).toBe(1);
  });
});

it("reports a held reconcile lock and takes over after expiry using a released marker", async () => {
  const { log, witness } = shared();
  const lock = "locks/wal-reconcile.json";
  const ledger = new TwoPhaseLedger(log, witness, { cipher, now: runtime.now });
  const current = await log.putIfAbsent(lock, JSON.stringify({
    holder_id: "first", generation: 1, expires_at: new Date(runtime.now().getTime() + 1000).toISOString(),
  }));
  await expect(ledger.reconcilePendingDecisions(1)).rejects.toThrow(/in progress/);
  const after = new TwoPhaseLedger(log, witness, { cipher, now: () => new Date(runtime.now().getTime() + 2000) });
  await after.reconcilePendingDecisions(1);
  expect(JSON.parse((await log.get(lock))!.body).state).toBe("released");
  await expect(log.putIfMatch(lock, "stale", current.etag)).rejects.toBeInstanceOf(PreconditionFailedError);
});

it("never treats NoSuchBucket as a missing decision", async () => {
  const { env } = fakeStores();
  const { logA } = createStoresFromEnv(env, {
    fetch: async () => new Response("<Error><Code>NoSuchBucket</Code></Error>", { status: 404 }),
  });
  await expect(logA.get("decisions/op.json")).rejects.toBeInstanceOf(RecoveryFailClosedError);
});

it("releases a shell lease by marker even if DELETE ignores its condition", async () => {
  const { log, ledger } = shared();
  const provider = {
    promote: async () => ({ status: 202 }),
    rollback: async () => ({ status: 201 }),
    getSettlementInfo: async () => ({ productionDeploymentId: "initial", lastAliasRequest: null }),
  };
  const coordinator = new SerializedShellCoordinator("fixture", provider, log, ledger, runtime.now);
  const args = { holderId: "holder", tokenId: "fixture", intent: {
    intent_id: "intent", op_id: "op", publication_rev: 1, expected_epoch: 1, action: "PROMOTE" as const,
    prev_deployment_id: "initial", target_deployment_id: "next", prev_last_alias_request: null,
    started_at: runtime.now().toISOString(),
  } };
  await log.putIfAbsent(SHELL_LEASE_KEY, JSON.stringify({ state: "released", generation: 4, nonce: "previous" }));
  expect(await coordinator.readLease()).toBeNull();
  expect((await coordinator.acquireLease(args)).lease.lease_generation).toBe(5);
  const del = vi.spyOn(log, "deleteIfMatch");
  await ledger.reconcilePendingDecisions(1);
  expect(del).not.toHaveBeenCalled();
});

it("does not let a concurrent stale reconstruction drop a newly appended warm prefix", async () => {
  const { fake, env } = fakeStores();
  const after: (string | null)[] = [];
  const stores = createStoresFromEnv(env, { ...runtime, fetch: req => {
    const q = new URL(req.url).searchParams;
    if (q.get("prefix") === "log/seq-") after.push(q.get("start-after"));
    return fake.fetch(req);
  } });
  const ledger = new TwoPhaseLedger(stores.logA, stores.witnessB, { cipher });
  await ledger.recordRestriction(restrict);
  const put = stores.logA.putIfAbsent.bind(stores.logA);
  const list = stores.logA.listObjects.bind(stores.logA);
  let resume!: () => void;
  let listed!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  const snapshot = new Promise<void>(resolve => { listed = resolve; });
  let stale!: ReturnType<typeof ledger.reconstruct>;
  stores.logA.putIfAbsent = async (key, body) => {
    if (key === entryKey(2)) {
      stores.logA.listObjects = async (...args) => {
        const result = await list(...args);
        if (args[0] === "log/seq-") {
          listed();
          await paused;
        }
        return result;
      };
      stale = ledger.reconstruct();
      await snapshot;
    }
    return put(key, body);
  };
  await ledger.recordRestriction({ ...restrict, op_id: "second" });
  resume();
  await stale;
  await ledger.recordRestriction({ ...restrict, op_id: "third" });
  expect(after.at(-1)).toBe(entryKey(1));
});
