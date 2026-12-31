import { describe, expect, it } from "vitest";
import { entryKey } from "../../src/ledger/protocol.js";
import { decisionKey, sha256Hex, type ConditionalObjectStore, type WitnessStore } from "../../src/ledger/wal.js";
import { codes, healthy, minutesAgo, pointer, type World } from "./helpers.js";

/** An entry that reached Log A while the witness was down. */
async function unwitnessed(w: World) {
  w.outage(true);
  const result = await w.ledger.recordRestriction({
    epoch: 1, op_id: "withdraw-2", op_type: "WITHDRAW_EDITION", payload: { edition_id: "edition-1" },
  });
  expect(result.witnessed).toBe(false);
  w.outage(false);
}

describe("work left half done", () => {
  it("reports an entry that is not witnessed", async () => {
    const w = await healthy();
    await unwitnessed(w);
    const head = await w.run("ledger head");
    expect(head).toMatchObject({ exit_code: 1, data: { agreement: "log_ahead", behind: 1 } });
    const pending = await w.run("ledger pending");
    expect(codes(pending)).toEqual(["unwitnessed"]);
    expect(pending.data.unwitnessed).toMatchObject({ total: 1, rows: [{ seq: 4, op_type: "WITHDRAW_EDITION" }] });
    const freeze = await w.run("freeze explain");
    expect(freeze).toMatchObject({ exit_code: 1, data: { verdict: "no_lease", waiting: { unwitnessed: 1 } } });
    // reconstruct() accepts this, so it is not damage.
    expect((await w.run("ledger verify", { replay: true })).data.replay).toMatchObject({ witnessed_seq: 3, log_seq: 4 });
  });

  it("does not report a write that finishes during the run", async () => {
    const w = await healthy();
    const stores = w.open();
    const history = await stores.witnessB.getHistory();
    let reads = 0;
    const witnessB: WitnessStore = {
      getHead: () => stores.witnessB.getHead(),
      commitHead: (head) => stores.witnessB.commitHead(head),
      getHistory: async () => (reads++ ? history : history.slice(0, -1)),
    };
    for (const command of ["ledger head", "ledger verify"] as const) {
      reads = 0;
      expect(await w.run(command, {}, { witnessB }), command).toMatchObject({ status: "ok" });
    }
  });

  it("reports a decision object with no sequenced entry", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "ABORT", ref_seq: 4 });
    const pending = await w.run("ledger pending");
    expect(codes(pending)).toEqual(["orphaned_decision"]);
    expect(pending.data.orphaned_decisions).toMatchObject({ total: 1, rows: [{ decision: "ABORT", ref_seq: 4 }] });
    const open = await w.run("ledger proposals");
    expect(open.data.open_proposals).toMatchObject({
      total: 1, rows: [{ seq: 4, op_type: "EDITION_POINTER_SET", witnessed: true, decision_object: "ABORT" }],
    });
    expect((await w.run("freeze explain")).data.verdict).toBe("no_lease");
  });

  it("does not call an open proposal a finding", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    const report = await w.run("ledger proposals");
    expect(report).toMatchObject({
      status: "ok", data: { open_proposals: { total: 1, rows: [{ seq: 4, decision_object: null }] } },
    });
  });

  it("reads the log again before calling a decision orphaned", async () => {
    const w = await healthy();
    const { logA } = w.open();
    let listings = 0;
    // The first listing was taken just before the COMMIT entry at seq 2... and 3 landed.
    const late: ConditionalObjectStore = {
      get: (key) => logA.get(key),
      list: async (prefix) => {
        const keys = await logA.list(prefix);
        return prefix === "log/seq-" && !listings++ ? keys.filter((key) => key === entryKey(1)) : keys;
      },
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run("ledger pending", {}, { logA: late });
    expect(codes(report)).not.toContain("orphaned_decision");
  });

  it("calls an orphan past the end of the log a loss", async () => {
    const w = await healthy();
    w.set(decisionKey("publish-8"),
      `{"decided_at":"${minutesAgo(1)}","decision":"COMMIT","op_id":"publish-8","ref_seq":40}`);
    const report = await w.run("freeze explain");
    expect(codes(report)).toContain("decision_beyond_log");
    expect(report.data.verdict).toBe("ledger_fail_closed");
  });

  it("counts the markers the ledger writes", async () => {
    const w = await healthy();
    w.set("pending/publish-1.json", "pending");
    w.set("pending/publish-7.json", "pending");
    const report = await w.run("ledger pending");
    expect(report).toMatchObject({ status: "ok", data: { markers: { total: 2, with_sequenced_decision: 1 } } });
  });
});

describe("ledger checkpoint", () => {
  const bundle = (seq: number, hash: string) => `checkpoints/${String(seq).padStart(16, "0")}-${hash}.json`;
  const bundleKeys = (w: World) => [...w.fake.r2.keys()].filter((key) => key.startsWith("checkpoints/"));

  async function checkpointed() {
    const w = await healthy();
    await w.ledger.writeBaselineCheckpoint(1, "baseline-1");
    await w.ledger.recordRestriction({
      epoch: 1, op_id: "withdraw-3", op_type: "WITHDRAW_COPY", payload: { copy_id: "copy-3" },
    });
    return w;
  }

  it("says when there is none", async () => {
    const w = await healthy();
    const report = await w.run("ledger checkpoint");
    expect(report).toMatchObject({
      status: "ok", data: { latest_baseline: null, baselines: { committed: 0, open: 0 }, bundles: { total: 0 } },
    });
  });

  it("gives the latest baseline and its bundle", async () => {
    const w = await checkpointed();
    const report = await w.run("ledger checkpoint");
    expect(report).toMatchObject({
      status: "ok",
      data: {
        latest_baseline: { proposal_seq: 4, commit_seq: 5, entries_since: 1 },
        baselines: { committed: 1, open: 0 }, bundles: { total: 1, latest_seq: 5 },
      },
    });
  });

  it("finds a bundle that does not fit the log", async () => {
    for (const [seq, code] of [[99, "checkpoint_bundle_beyond_log"], [3, "checkpoint_bundle_mismatch"]] as const) {
      const w = await checkpointed();
      w.set(bundle(seq, sha256Hex("elsewhere")), "{}");
      const report = await w.run("ledger checkpoint");
      expect(report.exit_code).toBe(1);
      expect(report.findings.rows).toContainEqual({ code, seq });
    }
    const w = await checkpointed();
    const [key] = bundleKeys(w);
    w.set(bundle(5, sha256Hex("another entry")), w.fake.r2.get(key!)!.body);
    w.fake.r2.delete(key!);
    expect(codes(await w.run("ledger checkpoint"))).toContain("checkpoint_bundle_mismatch");
  });

  it("finds an object that is not a bundle", async () => {
    const w = await checkpointed();
    w.set("checkpoints/latest.json", "{}");
    expect(codes(await w.run("ledger checkpoint"))).toContain("checkpoint_bundle_invalid");
  });
});
