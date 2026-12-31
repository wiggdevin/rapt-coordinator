/** One bad object, a write in progress, or a check that cannot be made. */
import { describe, expect, it } from "vitest";
import { inspect, run, type Env } from "../../src/cli/index.js";
import { MAX_FAILED_READS } from "../../src/cli/reads.js";
import {
  PublicationRejectedError, SerializedShellCoordinator, SettlementFreezeError,
  type PrimaryPublicationAdapter, type VercelApiClient, type VercelProjectSettlementInfo,
} from "../../src/coordinator/vercel.js";
import { createStoresFromEnv } from "../../src/config/index.js";
import { entryKey } from "../../src/ledger/protocol.js";
import {
  decisionKey, InMemoryObjectStore, InMemoryWitnessStore, sha256Hex, StorageUnavailableError, TwoPhaseLedger,
  type ConditionalObjectStore, type WitnessStore,
} from "../../src/ledger/wal.js";
import { runtime } from "../storage/fakes.js";
import {
  codes, healthy, lease, localServer, minutesAgo, NOW, pointer, RECONCILE, SHELL, unknownCodes, world, type World,
} from "./helpers.js";

/** Log A with one method call replaced or preceded by a hook. */
function hooked(w: World, hooks: { get?: (key: string) => Promise<void> | void }) {
  const { logA } = w.open();
  const store: ConditionalObjectStore = {
    get: async (key) => (await hooks.get?.(key), logA.get(key)),
    list: (prefix) => logA.list(prefix),
    putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
    putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
    deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
  };
  return store;
}

const unavailable = (...keys: string[]) => (key: string) => {
  if (keys.includes(key)) throw new StorageUnavailableError("S3 unavailable");
};

/** The real S3 stores, with chosen objects answering something else. */
function answering(w: World, answer: (witness: boolean, key: string) => Response | undefined) {
  return createStoresFromEnv(w.env, {
    ...runtime,
    fetch: async (request) => {
      const url = new URL(request.url);
      const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));
      return answer(url.hostname === "witness.invalid", key) ?? w.fake.fetch(request);
    },
  });
}

const binary = () => new Response(new Uint8Array([0xff, 0xfe, 0x00]));

