/** What the CLI must never do: write, read the wrong ledger, or print something a caller chose. */
import { describe, expect, it } from "vitest";
import { run, type CommandName, type Env } from "../../src/cli/index.js";
import { guardTransport, readOnlyObjects, readOnlyWitness } from "../../src/cli/readonly.js";
import { entryKey } from "../../src/ledger/protocol.js";
import { decisionKey, InMemoryObjectStore, InMemoryWitnessStore, sha256Hex } from "../../src/ledger/wal.js";
import { runtime } from "../storage/fakes.js";
import {
  healthy, lease, localServer, minutesAgo, pointer, RECONCILE, SHELL, unknownCodes, workflow, world, type World,
} from "./helpers.js";

const COMMANDS = [
  "ledger head", "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint", "lease show",
  "freeze explain",
];
const REPLAYS = ["ledger verify --replay", "freeze explain --replay"];

const call = (w: World, line: string, env: Env = workflow(w)) =>
  run(line.split(" "), env, { ...runtime, fetch: w.fake.fetch });

/** Every identifier and free-text value a caller can choose carries a marker. */
async function marked() {
  const w = world();
  await w.ledger.proposeGrant(pointer(1, { op: "CUSTOMER-op", edition: "CUSTOMER-edition", approval: "CUSTOMER-approval" }));
  await w.ledger.commitGrant({ epoch: 1, op_id: "CUSTOMER-op", ref_seq: 1 });
  await w.ledger.recordRestriction({
    epoch: 1, op_id: "CUSTOMER-delete", op_type: "DELETE_ORDER", payload: { order_id: "CUSTOMER-order" },
  });
  await w.ledger.recordRestriction({
    epoch: 1, op_id: "CUSTOMER-withdraw", op_type: "WITHDRAW_COPY", payload: { copy_id: "CUSTOMER-copy" },
  });
  await w.ledger.proposeGrant(pointer(2, { op: "CUSTOMER-open" }));
  await w.ledger.writeAtomicDecision({ op_id: "CUSTOMER-intent-only", decision: "ABORT", ref_intent_id: "CUSTOMER-intent" });
  w.set("pending/CUSTOMER-marker.json", "pending");
  // Timestamps with room for a number, and deployment IDs that look real.
  w.set(SHELL, lease({
    holder_id: "CUSTOMER-holder", token_id: "CUSTOMER-token", nonce: "CUSTOMER-nonce",
    acquired_at: "2025-12-31T23:50:00.4155550123Z", expires_at: "2025-12-31T23:55:00.4155550123Z",
  }, {
    op_id: "publish-new", intent_id: "CUSTOMER-intent", prev_deployment_id: "dpl_CUSTOMERprevious",
    target_deployment_id: "dpl_CUSTOMERtarget", started_at: "2025-12-31T23:50:00.4155550123Z",
    prev_last_alias_request: {
      type: "promote", fromDeploymentId: "dpl_CUSTOMERolder", toDeploymentId: "CUSTOMER-free-text",
      jobStatus: "succeeded", requestedAt: 4_155_550_123,
    },
  }));
  w.set(RECONCILE, JSON.stringify({
    holder_id: "CUSTOMER-reconciler", expires_at: "2026-01-01T00:01:00.4155550123Z", generation: 1,
  }));
  return w;
}

const DAMAGE: Array<[string, (w: World) => void]> = [
  ["nothing", () => {}],
  ["a truncated log", (w) => w.fake.r2.delete(entryKey(4))],
  ["a missing decision object", (w) => w.fake.r2.delete(decisionKey("CUSTOMER-op"))],
  ["a missing payload", (w) => w.fake.r2.delete(w.read(entryKey(1)).payload_blob_key)],
  ["a duplicate proposal", (w) => w.rewrite(5, { op_id: "CUSTOMER-op" })],
  ["an entry that is not JSON", (w) => w.set(entryKey(3), "CUSTOMER-body")],
  ["a lease that is not JSON", (w) => w.set(SHELL, "CUSTOMER-lease")],
  ["a stray key", (w) => w.set("log/seq-CUSTOMER.json", "CUSTOMER")],
  ["a stray checkpoint", (w) => w.set("checkpoints/CUSTOMER.json", "CUSTOMER")],
];

const CHOSEN = /CUSTOMER|dpl_|4155550123|(decisions|payloads|locks|pending|log|checkpoints)\//;

