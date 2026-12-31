import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { CommandName } from "../../src/cli/index.js";
import { entryKey } from "../../src/ledger/protocol.js";
import {
  AesGcmPayloadCipher, canonicalJson, decisionKey, InMemoryObjectStore, InMemoryWitnessStore, TwoPhaseLedger,
} from "../../src/ledger/wal.js";
import { codes, healthy, NOW, pointer, unknownCodes, world, type World } from "./helpers.js";
import { inspect } from "../../src/cli/index.js";

const COMMANDS: CommandName[] = [
  "ledger head", "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint", "lease show",
  "freeze explain",
];

const WALKS: CommandName[] = [
  "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint", "freeze explain",
];

describe("a healthy ledger", () => {
  it.each(COMMANDS)("%s is ok and writes nothing", async (command) => {
    const w = await healthy();
    const before = w.writes();
    const report = await w.run(command);
    expect(report).toMatchObject({ status: "ok", exit_code: 0, command, environment: "local" });
    expect(report.findings.total).toBe(0);
    expect(report.unknowns.total).toBe(0);
    expect(w.writes()).toBe(before);
  });

  it("works against the in-memory stores", async () => {
    const logA = new InMemoryObjectStore();
    const witnessB = new InMemoryWitnessStore();
    const cipher = new AesGcmPayloadCipher(randomBytes(32), "staging");
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher });
    await ledger.proposeGrant(pointer(1));
    await ledger.commitGrant({ epoch: 1, op_id: "publish-1", ref_seq: 1 });
    for (const command of COMMANDS) {
      expect(await inspect(command, { logA, witnessB, cipher }), command).toMatchObject({ status: "ok" });
    }
  });

  it("head prints a record line that --expect accepts", async () => {
    const w = await healthy();
    const first = await w.run("ledger head");
    expect(first.data).toMatchObject({ agreement: "level", behind: 0, witness: { seq: 3, epoch: 1 } });
    const [seq, hash] = String(first.data.record).split(":");
    const again = await w.run("ledger head", { expect: { seq: Number(seq), hash: hash! } });
    expect(again.status).toBe("ok");
    const older = await w.run("ledger head", { expect: { seq: 1, hash: w.read(entryKey(1)).entry_hash } });
    expect(older.status).toBe("ok");
    for (const expected of [{ seq: 3, hash: "0".repeat(64) }, { seq: 4, hash: hash! }]) {
      const report = await w.run("ledger head", { expect: expected });
      expect(report.exit_code).toBe(1);
      expect(codes(report)).toContain("expect_failed");
    }
  });

  it("verify counts the entries and replay adds the state", async () => {
    const w = await healthy();
    const plain = await w.run("ledger verify");
    expect(plain.data).toMatchObject({ length: 3, witnessed: 3, checked: 3, range: { from: 1, to: 3 } });
    expect(plain.unchecked).toContain("payload contents and baselines (use --replay)");
    const replayed = await w.run("ledger verify", { replay: true });
    expect(replayed.status).toBe("ok");
    expect(replayed.data.replay).toMatchObject({ log_seq: 3, editions: 1, withdrawn_copies: 1 });
    expect(replayed.unchecked).not.toContain("payload contents and baselines (use --replay)");
  });

  it("verify checks a range and says what it left out", async () => {
    const w = await healthy();
    const report = await w.run("ledger verify", { from: 2, to: 3 });
    expect(report).toMatchObject({ status: "ok", data: { checked: 2, range: { from: 2, to: 3 } } });
    expect(report.unchecked).toContain("duplicate operations and orphaned decisions (range run)");
    const empty = await w.run("ledger verify", { from: 10 });
    expect(empty.exit_code).toBe(2);
    expect(unknownCodes(empty)).toContain("empty_range");
  });

  it("a wrong payload key is unknown, not damage", async () => {
    const w = await healthy();
    const report = await w.run("ledger verify", { replay: true }, { cipher: undefined });
    expect(report.exit_code).toBe(2);
    expect(unknownCodes(report)).toContain("replay_payload_decryption_failed");
  });
});

const version = (w: World, seq: number) => w.fake.versions.findIndex((v) => v.key === w.witnessKey(seq));