describe("an object that cannot be read", () => {
  it("does not hide a truncation", async () => {
    const w = await healthy();
    w.fake.r2.delete(entryKey(3));
    const logA = hooked(w, { get: unavailable(entryKey(1)) });
    const verify = await w.run("ledger verify", {}, { logA });
    expect(codes(verify)).toContain("log_truncated");
    expect(verify.unknowns.rows).toContainEqual({ code: "storage_unavailable", seq: 1 });
    expect(verify.exit_code).toBe(1);
    expect((await w.run("freeze explain", {}, { logA })).data.verdict).toBe("ledger_fail_closed");
    const head = await w.run("ledger head", {}, { logA: hooked(w, { get: unavailable(entryKey(2)) }) });
    expect(codes(head)).toContain("log_truncated");
  });

  it("does not make a decision look orphaned or a proposal open", async () => {
    const w = await healthy();
    const logA = hooked(w, { get: unavailable(entryKey(2)) });
    const pending = await w.run("ledger pending", {}, { logA });
    expect(pending).toMatchObject({ status: "unknown", data: { orphaned_decisions: null, unwitnessed: null } });
    expect(codes(pending)).toEqual([]);
    expect((await w.run("ledger proposals", {}, { logA })).data.open_proposals).toBeNull();
    const checkpoint = await w.run("ledger checkpoint", {}, { logA });
    expect(checkpoint.data).toMatchObject({ latest_baseline: null, baselines: null });
    expect(checkpoint.summary.join("\n")).toContain("latest baseline: not checked");
  });

  it("stops trying after many failures", async () => {
    const w = world();
    for (let i = 1; i <= 40; i++) {
      await w.ledger.recordRestriction({
        epoch: 1, op_id: `withdraw-${i}`, op_type: "WITHDRAW_COPY", payload: { copy_id: `copy-${i}` },
      });
    }
    let tries = 0;
    const logA = hooked(w, {
      get: (key) => {
        if (!key.startsWith("log/")) return;
        tries++;
        throw new StorageUnavailableError("S3 unavailable");
      },
    });
    const report = await w.run("ledger verify", {}, { logA });
    expect(report.exit_code).toBe(2);
    expect(unknownCodes(report)).toContain("reads_abandoned");
    expect(tries).toBeLessThan(MAX_FAILED_READS + 16);
  });

  it("is a finding when its bytes are not text", async () => {
    const w = await healthy();
    w.fake.r2.delete(entryKey(3));
    const entry = answering(w, (witness, key) => (!witness && key === entryKey(2) ? binary() : undefined));
    for (const command of ["ledger head", "ledger verify", "freeze explain"] as const) {
      const report = await w.run(command, {}, entry);
      expect(codes(report), command).toContain("log_truncated");
    }
    expect((await w.run("ledger verify", {}, entry)).findings.rows).toContainEqual({ code: "log_invalid_entry", seq: 2 });
  });

  it.each([
    ["a payload", (w: World) => w.read(entryKey(1)).payload_blob_key as string, "payload_corrupt"],
    ["a decision", () => decisionKey("publish-1"), "decision_invalid"],
    ["the shell lease", () => SHELL, "shell_lease_malformed"],
    ["the reconcile lock", () => RECONCILE, "reconcile_lock_malformed"],
  ])("is a finding for %s that is not text", async (_name, object, code) => {
    const w = await healthy();
    w.set(SHELL, lease());
    w.set(RECONCILE, "{}");
    const target = object(w);
    const stores = answering(w, (witness, key) => (!witness && key === target ? binary() : undefined));
    const report = await w.run("freeze explain", {}, stores);
    expect(codes(report)).toContain(code);
    expect(report.exit_code).toBe(1);
  });

  it("is a finding for a witness record that is not text", async () => {
    const w = await healthy();
    const stores = answering(w, (witness, key) => (witness && key === w.witnessKey(2) ? binary() : undefined));
    const report = await w.run("ledger verify", {}, stores);
    expect(codes(report)).toContain("witness_invalid_record");
  });

  it("is unknown when too large, and the rest is still checked", async () => {
    const w = await healthy();
    w.fake.r2.delete(entryKey(3));
    const stores = answering(w, (witness, key) => !witness && key === entryKey(1)
      ? new Response("x", { headers: { "content-length": String(64 * 1024 * 1024) } }) : undefined);
    const report = await w.run("ledger verify", {}, stores);
    expect(report.unknowns.rows).toContainEqual({ code: "storage_object_too_large", seq: 1 });
    expect(codes(report)).toContain("log_truncated");
  });
});

describe("a range", () => {
  it.each([[2, [2]], [1, [1]]])("says so when entry %i is gone", async (seq, expected) => {
    const w = await healthy();
    w.fake.r2.delete(entryKey(seq));
    const report = await w.run("ledger verify", { from: 3 });
    expect(report.findings.rows.filter((row) => row.code === "log_gap").map((row) => row.seq)).toEqual(expected);
    expect(report.exit_code).toBe(1);
  });

  it("past the end is only unknown", async () => {
    const w = await healthy();
    const report = await w.run("ledger verify", { from: 100 });
    expect(report).toMatchObject({ status: "unknown", findings: { total: 0 } });
    expect(unknownCodes(report)).toEqual(["empty_range"]);
  });
});