describe("output", () => {
  it.each(DAMAGE)("carries no identifier or setting with %s", async (_name, damage) => {
    const w = await marked();
    const env = workflow(w);
    damage(w);
    const local = localServer(w);
    const settings = [
      env.RAPT_OPS_R2_ACCESS_KEY_ID, env.RAPT_OPS_R2_SECRET_ACCESS_KEY, env.RAPT_OPS_WITNESS_B_ACCESS_KEY_ID,
      env.RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY, env.R2_BUCKET_WAL, env.WITNESS_B_BUCKET,
      w.env.WAL_AES_GCM_KEY_HEX, "witness.invalid", "r2.cloudflarestorage", "127.0.0.1", ":59321", "local-log",
    ] as string[];
    const written = w.writes();
    const reports = [];
    for (const line of COMMANDS) reports.push([line, await call(w, line, env)] as const);
    for (const line of [...COMMANDS, ...REPLAYS]) {
      reports.push([line, await run(line.split(" "), local.env, { ...runtime, fetch: local.fetch })] as const);
    }
    for (const [line, report] of reports) {
      const text = JSON.stringify(report);
      expect(report.status, line).not.toBe("usage");
      expect(text, line).not.toMatch(CHOSEN);
      for (const setting of settings) expect(text, line).not.toContain(setting);
    }
    expect(w.writes()).toBe(written);
    expect(w.fake.requests.length).toBeGreaterThan(0);
  });

  it("carries none of the other settings either", async () => {
    const w = world("marker-prefix/");
    await w.ledger.proposeGrant(pointer(1, { op: "CUSTOMER-op" }));
    await w.ledger.commitGrant({ epoch: 1, op_id: "CUSTOMER-op", ref_seq: 1 });
    const env = workflow(w, { CLOUDFLARE_ACCOUNT_ID: "marker-account", WITNESS_B_REGION: "marker-region" });
    for (const line of COMMANDS) {
      const report = await call(w, line, env);
      expect(report.status, line).toBe("ok");
      expect(JSON.stringify(report), line).not.toMatch(/marker-|CUSTOMER/);
    }
    const local = localServer(w);
    const historical = JSON.stringify({ "marker-old": sha256Hex("marker-old") });
    for (const line of REPLAYS) {
      const report = await run(line.split(" "),
        { ...local.env, RAPT_OPS_LOCAL_WAL_HISTORICAL_KEYS_JSON: historical }, { ...runtime, fetch: local.fetch });
      expect(report.status, line).toBe("ok");
      const text = JSON.stringify(report);
      expect(text, line).not.toMatch(/marker-|CUSTOMER/);
      expect(text, line).not.toContain(sha256Hex("marker-old"));
    }
  });

  it("stops long lists at 50 rows and gives the total", async () => {
    const w = world();
    await w.ledger.proposeGrant(pointer(1));
    for (let i = 1; i <= 53; i++) {
      await w.ledger.writeAtomicDecision({ op_id: `op-${i}`, decision: "ABORT", ref_intent_id: `intent-${i}` });
    }
    const report = await call(w, "ledger pending");
    expect(report.data.orphaned_decisions).toMatchObject({ total: 53 });
    expect((report.data.orphaned_decisions as { rows: unknown[] }).rows).toHaveLength(50);
    expect(report.findings.total).toBe(53);
    expect(report.findings.rows).toHaveLength(50);
    expect(report.summary.join("\n")).toContain("FINDING and 43 more");
    expect(report.summary.filter((line) => line.startsWith("FINDING "))).toHaveLength(11);
  });
});

