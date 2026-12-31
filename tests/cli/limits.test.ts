/** The read budget, changes seen during a run, and what a partial or unverified read may claim. */
import { describe, expect, it } from "vitest";
import { LIMITS, run, type Limits, type Report } from "../../src/cli/index.js";
import { entryKey } from "../../src/ledger/protocol.js";
import { StorageUnavailableError, type ConditionalObjectStore, type WitnessStore } from "../../src/ledger/wal.js";
import { runtime } from "../storage/fakes.js";
import {
  codes, healthy, lease, pointer, SHELL, unknownCodes, workflow, world, type World,
} from "./helpers.js";

const COMMANDS = [
  "ledger head", "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint", "lease show",
  "freeze explain",
];

/** Runs a command against the fake stores, counting requests and how many were in flight at once. */
async function measured(w: World, line: string, limits?: Partial<Limits>, now = runtime.now) {
  let requests = 0;
  let active = 0;
  let most = 0;
  const report = await run(line.split(" "), workflow(w), {
    ...runtime,
    now,
    fetch: async (request) => {
      requests++;
      most = Math.max(most, ++active);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await w.fake.fetch(request);
      } finally {
        active--;
      }
    },
  }, limits && { ...LIMITS, ...limits });
  return { report, requests, most };
}

/** Claims that need the whole ledger. A run that stopped early must make none of them. */
function claimsNothing(report: Report, label: string) {
  expect(report.status, label).not.toBe("ok");
  expect(["check_console", "no_lease", "wait"], label).not.toContain(report.data.verdict);
}

describe("the read budget", () => {
  it.each(COMMANDS)("is never ok when %s runs out of requests", async (command) => {
    const w = await healthy();
    const full = await measured(w, command);
    expect(full.report.status).toBe("ok");
    for (let limit = 0; limit < full.requests; limit++) {
      const { report, requests } = await measured(w, command, { requests: limit });
      expect(requests, `${command} at ${limit}`).toBeLessThanOrEqual(limit);
      expect(unknownCodes(report), `${command} at ${limit}`).toContain("read_budget_requests");
      claimsNothing(report, `${command} at ${limit}`);
    }
  });

  it("keeps what was already found", async () => {
    const w = await healthy();
    w.fake.r2.delete(entryKey(3));
    const full = await measured(w, "ledger verify");
    const { report } = await measured(w, "ledger verify", { requests: full.requests - 1 });
    expect(codes(report)).toContain("log_truncated");
    expect(unknownCodes(report)).toContain("read_budget_requests");
    expect(report.exit_code).toBe(1);
  });

  it("stops at its page limit", async () => {
    const w = await healthy();
    const { report } = await measured(w, "ledger verify", { pages: 1 });
    expect(unknownCodes(report)).toContain("read_budget_pages");
    claimsNothing(report, "pages");
  });

  it("stops at its byte limit", async () => {
    const w = await healthy();
    const { report } = await measured(w, "ledger verify", { bytes: 300 });
    expect(unknownCodes(report)).toContain("read_budget_bytes");
    claimsNothing(report, "bytes");
  });

  it("stops at its time limit", async () => {
    const w = await healthy();
    let time = runtime.now().getTime();
    const { report } = await measured(w, "ledger verify", { milliseconds: 2_500 }, () => new Date(time += 1_000));
    expect(unknownCodes(report)).toContain("read_budget_time");
    claimsNothing(report, "time");
  });

  it("counts every attempt at a read that keeps failing", async () => {
    const w = await healthy();
    let attempts = 0;
    const report = await run(["lease", "show"], workflow(w), {
      ...runtime, fetch: async () => (attempts++, new Response("busy", { status: 503 })),
    }, { ...LIMITS, requests: 4 });
    expect(attempts).toBe(4);
    expect(unknownCodes(report)).toEqual(expect.arrayContaining(["storage_unavailable", "read_budget_requests"]));
  });

  it("covers a large ledger with the published limits", async () => {
    const w = world();
    w.fake.pageSize = 1000;
    for (let i = 1; i <= 300; i++) {
      await w.ledger.recordRestriction({
        epoch: 1, op_id: `withdraw-${i}`, op_type: "WITHDRAW_COPY", payload: { copy_id: `copy-${i}` },
      });
    }
    w.set(SHELL, lease());
    const { report, requests, most } = await measured(w, "freeze explain");
    expect(report.unknowns.rows).toEqual([]);
    expect(report.data.verdict).toBe("check_console");
    expect(requests).toBeLessThan(LIMITS.requests / 100);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(LIMITS.concurrent);
    const narrow = await measured(w, "ledger verify", { concurrent: 2 });
    expect(narrow.most).toBe(2);
    expect(narrow.report.status).toBe("ok");
  });
});