const DAMAGE: Array<[string, (w: World) => unknown, string]> = [
  ["a truncated log", (w) => w.fake.r2.delete(entryKey(3)), "log_truncated"],
  ["a gap", (w) => w.fake.r2.delete(entryKey(2)), "log_gap"],
  ["a changed entry", (w) => w.rewrite(2, { ts: "2020-01-01T00:00:00.000Z" }, false), "log_bad_hash"],
  ["a rewritten entry", (w) => w.rewrite(2, { ts: "2020-01-01T00:00:00.000Z" }), "witness_mismatch"],
  ["a lower epoch", (w) => w.rewrite(3, { epoch: 0 }), "log_epoch_regression"],
  ["an entry under the wrong key", (w) => w.set(entryKey(3), w.fake.r2.get(entryKey(2))!.body), "log_key_mismatch"],
  ["an unreadable entry", (w) => w.set(entryKey(2), "{}"), "log_invalid_entry"],
  ["a restriction without its ID", (w) => w.rewrite(3, { payload: {} }), "log_invalid_entry"],
  ["a stray object in the log", (w) => w.set("log/seq-copy.json", "{}"), "log_stray_object"],
  ["a witness fork", (w) => w.fake.addVersion(w.witnessKey(2), "{}"), "witness_fork"],
  ["a witness delete marker", (w) => w.fake.addVersion(w.witnessKey(2), "", true), "witness_delete_marker"],
  ["a witness gap", (w) => w.fake.versions.splice(version(w, 2), 1), "witness_gap"],
  ["a noncanonical witness record", (w) => {
    const at = version(w, 3);
    w.fake.versions[at]!.body = ` ${w.fake.versions[at]!.body}`;
  }, "witness_invalid_record"],
  ["a missing payload", (w) => w.fake.r2.delete(w.read(entryKey(1)).payload_blob_key), "payload_missing"],
  ["a changed payload", (w) => w.set(w.read(entryKey(1)).payload_blob_key, "{}"), "payload_corrupt"],
  ["a missing decision object", (w) => w.fake.r2.delete(decisionKey("publish-1")), "decision_mismatch"],
  ["a changed decision object", (w) => {
    const decision = w.read(decisionKey("publish-1"));
    w.set(decisionKey("publish-1"), canonicalJson({ ...decision, decided_at: "2020-01-01T00:00:00.000Z" }));
  }, "decision_mismatch"],
  ["an unreadable decision object", (w) => w.set("decisions/other.json", "{}"), "decision_invalid"],
  ["a commit that names a later entry", (w) => w.rewrite(2, { ref_seq: 3 }), "log_invalid_entry"],
  ["a broken chain", (w) => w.rewrite(3, { prev_hash: "f".repeat(64) }), "log_chain_break"],
  ["a first entry with a predecessor", (w) => w.rewrite(1, { prev_hash: "f".repeat(64) }), "log_chain_break"],
  ["a blank identifier", (w) => w.rewrite(3, { op_id: "   " }), "log_invalid_entry"],
  ["a commit from an older epoch", (w) => w.rewrite(2, { epoch: 0 }), "decision_bad_proposal"],
  ["an epoch increment past its epoch", async (w) => {
    await w.ledger.recordRestriction({
      epoch: 2, op_id: "epoch-2", op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2, reason: "test" },
    });
    w.rewrite(4, { payload: { new_epoch: 9, reason: "test" } });
  }, "log_invalid_entry"],
  ["an ABORT that names another proposal", async (w) => {
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.abortGrant({ epoch: 1, op_id: "publish-2", ref_seq: 4 });
    w.rewrite(5, { ref_seq: 1 });
  }, "decision_bad_proposal"],
  ["a second proposal for an operation", async (w) => {
    await w.ledger.proposeGrant(pointer(2));
    w.rewrite(4, { op_id: "publish-1" });
  }, "duplicate_proposal"],
  ["a second decision for an operation", async (w) => {
    await w.ledger.proposeGrant(pointer(2));
    await w.ledger.commitGrant({ epoch: 1, op_id: "publish-2", ref_seq: 4 });
    w.rewrite(5, { op_id: "publish-1" });
  }, "duplicate_decision"],
  ["a decision object under the wrong key",
    (w) => w.set("decisions/other.json", w.fake.r2.get(decisionKey("publish-1"))!.body), "decision_invalid"],
];