describe("a write in progress", () => {
  it("is not flagged when the witness lands during the wait", async () => {
    const w = await healthy();
    const { witnessB } = w.open();
    const history = await witnessB.getHistory();
    let landed = false;
    const slow: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => (landed ? history : history.slice(0, -1)),
    };
    const sleep = async () => {
      landed = true;
    };
    for (const command of ["ledger head", "ledger verify", "freeze explain"] as const) {
      landed = false;
      expect(await w.run(command, {}, { witnessB: slow, sleep }), command).toMatchObject({ status: "ok" });
    }
  });

  it("is not flagged when the first entry's witness lands during the wait", async () => {
    const w = world();
    await w.ledger.proposeGrant(pointer(1));
    const { witnessB } = w.open();
    let landed = false;
    const first: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => (landed ? witnessB.getHistory() : []),
    };
    const report = await w.run("freeze explain", {}, { witnessB: first, sleep: async () => void (landed = true) });
    expect(report).toMatchObject({ status: "ok", data: { verdict: "no_lease" } });
  });

  it("is not flagged when the entry for a decision lands during the wait", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "ABORT", ref_seq: 4 });
    let landed = false;
    const sleep = async () => {
      if (!landed) await w.ledger.reconcilePendingDecisions(1);
      landed = true;
    };
    const report = await w.run("ledger pending", {}, { sleep });
    expect(codes(report)).not.toContain("orphaned_decision");
  });

  it("is called that when it is still there", async () => {
    const w = await healthy();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "ABORT", ref_intent_id: "intent-2" });
    const report = await w.run("ledger pending");
    expect(report.summary.join("\n")).toContain("A write still in progress can look like this.");
  });

  it("does not turn a baseline written during the walk into a lost one", async () => {
    const w = await healthy();
    let writing: Promise<unknown> | undefined;
    // The first entry read comes after the log has been listed.
    const logA = hooked(w, {
      get: async (key) => {
        if (key.startsWith("log/")) await (writing ??= w.ledger.writeBaselineCheckpoint(1, "baseline-late"));
      },
    });
    const report = await w.run("ledger checkpoint", {}, { logA });
    expect(writing).toBeDefined();
    // Nothing is called lost. The bundle that appeared meanwhile is a change, so it is no pass either.
    expect(report).toMatchObject({ status: "unknown", findings: { total: 0 }, data: { bundles: { total: 0 } } });
    expect(unknownCodes(report)).toEqual(["changed_during_check"]);
  });
});

describe("a witness that fails part way", () => {
  /** Holds back the last two records, then fails when asked again. */
  async function failing(w: World) {
    const { witnessB } = w.open();
    const history = await witnessB.getHistory();
    let reads = 0;
    const store: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => {
        if (reads++) throw new StorageUnavailableError("S3 unavailable");
        return history.slice(0, -2);
      },
    };
    return { reset: () => ((reads = 0), store) };
  }

  it("never says an unread entry is witnessed", async () => {
    const w = await healthy();
    await w.ledger.writeBaselineCheckpoint(1, "baseline-1");
    await w.ledger.proposeGrant(pointer(2));
    const witness = await failing(w);
    const proposals = await w.run("ledger proposals", {}, { witnessB: witness.reset() });
    expect(proposals.data.open_proposals).toMatchObject({ rows: [{ seq: 6, witnessed: null }] });
    expect(proposals.unchecked).toContain("entries against the witness");
    const pending = await w.run("ledger pending", {}, { witnessB: witness.reset() });
    expect(pending.data.unwitnessed).toBeNull();
    expect(pending.summary.join("\n")).toContain("entries not witnessed: not checked");
    const checkpoint = await w.run("ledger checkpoint", {}, { witnessB: witness.reset() });
    expect(checkpoint.data.latest_baseline).toBeNull();
    for (const report of [proposals, pending, checkpoint]) expect(report.exit_code).toBe(2);
  });

  it("says not checked when the witness cannot be read at all", async () => {
    const w = await healthy();
    w.outage(true);
    expect((await w.run("ledger pending")).data.unwitnessed).toBeNull();
    expect((await w.run("ledger checkpoint")).data.baselines).toBeNull();
  });
});