/** A witness that shows one record more or less each time it is read. */
function flickering(w: World, shortest = 1): WitnessStore {
  const { witnessB } = w.open();
  let reads = 0;
  return {
    getHead: () => witnessB.getHead(),
    commitHead: (head) => witnessB.commitHead(head),
    getHistory: async () => (await witnessB.getHistory()).slice(0, shortest + (reads++ % 2)),
  };
}

describe("records that keep changing during a run", () => {
  it.each(["ledger head", "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint"] as const)(
    "make %s unknown after a second try", async (command) => {
      const w = await healthy();
      const report = await w.run(command, {}, { witnessB: flickering(w) });
      expect(unknownCodes(report)).toContain("changed_during_check");
      expect(report.status).not.toBe("ok");
    });

  it("give freeze explain no all-clear", async () => {
    const w = await healthy();
    w.set(SHELL, lease());
    const report = await w.run("freeze explain", {}, { witnessB: flickering(w) });
    expect(report.data.verdict).toBe("unclear");
    expect(report.data.next).toBeUndefined();
  });
});

describe("a second look that fails", () => {
  /** The witness grows during the first pass, and the log cannot be listed for the second. */
  function failingSecond(w: World, listingsInFirstPass = 1, shortest = 1) {
    const { logA } = w.open();
    let listings = 0;
    const store: ConditionalObjectStore = {
      get: (key) => logA.get(key),
      list: async (prefix) => {
        if (prefix === "log/seq-" && ++listings > listingsInFirstPass) throw new StorageUnavailableError("S3 unavailable");
        return logA.list(prefix);
      },
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    return { logA: store, witnessB: flickering(w, shortest) };
  }

  it.each(["ledger verify", "ledger pending", "freeze explain"] as const)(
    "does not take back what %s had found", async (command) => {
      const w = await healthy();
      w.set(w.read(entryKey(1)).payload_blob_key, "{}");
      const report = await w.run(command, {}, failingSecond(w));
      expect(codes(report)).toContain("payload_corrupt");
      expect(unknownCodes(report)).toEqual(expect.arrayContaining(["storage_unavailable", "changed_during_check"]));
      expect(report.exit_code).toBe(1);
    });

  it("still blocks on a COMMIT the first look saw", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    // An orphaned decision makes the first pass list the log twice.
    const report = await w.run("freeze explain", {}, failingSecond(w, 2, 3));
    expect(report.data.verdict).toBe("unclear");
    expect(report.summary.join("\n")).toMatch(/Do not roll back or release/);
  });

  it("shows no list of the first look as complete when the second could not read everything", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    const { logA } = w.open();
    let sealed = false;
    const store: ConditionalObjectStore = {
      get: async (key) => {
        if (sealed && key === entryKey(2)) throw new StorageUnavailableError("S3 unavailable");
        return logA.get(key);
      },
      list: (prefix) => logA.list(prefix),
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    // A COMMIT is sealed while the first look waits for the witness to catch up.
    const sleep = async () => {
      if (sealed) return;
      await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
      sealed = true;
    };
    const report = await w.run("ledger pending", {}, { logA: store, witnessB: flickering(w, 3), sleep });
    expect(unknownCodes(report)).toEqual(expect.arrayContaining(["storage_unavailable", "changed_during_check"]));
    expect(report.data.orphaned_decisions).toBeNull();
    expect(report.data.unwitnessed).toBeNull();
    expect(report.summary.join("\n")).not.toContain("orphaned decisions: 0");
  });

  it("does not turn a failed witness read into a pass", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "ABORT", ref_seq: 4 });
    const { witnessB } = w.open();
    let reads = 0;
    const failsOnce: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => {
        if (!reads++) throw new StorageUnavailableError("Witness B unreachable");
        return witnessB.getHistory();
      },
    };
    // The decision's entry lands while the first look waits, so the second look is clean.
    let landed = false;
    const sleep = async () => {
      if (landed) return;
      landed = true;
      await w.ledger.abortGrant({ epoch: 1, op_id: "publish-2", ref_seq: 4 });
    };
    const report = await w.run("ledger verify", {}, { witnessB: failsOnce, sleep });
    expect(codes(report)).toEqual([]);
    expect(unknownCodes(report)).toContain("storage_unavailable");
    expect(report.status).toBe("unknown");
  });

  it("warns of an unwitnessed COMMIT when the witness cannot be read a second time", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    const { witnessB } = w.open();
    const before = await witnessB.getHistory();
    await w.ledger.commitGrant({ epoch: 1, op_id: "publish-2", ref_seq: 4 });
    let reads = 0;
    const behindThenGone: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => {
        if (reads++) throw new StorageUnavailableError("Witness B unreachable");
        return before;
      },
    };
    const report = await w.run("freeze explain", {}, { witnessB: behindThenGone });
    expect(report.data.verdict).toBeNull();
    const said = report.summary.join("\n");
    expect(said).toContain("A COMMIT may be waiting");
    expect(said).toContain("no verdict: not everything could be read. Do not roll back or release on this result.");
  });

  it("is said when freeze explain cannot walk at all", async () => {
    const w = await healthy();
    const { logA } = w.open();
    const unlisted: ConditionalObjectStore = {
      get: (key) => logA.get(key),
      list: async () => {
        throw new StorageUnavailableError("S3 unavailable");
      },
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run("freeze explain", {}, { logA: unlisted });
    expect(report.data.verdict).toBeNull();
    expect(report.unchecked).toContain("the ledger: the walk stopped early");
  });
});

