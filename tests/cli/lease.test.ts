import { describe, expect, it } from "vitest";
import type { Stores } from "../../src/cli/index.js";
import { entryKey } from "../../src/ledger/protocol.js";
import {
  decisionKey, StorageUnavailableError, type ConditionalObjectStore, type WitnessStore,
} from "../../src/ledger/wal.js";
import {
  codes, healthy, lease, minutesAgo, pointer, RECONCILE, SHELL, unknownCodes, type World,
} from "./helpers.js";

async function held(overrides: Record<string, unknown> = {}, intent: Record<string, unknown> = {}) {
  const w = await healthy();
  w.set(SHELL, lease(overrides, intent));
  return w;
}

/** publish-2 proposed at seq 4 and not yet decided. */
async function open() {
  const w = await healthy();
  await w.ledger.proposeGrant(pointer(2));
  return w;
}

const reconcile = (expires_at: string) =>
  JSON.stringify({ holder_id: "reconciler", expires_at, generation: 2, nonce: "n" });

const explain = async (w: World) => (await w.run("freeze explain")).data;

/** Every verdict that lets an operator change the shell or the lease. */
const UNBLOCKED = ["check_console", "no_lease", "wait"];

describe("lease show", () => {
  it("shows a held lease without its holder or its deployments", async () => {
    const w = await held();
    const report = await w.run("lease show");
    expect(report.exit_code).toBe(1);
    expect(codes(report)).toEqual(["shell_lease_held"]);
    expect(report.data.shell_lease).toEqual({
      state: "held", generation: 3, acquired_at: minutesAgo(10), age_seconds: 600, expires_at: minutesAgo(5),
      action: "PROMOTE", takeover: false, expected_epoch: 1, started_at: minutesAgo(10),
      previous_request_exists: true,
    });
    expect(report.summary.join("\n")).toContain("Waiting does not free it.");
    expect(JSON.stringify(report)).not.toMatch(/HOLDER-NAME|TOKEN-NAME|INTENT-NAME|publish-9|dpl_/);
  });

  it("reads released markers as not held", async () => {
    const w = await healthy();
    for (const key of [SHELL, RECONCILE]) w.set(key, JSON.stringify({ state: "released", generation: 4, nonce: "n" }));
    const report = await w.run("lease show");
    expect(report).toMatchObject({
      status: "ok",
      data: { shell_lease: { state: "released", generation: 4 }, reconcile_lock: { state: "released" } },
    });
  });

  it.each([
    ["not JSON", "{"], ["half a lease", '{"lease_generation":1}'],
    ["a generation that does not read back", lease({ lease_generation: 2 ** 60 })],
  ])("finds a lease that is %s", async (_n, body) => {
    const w = await healthy();
    w.set(SHELL, body);
    w.set(RECONCILE, "{");
    const report = await w.run("lease show");
    expect(codes(report)).toEqual(["shell_lease_malformed", "reconcile_lock_malformed"]);
    expect((await w.run("freeze explain")).data.verdict).toBe("malformed_lease");
  });

  it("flags a reconcile lock only while it has not expired", async () => {
    const w = await healthy();
    w.set(RECONCILE, reconcile(minutesAgo(-1)));
    const busy = await w.run("lease show");
    expect(codes(busy)).toEqual(["reconcile_lock_held"]);
    expect((await w.run("freeze explain")).exit_code).toBe(1);
    w.set(RECONCILE, reconcile(minutesAgo(1)));
    const expired = await w.run("lease show");
    expect(expired).toMatchObject({ status: "ok", data: { reconcile_lock: { state: "held", expired: true } } });
    expect((await w.run("freeze explain")).summary.join("\n")).toContain('"The reconcile lock"');
  });
});

