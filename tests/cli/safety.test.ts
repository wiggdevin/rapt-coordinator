/** What the CLI must never do: write, or print something a caller chose. */
import { describe, expect, it } from "vitest";
import { run, type CommandName, type Env } from "../../src/cli/index.js";
import { guardTransport, readOnlyObjects, readOnlyWitness } from "../../src/cli/readonly.js";
import { entryKey } from "../../src/ledger/protocol.js";
import { decisionKey, InMemoryObjectStore, InMemoryWitnessStore, sha256Hex } from "../../src/ledger/wal.js";
import { runtime } from "../storage/fakes.js";
import { lease, minutesAgo, pointer, RECONCILE, SHELL, world, type World } from "./helpers.js";

const COMMANDS = [
  "ledger head", "ledger verify", "ledger verify --replay", "ledger proposals", "ledger pending",
  "ledger checkpoint", "lease show", "freeze explain", "freeze explain --replay",
];

/** The workflow's environment for the fake stores: the CLI's own credential names only. */
function workflow(w: World): Env {
  const { R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, WITNESS_B_ACCESS_KEY_ID, WITNESS_B_SECRET_ACCESS_KEY, ...rest } = w.env;
  return {
    ...rest,
    RAPT_OPS_R2_ACCESS_KEY_ID: "log-key-id-marker",
    RAPT_OPS_R2_SECRET_ACCESS_KEY: "log-secret-marker",
    RAPT_OPS_WITNESS_B_ACCESS_KEY_ID: "witness-key-id-marker",
    RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY: "witness-secret-marker",
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
  };
}

const call = (w: World, line: string, env: Env = workflow(w)) =>
  run(line.split(" "), env, { ...runtime, fetch: w.fake.fetch });

/** Every identifier a caller can choose carries the marker. */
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
  w.set(SHELL, lease({ holder_id: "CUSTOMER-holder", token_id: "CUSTOMER-token", nonce: "CUSTOMER-nonce" }, {
    op_id: "CUSTOMER-op", intent_id: "CUSTOMER-intent", prev_deployment_id: "CUSTOMER-previous",
    target_deployment_id: "dpl_CUSTOMER-target", started_at: minutesAgo(10),
  }));
  w.set(RECONCILE, JSON.stringify({ holder_id: "CUSTOMER-reconciler", expires_at: minutesAgo(-1), generation: 1 }));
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
];

