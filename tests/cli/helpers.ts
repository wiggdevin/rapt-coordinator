/** Ledgers on the in-memory fake S3, built with the real stores and writer. */
import { generateKeyPairSync } from "node:crypto";
import { createStoresFromEnv } from "../../src/config/index.js";
import { inspect, type CommandName, type Env, type Options, type Stores } from "../../src/cli/index.js";
import { entryKey } from "../../src/ledger/protocol.js";
import { canonicalJson, sha256Hex, TwoPhaseLedger } from "../../src/ledger/wal.js";
import { fakeStores, runtime } from "../storage/fakes.js";

export const NOW = runtime.now();
export const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

export const CHECKPOINT_PUBLIC_KEY = generateKeyPairSync("ed25519").publicKey
  .export({ type: "spki", format: "pem" }).toString();

/** `set`, `read` and `rewrite` address keys without the store prefix, so use them with no prefix. */
export function world(prefix = "") {
  const fakes = fakeStores(prefix);
  const fake = fakes.fake;
  const open = () => createStoresFromEnv(fakes.env, { ...runtime, fetch: fake.fetch });
  const writer = () => {
    const { logA, witnessB, cipher } = open();
    return new TwoPhaseLedger(logA, witnessB, { cipher, now: runtime.now });
  };
  const set = (key: string, body: string) => {
    fake.r2.set(key, { body, etag: `"${sha256Hex(body)}"` });
  };
  const read = (key: string) => JSON.parse(fake.r2.get(key)!.body) as Record<string, any>;
  return {
    ...fakes,
    ledger: writer(),
    writer,
    open,
    set,
    read,
    /** Changes a stored entry. `rehash` makes it self-consistent again. */
    rewrite(seq: number, change: Record<string, unknown>, rehash = true) {
      const { entry_hash, ...entry } = { ...read(entryKey(seq)), ...change } as Record<string, any>;
      set(entryKey(seq), JSON.stringify({ ...entry, entry_hash: rehash ? sha256Hex(canonicalJson(entry)) : entry_hash }));
    },
    run(command: CommandName, options: Options = {}, stores: Partial<Stores> = {}) {
      return inspect(command, { ...open(), now: () => NOW, sleep: runtime.sleep, ...stores }, options, "local");
    },
    /** Keys of the witness records, newest first. */
    witnessKey: (seq: number) => `witness/${String(seq).padStart(20, "0")}.json`,
    writes: () => fake.requests.filter(({ method }) => method !== "GET").length,
  };
}

export type World = ReturnType<typeof world>;

/** The workflow's environment for the fake stores: the CLI's own credential names, no payload key. */
export function workflow(w: World, change: Env = {}): Env {
  const {
    R2_ACCESS_KEY_ID: _a, R2_SECRET_ACCESS_KEY: _b, WITNESS_B_ACCESS_KEY_ID: _c, WITNESS_B_SECRET_ACCESS_KEY: _d,
    WAL_AES_GCM_KEY_HEX: _key, ...targets
  } = w.env;
  const first = w.fake.r2.get(targets.RAPT_STORE_PREFIX + entryKey(1));
  return {
    // Required by the runtime once PR 9 is merged, and already set by its fakes. Ignored before that.
    WAL_CHECKPOINT_LEDGER_ID: "ledger-id-marker",
    WAL_CHECKPOINT_PUBLIC_KEY_PEM: CHECKPOINT_PUBLIC_KEY,
    ...targets,
    ...(!targets.RAPT_STORE_PREFIX && { RAPT_OPS_PREFIX_IS_ROOT: "true" }),
    RAPT_OPS_R2_ACCESS_KEY_ID: "log-key-id-marker",
    RAPT_OPS_R2_SECRET_ACCESS_KEY: "log-secret-marker",
    RAPT_OPS_WITNESS_B_ACCESS_KEY_ID: "witness-key-id-marker",
    RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY: "witness-secret-marker",
    RAPT_OPS_LEDGER_ANCHOR: first && `1:${(JSON.parse(first.body) as { entry_hash: string }).entry_hash}`,
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    ...change,
  };
}