describe("freeze explain", () => {
  it("says wait while the lease is young", async () => {
    const w = await held({ acquired_at: minutesAgo(1) }, { started_at: minutesAgo(1) });
    expect(await explain(w)).toMatchObject({ verdict: "wait" });
  });

  it("asks for the console, and says what to look for without naming a deployment", async () => {
    const w = await held();
    const report = await w.run("freeze explain");
    expect(report.exit_code).toBe(1);
    expect(report.data).toMatchObject({
      verdict: "check_console",
      look_for: { type: "promote", started_at: minutesAgo(10), previous_request_exists: true },
      operation: {
        proposal_seq: null, decision: null, decision_seq: null, decision_object: null, commit_recorded: false,
        checked: true,
      },
    });
    const text = report.summary.join("\n");
    expect(text).toContain("Compare the deployment IDs with the lease privately.");
    expect(text).toContain("cannot see whether the primary database activated the pointer");
    expect(report.data.next).toContain(
      "Matching promote succeeded: check that production points to the intended deployment, " +
        "then emergency-rollback.md.");
    expect(report.unchecked).toContain("whether the primary database activated the pointer");
    expect(report.unchecked).toContain("what Vercel did");
    expect(report.unchecked).toContain("before any write, run again with --replay and --expect");
  });

  it("gives the rollback rows for a takeover, with the first operation", async () => {
    const w = await open();
    await w.ledger.abortGrant({ epoch: 1, op_id: "publish-2", ref_seq: 4 });
    w.set(SHELL, lease({}, { action: "ROLLBACK", op_id: "rb-op-rb-op-publish-2" }));
    const data = await explain(w);
    expect(data).toMatchObject({
      verdict: "check_console", look_for: { type: "rollback" },
      original_operation: { proposal_seq: 4, decision: "ABORT", decision_seq: 5, commit_recorded: false },
    });
    expect((data.next as string[]).join(" ")).toContain("Do not run the takeover again.");
  });

  it("warns when the lease's epoch is behind the ledger", async () => {
    const w = await held({}, { expected_epoch: 0 });
    expect(((await explain(w)).next as string[]).join(" ")).toContain("do not run the takeover");
  });
});

describe("a COMMIT blocks rollback and release", () => {
  const failing = (w: World, unreadable: string): ConditionalObjectStore => {
    const { logA } = w.open();
    return {
      get: async (key) => {
        if (key === unreadable) throw new StorageUnavailableError("S3 unavailable");
        return logA.get(key);
      },
      list: (prefix) => logA.list(prefix),
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
  };

  const blocked = async (w: World, verdict: string, stores: Partial<Stores> = {}) => {
    const report = await w.run("freeze explain", {}, stores);
    expect(String(report.data.verdict)).toBe(verdict);
    expect(report.data.next).toBeUndefined();
    expect(report.data.look_for).toBeUndefined();
    expect(report.summary.join("\n")).toMatch(/Do not roll back or release/);
    return report;
  };

  it("when it is witnessed, until the primary is confirmed", async () => {
    const w = await held({}, { op_id: "publish-1" });
    const report = await blocked(w, "commit_requires_primary_confirmation");
    expect(report.data.operation).toEqual({
      proposal_seq: 1, decision: "COMMIT", decision_seq: 2, decision_object: "COMMIT", commit_recorded: true,
      checked: true,
    });
    expect(report.summary.join("\n")).toContain("cannot see whether the primary database activated the pointer");
  });

  it("when only its decision object exists", async () => {
    const w = await open();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    w.set(SHELL, lease({}, { op_id: "publish-2" }));
    const report = await blocked(w, "commit_pending_witness");
    expect(report.data.operation).toMatchObject({ decision_seq: null, decision_object: "COMMIT" });
    expect(report.data.waiting).toEqual({ orphaned_decisions: 1, unwitnessed: 0, commits: 1 });
  });

  it("when its entry is not witnessed", async () => {
    const w = await open();
    const { witnessB } = w.open();
    const before = await witnessB.getHistory();
    await w.ledger.commitGrant({ epoch: 1, op_id: "publish-2", ref_seq: 4 });
    w.set(SHELL, lease({}, { op_id: "publish-2" }));
    // The witness as it stood before the COMMIT.
    const behind: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => before,
    };
    const report = await blocked(w, "commit_pending_witness", { witnessB: behind });
    expect(report.data.waiting).toMatchObject({ unwitnessed: 1, commits: 1 });
  });

  it("of another operation, while that one is still on its way", async () => {
    const w = await open();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    w.set(SHELL, lease());
    await blocked(w, "commit_pending_witness");
  });

  it("on the operation a takeover took over", async () => {
    const w = await held({}, { action: "ROLLBACK", op_id: "rb-op-publish-1" });
    const report = await blocked(w, "commit_requires_primary_confirmation");
    expect(report.data.original_operation).toMatchObject({ decision: "COMMIT", decision_seq: 2 });
  });

  it("whatever the lease's action says", async () => {
    const w = await held({}, { op_id: "publish-1", action: "ROLLBACK" });
    await blocked(w, "commit_requires_primary_confirmation");
  });

  it("while the lease is still young", async () => {
    const w = await held({ acquired_at: minutesAgo(1) }, { op_id: "publish-1", started_at: minutesAgo(1) });
    await blocked(w, "commit_requires_primary_confirmation");
  });

  it("when it is older than the lease, which is escalated", async () => {
    const w = await held({}, { op_id: "publish-1", started_at: minutesAgo(-1) });
    const report = await blocked(w, "unclear");
    expect(report.data.operation).toMatchObject({ commit_recorded: true });
    expect(report.summary.join("\n")).toContain("older than the lease");
    expect(unknownCodes(report)).toContain("records_changed_or_disagree");
  });

  it("when it is sealed after the walk listed the decisions", async () => {
    const w = await open();
    w.set(SHELL, lease({}, { op_id: "publish-2" }));
    const { logA } = w.open();
    let sealed = false;
    // The walk does not ask for a decision that does not exist. The gate does, afterwards.
    const late: ConditionalObjectStore = {
      get: async (key) => {
        if (key === decisionKey("publish-2") && !sealed) {
          sealed = true;
          await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
        }
        return logA.get(key);
      },
      list: (prefix) => logA.list(prefix),
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run("freeze explain", {}, { logA: late });
    expect(sealed).toBe(true);
    expect(report.data.verdict).toBe("unclear");
    expect(UNBLOCKED).not.toContain(report.data.verdict);
    expect(report.summary.join("\n")).toContain("A COMMIT is recorded for this operation.");
  });

  it.each([
    ["no lease", null], ["a released lease", JSON.stringify({ state: "released", generation: 4, nonce: "n" })],
  ])("with %s at all", async (_name, marker) => {
    const w = await open();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    if (marker) w.set(SHELL, marker);
    const report = await blocked(w, "commit_pending_witness");
    expect(report.data.waiting).toMatchObject({ commits: 1 });
  });

  it("when the lease cannot be read", async () => {
    const w = await open();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    const report = await blocked(w, "check_failed", { logA: failing(w, SHELL) });
    expect(report.summary.join("\n")).toContain("A COMMIT may be waiting");
  });

  it("when the walk could not say which entry it belongs to", async () => {
    const w = await open();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    const report = await blocked(w, "check_failed", { logA: failing(w, entryKey(2)) });
    expect(report.data.waiting).toBeUndefined();
    expect(report.summary.join("\n")).toContain("A COMMIT may be waiting");
  });

  it("and a count it could not make is null, not zero", async () => {
    const w = await open();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    w.outage(true);
    await w.ledger.recordRestriction({
      epoch: 1, op_id: "withdraw-2", op_type: "WITHDRAW_COPY", payload: { copy_id: "copy-2" },
    });
    w.outage(false);
    const report = await w.run("freeze explain", {}, { logA: failing(w, entryKey(2)) });
    expect(report.data.waiting).toEqual({ orphaned_decisions: null, unwitnessed: null, commits: null });
  });

  it("over a proposal the witness does not hold, which reconcile refuses", async () => {
    const w = await open();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    const { witnessB } = w.open();
    const without = (await witnessB.getHistory()).slice(0, 3);
    const behind: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => without,
    };
    const report = await w.run("freeze explain", {}, { witnessB: behind });
    expect(codes(report)).toContain("decision_unwitnessed_proposal");
    expect(report.data.verdict).toBe("ledger_fail_closed");
    expect(report.summary.join("\n")).toMatch(/Do not roll back or release/);
  });

  it("an ABORT does not", async () => {
    const w = await open();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "ABORT", ref_intent_id: "intent-2" });
    w.set(SHELL, lease({}, { op_id: "publish-2" }));
    expect(await explain(w)).toMatchObject({
      verdict: "check_console", operation: { decision_object: "ABORT", commit_recorded: false },
      waiting: { commits: 0 },
    });
  });
});

