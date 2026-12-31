/**
 * What signed checkpoints ask of the CLI: two public settings, the audit fence
 * and a replay it cannot make.
 */
import { describe, expect, it, vi } from "vitest";
import { run, type CommandName } from "../../src/cli/index.js";
import { StorageUnavailableError, type ConditionalObjectStore, type WitnessStore } from "../../src/ledger/wal.js";
import { runtime } from "../storage/fakes.js";
import { CHECKPOINT_PUBLIC_KEY, codes, healthy, localServer, unknownCodes, workflow } from "./helpers.js";

/** What was handed to the runtime's loader, newest last. */
const loaded = vi.hoisted(() => [] as Record<string, string | undefined>[]);

vi.mock("../../src/config/index.js", async (original) => {
  const actual = await original<typeof import("../../src/config/index.js")>();
  return {
    ...actual,
    createStoresFromEnv: (...args: Parameters<typeof actual.createStoresFromEnv>) => {
      loaded.push({ ...args[0] });
      return actual.createStoresFromEnv(...args);
    },
  };
});

const COMMANDS: CommandName[] = [
  "ledger head", "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint", "lease show",
  "freeze explain",
];
const SETTINGS = ["WAL_CHECKPOINT_LEDGER_ID", "WAL_CHECKPOINT_PUBLIC_KEY_PEM", "WAL_CHECKPOINT_PRIVATE_KEY_PEM"];
const FENCE = "audit/fence.json";

describe("the checkpoint settings", () => {
  it("passes the ledger ID and the public key to the loader and prints neither", async () => {
    const w = await healthy();
    const env = workflow(w, {
      WAL_CHECKPOINT_LEDGER_ID: "ledger-id-marker", WAL_CHECKPOINT_PUBLIC_KEY_PEM: CHECKPOINT_PUBLIC_KEY,
    });
    const report = await run(["ledger", "head"], env, { ...runtime, fetch: w.fake.fetch });
    expect(report.status).toBe("ok");
    expect(loaded.at(-1)).toMatchObject({
      WAL_CHECKPOINT_LEDGER_ID: "ledger-id-marker", WAL_CHECKPOINT_PUBLIC_KEY_PEM: CHECKPOINT_PUBLIC_KEY,
    });
    expect(JSON.stringify(report)).not.toMatch(/ledger-id-marker|PUBLIC KEY/);
  });

  it("hands the loader each credential under its own name", async () => {
    const w = await healthy();
    await run(["ledger", "head"], workflow(w), { ...runtime, fetch: w.fake.fetch });
    expect(loaded.at(-1)).toMatchObject({
      R2_ACCESS_KEY_ID: "log-key-id-marker", R2_SECRET_ACCESS_KEY: "log-secret-marker",
      WITNESS_B_ACCESS_KEY_ID: "witness-key-id-marker", WITNESS_B_SECRET_ACCESS_KEY: "witness-secret-marker",
    });
  });

  it("hands the loader nothing for a variable the workflow left empty", async () => {
    const w = await healthy();
    const env = workflow(w, { WAL_CHECKPOINT_LEDGER_ID: "", WAL_CHECKPOINT_PUBLIC_KEY_PEM: "" });
    await run(["ledger", "head"], env, { ...runtime, fetch: w.fake.fetch });
    for (const name of SETTINGS) expect(loaded.at(-1)).not.toHaveProperty(name);
  });

  it("refuses the signing key before any request", async () => {
    const w = await healthy();
    const before = w.fake.requests.length;
    const env = workflow(w, { WAL_CHECKPOINT_PRIVATE_KEY_PEM: "signing-key-marker" });
    const report = await run(["ledger", "head"], env, { ...runtime, fetch: w.fake.fetch });
    expect(report.status).toBe("usage");
    expect(report.summary).toContain("Unset WAL_CHECKPOINT_PRIVATE_KEY_PEM: the CLI takes no signing key");
    expect(JSON.stringify(report)).not.toContain("signing-key-marker");
    expect(w.fake.requests).toHaveLength(before);
  });

  it.each(SETTINGS)("local mode refuses %s", async (name) => {
    const local = localServer(await healthy());
    const report = await run(["ledger", "head"], { ...local.env, [name]: "set" }, { ...runtime, fetch: local.fetch });
    expect(report.status).toBe("usage");
    expect(report.summary).toContain(`Unset ${name}: local mode takes no live setting`);
    expect(local.seen).toHaveLength(0);
  });
});

describe("the audit fence", () => {
  it.each(COMMANDS)("is a finding for %s", async (command) => {
    const w = await healthy();
    w.set(FENCE, "fork/CUSTOMER-marker");
    const report = await w.run(command);
    expect(codes(report)).toContain("audit_fence_present");
    expect(report.exit_code).toBe(1);
    expect(JSON.stringify(report)).not.toContain("CUSTOMER");
  });

  it("closes freeze explain", async () => {
    const w = await healthy();
    w.set(FENCE, "integrity/x");
    const report = await w.run("freeze explain");
    expect(report.data.verdict).toBe("ledger_fail_closed");
    expect(report.summary.join("\n")).toContain("nothing is published until a full audit passes");
  });

  it.each(["lease show", "freeze explain"] as const)("makes %s unknown when it cannot be read", async (command) => {
    const w = await healthy();
    const { logA } = w.open();
    const unreadable: ConditionalObjectStore = {
      get: async (key) => {
        if (key === FENCE) throw new StorageUnavailableError("S3 unavailable");
        return logA.get(key);
      },
      list: (prefix) => logA.list(prefix),
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run(command, {}, { logA: unreadable });
    expect(unknownCodes(report)).toContain("storage_unavailable");
    expect(report.status).not.toBe("ok");
  });
});

describe("a replay that needs checkpoint keys", () => {
  /** A ledger whose replay fails at its baseline: the witness shows less than the baseline covers. */
  async function failingBaseline() {
    const w = await healthy();
    await w.ledger.writeBaselineCheckpoint(1, "baseline-1");
    const { witnessB } = w.open();
    const behind: WitnessStore = {
      getHead: async () => (await witnessB.getHistory())[0]!,
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => (await witnessB.getHistory()).slice(0, 1),
    };
    return { w, witnessB: behind };
  }

  it("is a finding on a ledger with no signed checkpoint", async () => {
    const { w, witnessB } = await failingBaseline();
    const report = await w.run("ledger verify", { replay: true }, { witnessB });
    expect(codes(report)).toContain("replay_checkpoint_invalid");
  });

  it("is unknown, not damage, when it cannot be told whether the checkpoints are signed", async () => {
    const { w, witnessB } = await failingBaseline();
    const { logA } = w.open();
    const unlisted: ConditionalObjectStore = {
      get: (key) => logA.get(key),
      list: async (prefix) => {
        if (prefix === "checkpoint-segments/") throw new StorageUnavailableError("S3 unavailable");
        return logA.list(prefix);
      },
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run("freeze explain", { replay: true }, { logA: unlisted, witnessB });
    expect(codes(report)).not.toContain("replay_checkpoint_invalid");
    expect(unknownCodes(report)).toContain("replay_storage_unavailable");
    expect(report.data.verdict).not.toBe("ledger_fail_closed");
  });

  it("is unknown, not damage, on a ledger with signed checkpoints", async () => {
    const { w, witnessB } = await failingBaseline();
    w.set("checkpoint-segments/x", "x");
    const report = await w.run("ledger verify", { replay: true }, { witnessB });
    expect(codes(report)).not.toContain("replay_checkpoint_invalid");
    expect(unknownCodes(report)).toContain("replay_signed_checkpoint");
  });
});