describe("freeze explain keeps the lock facts", () => {
  const held = async () => {
    const w = await healthy();
    w.set(SHELL, lease());
    return w;
  };

  it("when the --expect read fails", async () => {
    const w = await held();
    const expect_ = { seq: 1, hash: w.read(entryKey(1)).entry_hash as string };
    let reads = 0;
    const logA = hooked(w, {
      get: (key) => {
        if (key === entryKey(1) && reads++) throw new StorageUnavailableError("S3 unavailable");
      },
    });
    const report = await w.run("freeze explain", { expect: expect_ }, { logA });
    expect(report).toMatchObject({ exit_code: 1, data: { verdict: "check_failed", shell_lease: { state: "held" } } });
    expect(unknownCodes(report)).toContain("expect_unchecked");
  });

  it.each([["first", 0], ["second", 1]])("when the %s lease read fails", async (_name, failed) => {
    const w = await held();
    let reads = 0;
    const logA = hooked(w, {
      get: (key) => {
        if (key === SHELL && reads++ === failed) throw new StorageUnavailableError("S3 unavailable");
      },
    });
    const report = await w.run("freeze explain", {}, { logA });
    expect(report).toMatchObject({ exit_code: 1, data: { verdict: "check_failed", shell_lease: { state: "held" } } });
    w.fake.r2.delete(entryKey(3));
    reads = 0;
    const damaged = await w.run("freeze explain", {}, { logA });
    expect(damaged.data.verdict).toBe("ledger_fail_closed");
  });

  it("when the operation ID cannot be part of a key", async () => {
    const w = await healthy();
    w.set(SHELL, lease({}, { op_id: "publish\\9" }));
    const report = await w.run("freeze explain");
    expect(report).toMatchObject({ exit_code: 1, data: { verdict: "check_failed", shell_lease: { state: "held" } } });
  });

  it("and says what to do before a write", async () => {
    const w = await held();
    expect((await w.run("freeze explain")).summary).toContain("Before any write, run again with --replay and --expect.");
    const record = String((await w.run("ledger head")).data.record).split(":");
    const full = await w.run("freeze explain", { replay: true, expect: { seq: Number(record[0]), hash: record[1]! } });
    expect(full.summary.join("\n")).not.toContain("Before any write");
  });
});

/** Promotes at once; its rollback never finishes. */
class StuckRollback implements VercelApiClient {
  info: VercelProjectSettlementInfo = { productionDeploymentId: "dpl_old", lastAliasRequest: null };
  private requests = 0;

  private request(type: "promote" | "rollback", to: string, jobStatus: "succeeded" | "failed") {
    this.info = {
      productionDeploymentId: jobStatus === "succeeded" ? to : this.info.productionDeploymentId,
      lastAliasRequest: {
        type, fromDeploymentId: this.info.productionDeploymentId, toDeploymentId: to, jobStatus,
        requestedAt: NOW.getTime() + ++this.requests,
      },
    };
  }

  async promote(_project: string, deployment: string) {
    this.request("promote", deployment, "succeeded");
    return { status: 201 };
  }

  async rollback(_project: string, deployment: string) {
    this.request("rollback", deployment, "failed");
    return { status: 201 };
  }

  async getSettlementInfo() {
    return this.info;
  }
}