describe("output", () => {
  it.each(DAMAGE)("carries no identifier or setting with %s", async (_name, damage) => {
    const w = await marked();
    damage(w);
    const env = workflow(w);
    const settings = [
      env.RAPT_OPS_R2_ACCESS_KEY_ID, env.RAPT_OPS_R2_SECRET_ACCESS_KEY, env.RAPT_OPS_WITNESS_B_ACCESS_KEY_ID,
      env.RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY, env.WAL_AES_GCM_KEY_HEX, env.R2_BUCKET_WAL, env.WITNESS_B_BUCKET,
      "witness.invalid", "r2.cloudflarestorage",
    ];
    const written = w.writes();
    for (const line of COMMANDS) {
      const report = await call(w, line, env);
      const text = JSON.stringify(report);
      expect(report.status, line).not.toBe("usage");
      expect(text, line).not.toContain("CUSTOMER");
      for (const setting of settings) expect(text, line).not.toContain(setting);
      expect(text, line).not.toMatch(/(decisions|payloads|locks|pending|log)\//);
    }
    expect(w.writes()).toBe(written);
    expect(w.fake.requests.length).toBeGreaterThan(0);
  });

  it("carries none of the other settings either", async () => {
    const w = world("marker-prefix/");
    await w.ledger.proposeGrant(pointer(1, { op: "CUSTOMER-op" }));
    await w.ledger.commitGrant({ epoch: 1, op_id: "CUSTOMER-op", ref_seq: 1 });
    const settings = {
      CLOUDFLARE_ACCOUNT_ID: "marker-account", WITNESS_B_REGION: "marker-region", RAPT_STORE_PREFIX: "marker-prefix/",
      WAL_AES_GCM_KEY_HEX: sha256Hex("marker-new"), WAL_AES_GCM_KEY_ID: "marker-kid",
      WAL_AES_GCM_HISTORICAL_KEYS_JSON: JSON.stringify({
        default: w.env.WAL_AES_GCM_KEY_HEX, "marker-old": sha256Hex("marker-old"),
      }),
    };
    const env = { ...workflow(w), ...settings };
    for (const line of COMMANDS) {
      const report = await call(w, line, env);
      expect(report.status, line).toBe("ok");
      const text = JSON.stringify(report);
      for (const value of [...Object.values(settings), w.env.WAL_AES_GCM_KEY_HEX!, sha256Hex("marker-old")]) {
        expect(text, line).not.toContain(value);
      }
      expect(text, line).not.toMatch(/marker-|CUSTOMER/);
    }
  });

  it("stops long lists at 50 rows and gives the total", async () => {
    const w = world();
    for (let i = 1; i <= 53; i++) {
      await w.ledger.writeAtomicDecision({ op_id: `op-${i}`, decision: "ABORT", ref_intent_id: `intent-${i}` });
    }
    const report = await call(w, "ledger pending");
    expect(report.data.orphaned_decisions).toMatchObject({ total: 53 });
    expect((report.data.orphaned_decisions as { rows: unknown[] }).rows).toHaveLength(50);
    expect(report.findings.total).toBe(53);
    expect(report.findings.rows).toHaveLength(50);
    expect(report.summary.join("\n")).toContain("FINDING and 43 more");
  });
});

describe("the target", () => {
  it("uses only the CLI's own credential names", async () => {
    const w = world();
    const env = { ...w.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch" };
    const report = await run(["ledger", "head"], env, { ...runtime, fetch: w.fake.fetch });
    expect(report).toMatchObject({ status: "usage", exit_code: 64 });
    expect(report.summary).toContain("Missing RAPT_OPS_R2_ACCESS_KEY_ID");
    expect(w.fake.requests).toHaveLength(0);
  });

  it.each([
    ["a shell", { GITHUB_ACTIONS: undefined }],
    ["a push run", { GITHUB_EVENT_NAME: "push" }],
  ])("refuses live stores from %s", async (_name, change) => {
    const w = world();
    const report = await call(w, "ledger head", { ...workflow(w), ...change });
    expect(report.exit_code).toBe(64);
    expect(w.fake.requests).toHaveLength(0);
  });

  it.each([
    ["no environment", { RAPT_ENVIRONMENT: undefined }, "RAPT_ENVIRONMENT"],
    ["another environment's bucket", { RAPT_ENVIRONMENT: "production" }, "Environment mismatch for R2_BUCKET_WAL"],
    ["a missing bucket", { WITNESS_B_BUCKET: "" }, "Missing WITNESS_B_BUCKET"],
    ["a key with a space", { RAPT_OPS_R2_ACCESS_KEY_ID: "a b" }, "Invalid RAPT_OPS_R2_ACCESS_KEY_ID"],
  ])("rejects %s", async (_name, change, message) => {
    const w = world();
    const report = await call(w, "ledger head", { ...workflow(w), ...change });
    expect(report.exit_code).toBe(64);
    expect(report.summary.join("\n")).toContain(message);
  });

  it("needs the payload key only for --replay", async () => {
    const w = await marked();
    const env = { ...workflow(w), WAL_AES_GCM_KEY_HEX: undefined };
    expect((await call(w, "ledger verify", env)).status).not.toBe("usage");
    expect((await call(w, "ledger verify --replay", env)).summary).toContain("Missing WAL_AES_GCM_KEY_HEX");
  });

  it("reaches a local store over plain HTTP, and only on loopback", async () => {
    const seen: string[] = [];
    const local: Env = {
      RAPT_ENVIRONMENT: "local", RAPT_OPS_LOCAL_ENDPOINT: "http://127.0.0.1:59321",
      R2_BUCKET_WAL: "log", WITNESS_B_BUCKET: "history",
      RAPT_OPS_R2_ACCESS_KEY_ID: "a", RAPT_OPS_R2_SECRET_ACCESS_KEY: "b",
      RAPT_OPS_WITNESS_B_ACCESS_KEY_ID: "c", RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY: "d",
    };
    const fetch = async (request: Request) => {
      seen.push(`${request.method} ${new URL(request.url).origin}`);
      return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    };
    const report = await run(["ledger", "head"], local, { ...runtime, fetch });
    expect(report).toMatchObject({ status: "unknown", environment: "local" });
    expect(JSON.stringify(report)).not.toContain("59321");
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["GET http://127.0.0.1:59321"]));
    for (const endpoint of ["http://10.0.0.1:9000", "https://example.com", "http://user@127.0.0.1", "nonsense"]) {
      const refused = await run(["ledger", "head"], { ...local, RAPT_OPS_LOCAL_ENDPOINT: endpoint }, { fetch });
      expect(refused.exit_code, endpoint).toBe(64);
    }
  });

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

  it("gives commands stores that refuse to write", async () => {
    const objects = readOnlyObjects(new InMemoryObjectStore());
    const witness = readOnlyWitness(new InMemoryWitnessStore());
    await expect(objects.putIfAbsent("k", "v")).rejects.toThrow("read-only");
    await expect(objects.putIfMatch("k", "v", "e")).rejects.toThrow("read-only");
    await expect(objects.deleteIfMatch("k", "e")).rejects.toThrow("read-only");
    const head = { seq: 1, epoch: 1, head_hash: "0".repeat(64), updated_at: minutesAgo(0) };
    await expect(witness.commitHead(head)).rejects.toThrow("read-only");
    await expect(witness.commitBatch!([head], [])).rejects.toThrow("read-only");
    expect(await objects.list("")).toEqual([]);
    expect(await witness.getHead()).toBeNull();
  });
});

describe("every command", () => {
  it("is covered above", () => {
    const names: CommandName[] = [
      "ledger head", "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint", "lease show",
      "freeze explain",
    ];
    for (const name of names) expect(COMMANDS).toContain(name);
  });
});