describe("damage", () => {
  it.each(DAMAGE)("finds %s", async (_name, damage, code) => {
    const w = await healthy();
    await damage(w);
    for (const command of WALKS) {
      const report = await w.run(command);
      expect(report.exit_code, command).toBe(1);
      expect(codes(report), command).toContain(code);
    }
    expect((await w.run("freeze explain")).data.verdict).toBe("ledger_fail_closed");
  });

  // The CLI must never pass a ledger that the runtime would refuse.
  // reconstruct() reads only the decision objects it needs, so a spare bad one passes it.
  const SPARE = ["an unreadable decision object", "a decision object under the wrong key"];
  it.each(DAMAGE.filter(([name]) => !SPARE.includes(name)))(
    "agrees with reconstruct() about %s", async (_name, damage) => {
      const w = await healthy();
      await damage(w);
      await expect(w.writer().reconstruct()).rejects.toThrow();
      const report = await w.run("ledger verify", { replay: true });
      expect(report.exit_code).toBe(1);
      expect(codes(report).some((code) => code.startsWith("replay_"))).toBe(true);
    });

  it("lists every bad entry, not only the first", async () => {
    const w = await healthy();
    w.rewrite(1, { ts: "2020-01-01T00:00:00.000Z" }, false);
    w.rewrite(3, { ts: "2020-01-01T00:00:00.000Z" }, false);
    const report = await w.run("ledger verify");
    expect(report.findings.rows.filter((row) => row.code === "log_bad_hash").map((row) => row.seq)).toEqual([1, 3]);
  });

  it("head finds the cheap cases", async () => {
    for (const [damage, code] of [
      [(w: World) => w.fake.r2.delete(entryKey(3)), "log_truncated"],
      [(w: World) => w.fake.r2.delete(entryKey(1)), "log_gap"],
      [(w: World) => w.rewrite(3, { ts: "2020-01-01T00:00:00.000Z" }), "witness_mismatch"],
      [(w: World) => w.fake.addVersion(w.witnessKey(1), "{}"), "witness_fork"],
    ] as const) {
      const w = await healthy();
      damage(w);
      const report = await w.run("ledger head");
      expect(report.exit_code, code).toBe(1);
      expect(codes(report)).toContain(code);
    }
  });

  it("an emptied witness is a finding although reconstruct() accepts it", async () => {
    const w = await healthy();
    w.fake.versions.length = 0;
    await expect(w.writer().reconstruct()).resolves.toBeDefined();
    for (const command of ["ledger head", "ledger verify"] as const) {
      const report = await w.run(command);
      expect(report.exit_code).toBe(1);
      expect(codes(report)).toContain("witness_empty");
    }
  });

  it("a range still sees a truncated ledger", async () => {
    const w = await healthy();
    w.fake.r2.delete(entryKey(3));
    expect(codes(await w.run("ledger verify", { from: 1, to: 2 }))).toContain("log_truncated");
  });
});

describe("what could not be checked", () => {
  it.each(COMMANDS)("%s never calls an empty store healthy", async (command) => {
    const w = world();
    const report = await w.run(command);
    expect(report.exit_code).toBe(2);
    expect(unknownCodes(report)).toContain("no_ledger");
  });

  it("an outage is unknown", async () => {
    const w = await healthy();
    w.outage(true);
    const report = await w.run("ledger verify");
    expect(report).toMatchObject({ status: "unknown", exit_code: 2 });
    expect(unknownCodes(report)).toContain("storage_unavailable");
    expect(report.unchecked).toContain("entries against the witness");
  });

  it("a finding stands through an outage", async () => {
    const w = await healthy();
    w.fake.r2.delete(entryKey(2));
    w.outage(true);
    const report = await w.run("ledger verify");
    expect(report.exit_code).toBe(1);
    expect(unknownCodes(report)).toContain("storage_unavailable");
  });

  it("gives the time of the run to nothing but the leases", async () => {
    const w = await healthy();
    expect((await w.run("ledger head", {}, { now: () => new Date(NOW.getTime() + 1) })).status).toBe("ok");
  });
});