describe("a publication that rolled itself back", () => {
  it.each([["before PROPOSE", 2], ["after PROPOSE", 3]])("is explained, %s", async (_name, refusal) => {
    const w = await healthy();
    const { logA } = w.open();
    let checks = 0;
    const primary: PrimaryPublicationAdapter = {
      validatePreconditions: async () => (++checks === refusal ? { ok: false, reason: "withdrawn" } : { ok: true }),
      activatePointerAndConsumeApproval: async () => {},
      isPointerActivatedAndApprovalConsumed: async () => true,
      revertEditionPointersBeforeShellRollback: async () => {},
    };
    const coordinator = new SerializedShellCoordinator("project", new StuckRollback(), logA, w.writer(), runtime.now);
    const publication = coordinator.executeForwardPublication({
      holderId: "holder", tokenId: "token-id", token: "token", opId: "publish-2", intentId: "intent-2",
      minShellVersion: "1.0.0", publicationRev: 2, pollIntervalMs: 0, retryBackoffMs: 0, primary,
      approval: {
        approval_id: "approval-2", edition_id: "edition-2", release_epoch: 1, git_sha: "abc1234",
        deployment_id: "dpl_new", env_config_digest: sha256Hex("env"), bundle_sha256: sha256Hex("bundle-2"),
        release_rev: 1, rights_rev: 1, receipt_id: "receipt-2", proposer_id: "proposer", approver_id: "approver",
        pre_signed_rollback_targets: ["dpl_old"], nonce: "nonce", signature: "signature",
        issued_at: NOW.toISOString(), expires_at: new Date(NOW.getTime() + 3_600_000).toISOString(),
      },
    });
    await expect(publication).rejects.toThrow(SettlementFreezeError);
    await expect(publication).rejects.not.toThrow(PublicationRejectedError);

    const report = await w.run("freeze explain", {}, { now: () => new Date(NOW.getTime() + 600_000) });
    expect(report.data).toMatchObject({
      verdict: "check_console", operation: { decision: "ABORT" },
      look_first: { type: "rollback" },
      look_for: { type: "promote", previous_request_exists: false },
    });
    expect((report.data.next as string[])[0]).toContain("change nothing by hand");
    expect((report.data.next as string[])[2]).toContain("no code can settle the lease now");
    expect((report.data.next as string[]).join(" ")).not.toMatch(/by hand, |manual release\. Do not run a takeover/);
    expect(report.summary.join("\n")).toContain("look first for: a rollback from the target back");
    expect(JSON.stringify(report)).not.toContain("dpl_");
  });

  it("is not assumed from an ABORT older than the intent, which is escalated", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.abortGrant({ epoch: 1, op_id: "publish-2", ref_seq: 4 });
    w.set(SHELL, lease({}, { op_id: "publish-2", started_at: minutesAgo(-1) }));
    const report = await w.run("freeze explain");
    expect(report.data).toMatchObject({ verdict: "unclear" });
    expect(report.data.look_first).toBeUndefined();
    expect(report.data.next).toBeUndefined();
  });
});

describe("a decision's age", () => {
  it("is when it was made, not when its entry was appended, and never sets a COMMIT aside", async () => {
    const w = await healthy();
    await w.ledger.proposeGrant(pointer(2));
    const { logA, witnessB, cipher } = w.open();
    const earlier = new TwoPhaseLedger(logA, witnessB, { cipher, now: () => new Date(minutesAgo(20)) });
    await earlier.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
    await w.ledger.reconcilePendingDecisions(1);
    w.set(SHELL, lease({}, { op_id: "publish-2" }));
    const report = await w.run("freeze explain");
    expect(report.data).toMatchObject({
      verdict: "unclear", operation: { decision: "COMMIT", decision_seq: 5, commit_recorded: true },
    });
    expect(report.summary.join("\n")).toContain("A COMMIT is recorded for this operation. Do not roll back");
  });
});

describe("what a message may carry", () => {
  it("never a number from an operation ID", async () => {
    const w = world();
    const op = "order seq 4155550123";
    await w.ledger.proposeGrant(pointer(1, { op }));
    await w.ledger.commitGrant({ epoch: 1, op_id: op, ref_seq: 1 });
    w.fake.r2.delete(decisionKey(op));
    const report = await w.run("ledger verify", { replay: true });
    expect(report.findings.rows).toContainEqual({ code: "replay_decision_mismatch" });
    expect(JSON.stringify(report)).not.toContain("4155550123");
  });
});