describe("the live target", () => {
  it("uses only the CLI's own credential names", async () => {
    const w = world();
    const { WAL_AES_GCM_KEY_HEX: _key, ...runtimeNames } = w.env;
    const env = {
      ...runtimeNames, RAPT_OPS_PREFIX_IS_ROOT: "true", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch",
    };
    const report = await run(["ledger", "head"], env, { ...runtime, fetch: w.fake.fetch });
    expect(report).toMatchObject({ status: "usage", exit_code: 64 });
    expect(report.summary).toContain("Missing RAPT_OPS_R2_ACCESS_KEY_ID");
    expect(w.fake.requests).toHaveLength(0);
  });

  it.each([
    ["from a shell", { GITHUB_ACTIONS: undefined }, "workflow_dispatch"],
    ["from a push run", { GITHUB_EVENT_NAME: "push" }, "workflow_dispatch"],
    ["with no environment", { RAPT_ENVIRONMENT: undefined }, "RAPT_ENVIRONMENT"],
    ["with another environment's bucket", { RAPT_ENVIRONMENT: "production" }, "Environment mismatch for R2_BUCKET_WAL"],
    ["with a missing bucket", { WITNESS_B_BUCKET: "" }, "Missing WITNESS_B_BUCKET"],
    ["with a key with a space", { RAPT_OPS_R2_ACCESS_KEY_ID: "a b" }, "Invalid RAPT_OPS_R2_ACCESS_KEY_ID"],
    ["with an unusable endpoint", { WITNESS_B_ENDPOINT: "http://CUSTOMER" }, "Invalid WITNESS_B_ENDPOINT"],
    ["with no prefix setting", { RAPT_STORE_PREFIX: undefined }, "Set RAPT_STORE_PREFIX"],
    ["with an empty prefix that was not confirmed", { RAPT_OPS_PREFIX_IS_ROOT: "" }, "Set RAPT_STORE_PREFIX"],
    ["with a prefix and the root flag", { RAPT_STORE_PREFIX: "a/" }, "Set RAPT_STORE_PREFIX"],
    ["with a payload key", { WAL_AES_GCM_KEY_HEX: "0".repeat(64) }, "Unset WAL_AES_GCM_KEY_HEX"],
    ["with a payload key label", { WAL_AES_GCM_KEY_ID: "label" }, "Unset WAL_AES_GCM_KEY_ID"],
    ["with historical keys", { WAL_AES_GCM_HISTORICAL_KEYS_JSON: "{}" }, "Unset WAL_AES_GCM_HISTORICAL_KEYS_JSON"],
    ["with an anchor that is not one", { RAPT_OPS_LEDGER_ANCHOR: "CUSTOMER" }, "RAPT_OPS_LEDGER_ANCHOR takes SEQ:HASH"],
  ])("is refused %s, before any request", async (_name, change, message) => {
    const w = await healthy();
    const before = w.fake.requests.length;
    const report = await call(w, "ledger head", workflow(w, change));
    expect(report.exit_code).toBe(64);
    expect(report.summary.join("\n")).toContain(message);
    expect(JSON.stringify(report)).not.toContain("CUSTOMER");
    expect(w.fake.requests).toHaveLength(before);
  });

  it.each(REPLAYS)("has no replay: %s", async (line) => {
    const w = await healthy();
    const before = w.fake.requests.length;
    const report = await call(w, line);
    expect(report).toMatchObject({ status: "usage", exit_code: 64 });
    expect(report.summary).toContain("--replay runs only against a local store: live replay is off");
    expect(w.fake.requests).toHaveLength(before);
  });

  it("says replay is off where it would otherwise suggest it", async () => {
    const w = await healthy();
    w.set(SHELL, lease());
    const report = await call(w, "freeze explain");
    expect(report.unchecked).toContain("payload contents and baselines (replay is off here)");
    expect(report.summary).toContain(
      "Before any write, run again with --expect. Replay is off here, so this is not the inspection that " +
      "\"Before you reconcile\" asks for.");
    expect(report.summary.join("\n")).not.toContain("--replay");
  });

  it("is unknown, with no verdict, when no anchor is set", async () => {
    const w = await healthy();
    w.set(SHELL, lease());
    const report = await call(w, "freeze explain", workflow(w, { RAPT_OPS_LEDGER_ANCHOR: "" }));
    expect(unknownCodes(report)).toContain("target_unverified");
    expect(report.data.verdict).toBe("check_failed");
    expect(report.data.next).toBeUndefined();
    const head = await call(w, "ledger head", workflow(w, { RAPT_OPS_LEDGER_ANCHOR: undefined }));
    expect(unknownCodes(head)).toEqual(["target_unverified"]);
    // The record it prints is what the anchor is set from.
    const anchored = await call(w, "ledger verify", workflow(w, { RAPT_OPS_LEDGER_ANCHOR: String(head.data.record) }));
    expect(anchored.status).toBe("ok");
    expect(unknownCodes(anchored)).toEqual([]);
  });

  it.each(COMMANDS)("reads nothing else from another populated ledger: %s", async (command) => {
    const w = await healthy();
    const report = await call(w, command, workflow(w, { RAPT_OPS_LEDGER_ANCHOR: `1:${sha256Hex("another ledger")}` }));
    expect(report).toMatchObject({ exit_code: 1, data: {} });
    expect(report.findings.rows).toEqual([{ code: "target_anchor_mismatch" }]);
    expect(report.unchecked).toContain("everything else");
  });

  it.each(COMMANDS)("is unknown, not a finding, under a prefix that holds nothing: %s", async (command) => {
    const w = await healthy();
    const report = await call(w, command,
      workflow(w, { RAPT_STORE_PREFIX: "elsewhere/", RAPT_OPS_PREFIX_IS_ROOT: "" }));
    expect(report).toMatchObject({ status: "unknown", exit_code: 2, data: {} });
    expect(unknownCodes(report)).toEqual(["no_ledger", "target_unverified"]);
  });

  it("is unknown when the anchor cannot be read", async () => {
    const w = await healthy();
    const report = await run(["lease", "show"], workflow(w), {
      ...runtime, fetch: async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
    });
    expect(unknownCodes(report)).toEqual(expect.arrayContaining(["storage_auth_refused", "target_unverified"]));
    expect(report.exit_code).toBe(2);
  });

  it("starts fresh every run", async () => {
    const w = await healthy();
    const env = workflow(w);
    const first = w.fake.requests.length;
    await call(w, "ledger verify", env);
    const second = w.fake.requests.length;
    await call(w, "ledger verify", env);
    expect(w.fake.requests.length - second).toBe(second - first);
  });
});