describe("what is valid", () => {
  it("is an open proposal and an ABORT that names only an intent", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.abortGrant({ epoch: 1, op_id: "publish-3", ref_intent_id: "intent-3" });
    expect(await w.run("ledger verify")).toMatchObject({ status: "ok" });
    expect(await w.run("ledger verify", { replay: true })).toMatchObject({ status: "ok" });
    expect(await w.run("ledger pending")).toMatchObject({ status: "ok" });
    const open = await w.run("ledger proposals");
    expect(open).toMatchObject({ status: "ok", data: { open_proposals: { total: 1 } } });
  });
});

describe("what was not verified", () => {
  it("is never the saved head record", async () => {
    const w = await healthy();
    const { logA } = w.open();
    const unreadable: ConditionalObjectStore = {
      get: async (key) => {
        if (key === entryKey(3)) throw new StorageUnavailableError("S3 unavailable");
        return logA.get(key);
      },
      list: (prefix) => logA.list(prefix),
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    expect((await w.run("ledger head", {}, { logA: unreadable })).data.record).toBeNull();
    w.rewrite(3, { ts: "2025-12-31T00:00:00.000Z" });
    const changed = await w.run("ledger head");
    expect(codes(changed)).toContain("witness_mismatch");
    expect(changed.data.record).toBeNull();
  });

  it("is never a bundle that was not compared", async () => {
    const w = await healthy();
    w.set(`checkpoints/${String(2).padStart(16, "0")}-${"0".repeat(64)}.json`, "{}");
    expect((await w.run("ledger checkpoint")).data.bundles).toMatchObject({ total: 1, inconsistent: 1 });
    const { logA } = w.open();
    const unreadable: ConditionalObjectStore = {
      get: async (key) => {
        if (key === entryKey(2)) throw new StorageUnavailableError("S3 unavailable");
        return logA.get(key);
      },
      list: (prefix) => logA.list(prefix),
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run("ledger checkpoint", {}, { logA: unreadable });
    expect(report.data.bundles).toMatchObject({ total: 1, inconsistent: null });
  });

  it("is said on a pass that did not replay", async () => {
    const w = await healthy();
    for (const command of ["ledger verify", "freeze explain"] as const) {
      expect((await w.run(command)).summary.join("\n")).toContain("a pass does not show the runtime can rebuild");
      expect((await w.run(command, { replay: true })).summary.join("\n")).not.toContain("a pass does not show");
    }
  });

  it("includes what a checkpoint covers and what its bundle holds", async () => {
    const w = await healthy();
    await w.ledger.writeBaselineCheckpoint(1, "baseline-1");
    const report = await w.run("ledger checkpoint");
    expect(report.status).toBe("ok");
    expect(report.unchecked).toContain("what each baseline covers, and what the cache bundles contain");
    expect(report.data.latest_baseline).not.toHaveProperty("checkpoint_seq");
  });
});