describe("local mode", () => {
  it("reads historical payload keys as the runtime does", async () => {
    const w = await healthy();
    const local = localServer(w);
    const env: Env = {
      ...local.env, RAPT_OPS_LOCAL_WAL_KEY_HEX: sha256Hex("new key"), RAPT_OPS_LOCAL_WAL_KEY_ID: "new",
      RAPT_OPS_LOCAL_WAL_HISTORICAL_KEYS_JSON: JSON.stringify({ default: w.env.WAL_AES_GCM_KEY_HEX }),
    };
    const replay = (change: Env) =>
      run(["ledger", "verify", "--replay"], { ...env, ...change }, { ...runtime, fetch: local.fetch });
    expect(await replay({})).toMatchObject({ status: "ok", environment: "local" });
    expect(unknownCodes(await replay({ RAPT_OPS_LOCAL_WAL_HISTORICAL_KEYS_JSON: "" })))
      .toContain("replay_payload_decryption_failed");
    const bad = await replay({ RAPT_OPS_LOCAL_WAL_HISTORICAL_KEYS_JSON: "[" });
    expect(bad).toMatchObject({ exit_code: 64 });
    expect(bad.summary).toContain("Invalid RAPT_OPS_LOCAL_WAL_HISTORICAL_KEYS_JSON");
  });
});

describe("a refused write", () => {
  it("fails a run that found nothing else", async () => {
    const stores = { logA: new InMemoryObjectStore(), witnessB: new InMemoryWitnessStore(), refused: () => 1 };
    const report = await inspect("lease show", stores);
    expect(report.unknowns.rows.map((row) => row.code)).toEqual(["no_ledger", "write_refused"]);
    expect(report.summary).toContain("UNKNOWN write_refused");
  });
});

describe("lost or unread entries", () => {
  const baselined = async () => {
    const w = await healthy();
    await w.ledger.writeBaselineCheckpoint(1, "baseline-1");
    return w;
  };

  it("do not turn a bundle into a mismatch", async () => {
    const w = await baselined();
    const report = await w.run("ledger checkpoint", {}, { logA: hooked(w, { get: unavailable(entryKey(4)) }) });
    expect(report).toMatchObject({ status: "unknown", findings: { total: 0 } });
  });

  it.each([["the tail", 5], ["the middle", 2]])("leave the lists unchecked, gone from %s", async (_name, seq) => {
    const w = await baselined();
    w.fake.r2.delete(entryKey(seq));
    const pending = await w.run("ledger pending");
    expect(pending).toMatchObject({ exit_code: 1, data: { orphaned_decisions: null, unwitnessed: null } });
    expect(codes(pending)).not.toContain("orphaned_decision");
    expect(pending.unchecked).toContain("orphaned decisions and open proposals, with entries lost or unusable");
    expect((await w.run("ledger proposals")).data.open_proposals).toBeNull();
    expect((await w.run("ledger checkpoint")).data).toMatchObject({ latest_baseline: null, baselines: null });
  });

  it("leave the lease's operation unchecked, with the COMMIT still blocking", async () => {
    const w = await healthy();
    w.set(SHELL, lease({}, { op_id: "publish-1" }));
    const logA = hooked(w, { get: unavailable(entryKey(2)) });
    const report = await w.run("freeze explain", {}, { logA });
    expect(report.data).toMatchObject({
      verdict: "check_failed", ledger_epoch: null, operation: { decision_object: "COMMIT", commit_recorded: true, checked: false },
    });
    expect(report.summary.join("\n")).toContain("Do not roll back or release the lease.");
  });

  it("show nothing about an operation that could not be looked up", async () => {
    const w = await healthy();
    w.set(SHELL, lease());
    const logA = hooked(w, { get: unavailable(entryKey(2)) });
    const report = await w.run("freeze explain", {}, { logA });
    expect(report.data).toMatchObject({ verdict: "check_failed", operation: null, ledger_epoch: null });
  });
});

