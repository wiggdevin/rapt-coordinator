import { describe, expect, it } from "vitest";
import { entryKey } from "../../src/ledger/protocol.js";
import type { ConditionalObjectStore } from "../../src/ledger/wal.js";
import {
  codes, healthy, lease, minutesAgo, pointer, RECONCILE, SHELL, unknownCodes, type World,
} from "./helpers.js";

async function held(overrides: Record<string, unknown> = {}, intent: Record<string, unknown> = {}) {
  const w = await healthy();
  w.set(SHELL, lease(overrides, intent));
  return w;
}

const reconcile = (expires_at: string) =>
  JSON.stringify({ holder_id: "reconciler", expires_at, generation: 2, nonce: "n" });

describe("lease show", () => {
  it("shows a held lease without its holder", async () => {
    const w = await held();
    const report = await w.run("lease show");
    expect(report.exit_code).toBe(1);
    expect(codes(report)).toEqual(["shell_lease_held"]);
    expect(report.data.shell_lease).toMatchObject({
      state: "held", generation: 3, action: "PROMOTE", age_seconds: 600, takeover: false,
      prev_deployment_id: "dpl_previous", target_deployment_id: "dpl_target",
      previous_request: { type: "promote", job_status: "succeeded" },
    });
    expect(report.summary.join("\n")).toContain("Waiting does not free it.");
    expect(JSON.stringify(report)).not.toMatch(/HOLDER-NAME|TOKEN-NAME|INTENT-NAME|publish-9/);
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

  it.each([["not JSON", "{"], ["half a lease", '{"lease_generation":1}']])("finds a lease that is %s", async (_n, body) => {
    const w = await healthy();
    w.set(SHELL, body);
    w.set(RECONCILE, body);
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
  const explain = async (w: World) => (await w.run("freeze explain")).data;

  it("says wait while the lease is young", async () => {
    const w = await held({ acquired_at: minutesAgo(1) }, { started_at: minutesAgo(1) });
    expect(await explain(w)).toMatchObject({ verdict: "wait" });
  });

  it("asks for the console and names the request to look for", async () => {
    const w = await held();
    const report = await w.run("freeze explain");
    expect(report.exit_code).toBe(1);
    expect(report.data).toMatchObject({
      verdict: "check_console",
      look_for: { type: "promote", from: "dpl_previous", to: "dpl_target", newer_than_ms: 1_700_000_000_000 },
      operation: { proposal_seq: null, decision: null, reused_id: false },
    });
    expect(report.summary.join("\n")).toContain("newer than 2023-11-14T22:13:20.000Z");
    expect(report.data.next).toContain("Matching promote succeeded: emergency-rollback.md.");
    expect(report.unchecked).toContain("what Vercel did");
    expect(report.unchecked).toContain("before any write, run again with --replay and --expect");
  });

  it("gives the rollback rows for a takeover, with the first operation", async () => {
    const w = await held({}, { action: "ROLLBACK", op_id: "rb-op-rb-op-publish-1" });
    const data = await explain(w);
    expect(data).toMatchObject({
      verdict: "check_console", look_for: { type: "rollback" },
      original_operation: { proposal_seq: 1, decision: "COMMIT", decision_seq: 2 },
    });
    expect((data.next as string[]).join(" ")).toContain("Do not run the takeover again.");
  });

  it("warns when the lease's epoch is behind the ledger", async () => {
    const w = await held({}, { expected_epoch: 0 });
    expect(((await explain(w)).next as string[]).join(" ")).toContain("use the manual release, not a takeover");
  });

  it("says committed for a COMMIT made under this lease", async () => {
    const w = await held({}, { op_id: "publish-1" });
    expect(await explain(w)).toMatchObject({
      verdict: "committed", operation: { proposal_seq: 1, decision: "COMMIT", decision_seq: 2, reused_id: false },
    });
  });

  it("does not count a COMMIT older than the intent", async () => {
    const w = await held({}, { op_id: "publish-1", started_at: minutesAgo(-1) });
    const report = await w.run("freeze explain");
    expect(report.data).toMatchObject({ verdict: "check_console", operation: { reused_id: true } });
    expect(report.summary.join("\n")).toContain("would still count it");
  });

  it("does not call a rollback committed", async () => {
    const w = await held({}, { op_id: "publish-1", action: "ROLLBACK" });
    expect(await explain(w)).toMatchObject({ verdict: "check_console" });
  });

  it("counts a decision object that has no entry yet", async () => {
    const w = await held({}, { op_id: "publish-2" });
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    expect(await explain(w)).toMatchObject({ verdict: "committed", operation: { decision_seq: null } });
  });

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
    expect(unknownCodes(report)).toContain("lease_changed");
  });

  it("gives the lock facts and no verdict when the witness cannot be read", async () => {
    const w = await held();
    w.outage(true);
    const report = await w.run("freeze explain");
    expect(report.data).toMatchObject({ verdict: null, shell_lease: { state: "held" } });
    expect(report.exit_code).toBe(1);
    w.fake.r2.delete(SHELL);
    const free = await w.run("freeze explain");
    expect(free).toMatchObject({ exit_code: 2, data: { verdict: null } });
  });
});