describe("the local target", () => {
  it("reaches a local server over plain HTTP, with its own names", async () => {
    const w = await healthy();
    const local = localServer(w);
    for (const line of [...COMMANDS, ...REPLAYS]) {
      const report = await run(line.split(" "), local.env, { ...runtime, fetch: local.fetch });
      expect(report, line).toMatchObject({ status: "ok", environment: "local" });
    }
    expect(new Set(local.seen)).toEqual(new Set(["GET http://127.0.0.1:59321"]));
  });

  it.each([
    "http://localhost:9000", "http://10.0.0.1:9000", "https://example.com", "http://user@127.0.0.1", "nonsense",
  ])("takes only a literal loopback address, not %s", async (endpoint) => {
    const w = await healthy();
    const local = localServer(w);
    const report = await run(["ledger", "head"], { ...local.env, RAPT_OPS_LOCAL_ENDPOINT: endpoint },
      { ...runtime, fetch: local.fetch });
    expect(report.exit_code).toBe(64);
    expect(local.seen).toEqual([]);
  });

  it.each([
    "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL", "WITNESS_B_ENDPOINT", "WITNESS_B_BUCKET", "WITNESS_B_REGION",
    "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY",
    "RAPT_OPS_R2_ACCESS_KEY_ID", "RAPT_OPS_R2_SECRET_ACCESS_KEY", "RAPT_OPS_WITNESS_B_ACCESS_KEY_ID",
    "RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY", "WAL_AES_GCM_KEY_HEX", "WAL_AES_GCM_KEY_ID",
    "WAL_AES_GCM_HISTORICAL_KEYS_JSON", "RAPT_STORE_PREFIX", "RAPT_OPS_PREFIX_IS_ROOT", "RAPT_OPS_LEDGER_ANCHOR",
  ])("refuses the live setting %s", async (name) => {
    const w = await healthy();
    const local = localServer(w);
    const report = await run(["ledger", "head"], { ...local.env, [name]: "CUSTOMER" },
      { ...runtime, fetch: local.fetch });
    expect(report.exit_code).toBe(64);
    expect(report.summary).toContain(`Unset ${name}: local mode takes no live setting`);
    expect(JSON.stringify(report)).not.toContain("CUSTOMER");
    expect(local.seen).toEqual([]);
  });

  it.each([
    { NODE_USE_ENV_PROXY: "1" }, { NODE_OPTIONS: "--max-old-space-size=64 --use-env-proxy" },
    { NODE_OPTIONS: "--use_env_proxy" },
  ])("refuses to run where Node would use a proxy: %o", async (setting) => {
    const w = await healthy();
    const local = localServer(w);
    const report = await run(["ledger", "head"], { ...local.env, ...setting }, { ...runtime, fetch: local.fetch });
    expect(report.exit_code).toBe(64);
    expect(report.summary.join("\n")).toContain("local mode sends nothing through a proxy");
    expect(local.seen).toEqual([]);
  });

  it("needs the payload key only for --replay", async () => {
    const w = await healthy();
    const local = localServer(w);
    const env = { ...local.env, RAPT_OPS_LOCAL_WAL_KEY_HEX: undefined };
    const options = { ...runtime, fetch: local.fetch };
    expect((await run(["ledger", "verify"], env, options)).status).toBe("ok");
    expect((await run(["ledger", "verify", "--replay"], env, options)).summary)
      .toContain("Missing RAPT_OPS_LOCAL_WAL_KEY_HEX");
  });
});