describe("no verdict", () => {
  const held = async () => {
    const w = await healthy();
    w.set(SHELL, lease());
    return w;
  };

  it("when the reconcile lock was not read", async () => {
    const w = await healthy();
    const report = await w.run("freeze explain", {}, { logA: hooked(w, { get: unavailable(RECONCILE) }) });
    expect(report).toMatchObject({ exit_code: 2, data: { verdict: "check_failed", reconcile_lock: { state: "unread" } } });
  });

  it("when --replay could not run", async () => {
    const w = await held();
    const report = await w.run("freeze explain", { replay: true }, { cipher: undefined });
    expect(report.data).toMatchObject({ verdict: "check_failed", replay: null });
  });

  it("and the write warning stays when --expect was not checked", async () => {
    const w = await held();
    const hash = w.read(entryKey(3)).entry_hash as string;
    let reads = 0;
    // The walk and the replay read the entry first. The third read is --expect's own.
    const logA = hooked(w, {
      get: (key) => {
        if (key === entryKey(3) && ++reads === 3) throw new StorageUnavailableError("S3 unavailable");
      },
    });
    const report = await w.run("freeze explain", { replay: true, expect: { seq: 3, hash } }, { logA });
    expect(report.data.replay).not.toBeNull();
    expect(unknownCodes(report)).toContain("expect_unchecked");
    expect(report.summary).toContain("Before any write, run again with --replay and --expect.");
  });
});

describe("how far behind the witness is", () => {
  it("is null when the second read fails, not zero", async () => {
    const w = await healthy();
    const { witnessB } = w.open();
    const history = await witnessB.getHistory();
    let reads = 0;
    const failing: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => {
        if (reads++) throw new StorageUnavailableError("S3 unavailable");
        return history.slice(0, 1);
      },
    };
    const report = await w.run("ledger head", {}, { witnessB: failing });
    expect(report.data).toMatchObject({ agreement: "unknown", behind: null });
  });

  it("is still looked at when the entry at the witness head cannot be read", async () => {
    const w = await healthy();
    w.outage(true);
    await w.ledger.recordRestriction({
      epoch: 1, op_id: "withdraw-2", op_type: "WITHDRAW_COPY", payload: { copy_id: "copy-2" },
    });
    w.outage(false);
    const report = await w.run("ledger head", {}, { logA: hooked(w, { get: unavailable(entryKey(3)) }) });
    expect(codes(report)).toContain("unwitnessed");
    expect(report.data).toMatchObject({ agreement: "unknown", behind: 1 });
  });

  it("is not guessed by freeze explain", async () => {
    const w = await healthy();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "ABORT", ref_intent_id: "intent-2" });
    const { witnessB } = w.open();
    const history = await witnessB.getHistory();
    let reads = 0;
    const failing: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => {
        if (reads++) throw new StorageUnavailableError("S3 unavailable");
        return history.slice(0, -1);
      },
    };
    const report = await w.run("freeze explain", {}, { witnessB: failing });
    expect(report.data.waiting).toEqual({ orphaned_decisions: 1, unwitnessed: null, commits: null });
  });
});

describe("a command that stops early", () => {
  it("says what comes after was not checked", async () => {
    const w = await healthy();
    w.fake.r2.delete(entryKey(3));
    const { logA } = w.open();
    const broken: ConditionalObjectStore = {
      get: (key) => logA.get(key),
      list: async (prefix) => {
        if (prefix === "decisions/") throw new StorageUnavailableError("S3 unavailable");
        return logA.list(prefix);
      },
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run("ledger verify", {}, { logA: broken });
    expect(report.exit_code).toBe(2);
    expect(report.unchecked).toContain("the command stopped early: what comes after the failure was not checked");
  });
});

describe("a write that lands during --replay", () => {
  it("does not turn a healthy ledger into a finding", async () => {
    const w = await healthy();
    const { witnessB } = w.open();
    let reads = 0;
    // The walk reads the witness first, so the second read is the replay's own.
    const busy: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => {
        const history = await witnessB.getHistory();
        if (++reads === 2) {
          await w.ledger.proposeGrant(pointer(2));
          await w.ledger.commitGrant({ epoch: 1, op_id: "publish-2", ref_seq: history.length + 1 });
          await w.ledger.writeBaselineCheckpoint(1, "baseline-1");
        }
        return history;
      },
    };
    const report = await w.run("ledger verify", { replay: true }, { witnessB: busy });
    expect(report).toMatchObject({ status: "ok", findings: { total: 0 } });
    expect(report.summary).toContain("replay: passed on a second try, over the whole ledger");
  });
});