/** A local S3-compatible server in front of the fake stores, and the settings that reach it. */
export function localServer(w: World) {
  const env: Env = {
    RAPT_ENVIRONMENT: "local", RAPT_OPS_LOCAL_ENDPOINT: "http://127.0.0.1:59321",
    RAPT_OPS_LOCAL_LOG_BUCKET: "log-local", RAPT_OPS_LOCAL_WITNESS_BUCKET: "history-local",
    RAPT_OPS_LOCAL_LOG_ACCESS_KEY_ID: "local-log-id", RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY: "local-log-secret",
    RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID: "local-witness-id",
    RAPT_OPS_LOCAL_WITNESS_SECRET_ACCESS_KEY: "local-witness-secret",
    RAPT_OPS_LOCAL_PREFIX: w.env.RAPT_STORE_PREFIX,
    RAPT_OPS_LOCAL_WAL_KEY_HEX: w.env.WAL_AES_GCM_KEY_HEX,
  };
  const seen: string[] = [];
  // One server holds both buckets. The fake tells the stores apart by host.
  const fetch = async (request: Request) => {
    const url = new URL(request.url);
    seen.push(`${request.method} ${url.origin}`);
    const [, bucket, ...key] = url.pathname.split("/");
    const witness = bucket === "history-local";
    const target = new URL(witness ? "https://witness.invalid" : "https://log.invalid");
    target.pathname = [witness ? "history-staging" : "log-staging", ...key].join("/");
    target.search = url.search;
    return w.fake.fetch(new Request(target, { method: request.method, headers: request.headers }));
  };
  return { env, fetch, seen };
}

export const pointer = (n: number, ids: { op?: string; edition?: string; approval?: string } = {}) => ({
  epoch: 1,
  op_id: ids.op ?? `publish-${n}`,
  op_type: "EDITION_POINTER_SET" as const,
  payload: {
    edition_id: ids.edition ?? `edition-${n}`, approval_id: ids.approval ?? `approval-${n}`, publication_rev: n,
    release_epoch: 1, bundle_sha256: sha256Hex(`bundle-${n}`), min_shell_version: "1.0.0",
  },
});

/** PROPOSE at seq 1, COMMIT at seq 2, RESTRICT at seq 3. */
export async function healthy() {
  const w = world();
  await w.ledger.proposeGrant(pointer(1));
  await w.ledger.commitGrant({ epoch: 1, op_id: "publish-1", ref_seq: 1 });
  await w.ledger.recordRestriction({
    epoch: 1, op_id: "withdraw-1", op_type: "WITHDRAW_COPY", payload: { copy_id: "copy-1" },
  });
  return w;
}

export function lease(overrides: Record<string, unknown> = {}, intent: Record<string, unknown> = {}) {
  const acquired = String(overrides.acquired_at ?? minutesAgo(10));
  return JSON.stringify({
    lease_generation: 3, holder_id: "HOLDER-NAME", token_id: "TOKEN-NAME", acquired_at: acquired,
    expires_at: new Date(Date.parse(acquired) + 5 * 60_000).toISOString(),
    intent: {
      intent_id: "INTENT-NAME", op_id: "publish-9", publication_rev: 9, expected_epoch: 1, action: "PROMOTE",
      prev_deployment_id: "dpl_previous", target_deployment_id: "dpl_target",
      prev_last_alias_request: {
        type: "promote", fromDeploymentId: "dpl_older", toDeploymentId: "dpl_previous",
        jobStatus: "succeeded", requestedAt: 1_700_000_000_000,
      },
      started_at: minutesAgo(10),
      ...intent,
    },
    nonce: "nonce",
    ...overrides,
  });
}

export const SHELL = "locks/shell-mutation.json";
export const RECONCILE = "locks/wal-reconcile.json";

export const codes = (report: { findings: { rows: { code: string }[] } }) => report.findings.rows.map((row) => row.code);
export const unknownCodes = (report: { unknowns: { rows: { code: string }[] } }) =>
  report.unknowns.rows.map((row) => row.code);