describe("damage and change", () => {
  it("puts damage before the lease", async () => {
    const w = await held();
    w.fake.r2.delete(entryKey(3));
    expect(await explain(w)).toMatchObject({ verdict: "ledger_fail_closed", shell_lease: { state: "held" } });
  });

  it("treats a failed --expect as damage", async () => {
    const w = await held();
    const report = await w.run("freeze explain", { expect: { seq: 3, hash: "0".repeat(64) } });
    expect(report.data.verdict).toBe("ledger_fail_closed");
  });

  it("says unclear when the lease changes during the run", async () => {
    const w = await held();
    const { logA } = w.open();
    let reads = 0;
    const moving: ConditionalObjectStore = {
      get: async (key) => {
        if (key === SHELL && reads++) w.set(SHELL, lease({ lease_generation: 4 }));
        return logA.get(key);
      },
      list: (prefix) => logA.list(prefix),
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run("freeze explain", {}, { logA: moving });
    expect(report.data.verdict).toBe("unclear");
    expect(unknownCodes(report)).toContain("records_changed_or_disagree");
  });

  it("gives the lock facts and no verdict when the witness cannot be read", async () => {
    const w = await held();
    w.outage(true);
    const report = await w.run("freeze explain");
    expect(report.data).toMatchObject({ verdict: "check_failed", shell_lease: { state: "held" } });
    expect(report.exit_code).toBe(1);
    w.fake.r2.delete(SHELL);
    const free = await w.run("freeze explain");
    expect(free).toMatchObject({ exit_code: 2, data: { verdict: "check_failed" } });
  });
});