describe("arguments", () => {
  it.each([
    "ledger", "ledger repair", "ledger head --from 1", "lease show --replay", "ledger verify --from 0",
    "ledger verify --from 3 --to 2", "ledger verify --from CUSTOMER", "ledger head --expect CUSTOMER",
    "freeze explain --CUSTOMER", "ledger verify --env production",
  ])("answers %s with usage and echoes nothing", async (line) => {
    const w = world();
    const report = await call(w, line);
    expect(report).toMatchObject({ status: "usage", exit_code: 64, command: null });
    expect(JSON.stringify(report)).not.toContain("CUSTOMER");
    expect(report.summary.join("\n")).toContain("rapt-ops ledger head");
    expect(w.fake.requests).toHaveLength(0);
  });

  it("never prints back a range that holds nothing", async () => {
    const w = await healthy();
    const report = await call(w, "ledger verify --from 4155550123 --to 4155550199");
    expect(report).toMatchObject({ status: "unknown", data: { range: null, checked: 0 } });
    expect(JSON.stringify(report)).not.toMatch(/4155550123|4155550199/);
  });

  it("never prints back what --expect was given", async () => {
    const w = await healthy();
    const hash = sha256Hex("supplied");
    const report = await call(w, `ledger head --expect 4155550123:${hash}`);
    expect(report.findings.rows).toContainEqual({ code: "expect_failed" });
    expect(JSON.stringify(report)).not.toMatch(new RegExp(`4155550123|${hash}`));
  });
});

describe("read-only", () => {
  it("lets only GET through the transport and counts the rest", async () => {
    const sent: string[] = [];
    const guard = guardTransport({ fetch: async (request) => (sent.push(request.method), new Response()) });
    for (const method of ["GET", "PUT", "DELETE", "POST", "HEAD"]) {
      await guard.runtime.fetch!(new Request("https://example.invalid/x", { method })).catch(() => {});
    }
    expect(sent).toEqual(["GET"]);
    expect(guard.refused()).toBe(4);
  });

  it("gives commands only the reads, and counts every write even when the refusal is caught", async () => {
    let attempts = 0;
    const objects = readOnlyObjects(new InMemoryObjectStore(), () => attempts++);
    const witness = readOnlyWitness(new InMemoryWitnessStore(), () => attempts++);
    expect(Object.keys(objects).sort()).toEqual(["deleteIfMatch", "get", "list", "putIfAbsent", "putIfMatch"]);
    expect(Object.keys(witness).sort()).toEqual(["commitBatch", "commitHead", "getHead", "getHistory"]);
    const head = { seq: 1, epoch: 1, head_hash: "0".repeat(64), updated_at: minutesAgo(0) };
    for (const write of [
      () => objects.putIfAbsent("k", "v"), () => objects.putIfMatch("k", "v", "e"),
      () => objects.deleteIfMatch("k", "e"), () => witness.commitHead(head), () => witness.commitBatch!([head], []),
    ]) {
      await write().catch(() => {});
    }
    expect(attempts).toBe(5);
    await expect(objects.putIfAbsent("k", "v")).rejects.toThrow("read-only");
    expect(await objects.list("")).toEqual([]);
    expect(await witness.getHead()).toBeNull();
  });

  it("leaves every object and version as it was, and attempts no write", async () => {
    const w = await healthy();
    await w.ledger.writeBaselineCheckpoint(1, "baseline-1");
    w.set(SHELL, lease());
    const state = () => JSON.stringify([[...w.fake.r2], w.fake.versions]);
    const before = state();
    const requests = w.fake.requests.length;
    const local = localServer(w);
    for (const line of COMMANDS) expect(unknownCodes(await call(w, line)), line).not.toContain("write_refused");
    for (const line of REPLAYS) {
      const report = await run(line.split(" "), local.env, { ...runtime, fetch: local.fetch });
      expect(unknownCodes(report), line).not.toContain("write_refused");
    }
    expect(state()).toBe(before);
    expect(new Set(w.fake.requests.slice(requests).map(({ method }) => method))).toEqual(new Set(["GET"]));
  });
});

describe("every command", () => {
  it("is covered above", () => {
    const names: CommandName[] = [
      "ledger head", "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint", "lease show",
      "freeze explain",
    ];
    expect(COMMANDS).toEqual(names);
  });
});
