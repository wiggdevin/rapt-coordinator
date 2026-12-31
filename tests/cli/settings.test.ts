/** Which target a run can reach, and what is refused before anything is sent to it. */
import { describe, expect, it, vi } from "vitest";
import { LIMITS } from "../../src/cli/budget.js";
import { readTarget, UsageError, type Env } from "../../src/cli/settings.js";
import { FakeS3, runtime, testEnv } from "../storage/fakes.js";

const ANCHOR = `1:${"a".repeat(64)}`;

/** The workflow's environment: the runtime's target names, the CLI's own key names, no payload key. */
function workflow(change: Env = {}): Env {
  const {
    R2_ACCESS_KEY_ID: _a, R2_SECRET_ACCESS_KEY: _b, WITNESS_B_ACCESS_KEY_ID: _c, WITNESS_B_SECRET_ACCESS_KEY: _d,
    WAL_AES_GCM_KEY_HEX: _key, ...targets
  } = testEnv();
  return {
    ...targets,
    RAPT_STORE_PREFIX: "", RAPT_OPS_PREFIX_IS_ROOT: "true",
    RAPT_OPS_R2_ACCESS_KEY_ID: "log-key-id", RAPT_OPS_R2_SECRET_ACCESS_KEY: "log-secret",
    RAPT_OPS_WITNESS_B_ACCESS_KEY_ID: "witness-key-id", RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY: "witness-secret",
    RAPT_OPS_LEDGER_ANCHOR: ANCHOR,
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch",
    ...change,
  };
}

const PUBLIC_KEY = testEnv().WAL_CHECKPOINT_PUBLIC_KEY_PEM;

/** A developer's machine against a local S3-compatible store. */
function local(change: Env = {}): Env {
  return {
    RAPT_ENVIRONMENT: "local", RAPT_OPS_LOCAL_ENDPOINT: "http://127.0.0.1:59321",
    RAPT_OPS_LOCAL_LOG_BUCKET: "log-local", RAPT_OPS_LOCAL_WITNESS_BUCKET: "history-local",
    RAPT_OPS_LOCAL_LOG_ACCESS_KEY_ID: "local-log-id", RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY: "local-log-secret",
    RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID: "local-witness-id",
    RAPT_OPS_LOCAL_WITNESS_SECRET_ACCESS_KEY: "local-witness-secret",
    RAPT_OPS_LOCAL_WAL_CHECKPOINT_LEDGER_ID: "local-ledger",
    RAPT_OPS_LOCAL_WAL_CHECKPOINT_PUBLIC_KEY_PEM: PUBLIC_KEY,
    ...change,
  };
}

/** Builds the target, or gives the message it was refused with. Either way says what was sent. */
function attempt(env: Env) {
  const sent: Request[] = [];
  const fake = new FakeS3();
  const reach = { ...runtime, fetch: async (request: Request) => (sent.push(request), fake.fetch(request)) };
  try {
    return { target: readTarget(env, reach), sent, refusal: null };
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return { target: null, sent, refusal: (error as Error).message };
  }
}

/** Refused with exactly this, before any request. The message is fixed words and names, never a value. */
function refused(env: Env, message: string) {
  const { refusal, sent } = attempt(env);
  expect(refusal).toBe(message);
  expect(sent).toEqual([]);
}

describe("the live target", () => {
  it("is built from the named settings and reads with the CLI's own keys", async () => {
    const { target, sent } = attempt(workflow());
    expect(target!.anchor).toEqual({ seq: 1, hash: "a".repeat(64) });
    expect(target!.checkpoints.ledgerId).toBe("test");
    expect(target!.checkpoints.publicKey.asymmetricKeyType).toBe("ed25519");
    expect(target!.checkpoints.privateKey).toBeUndefined();
    await target!.logA.get("log/seq-000000000001.json");
    await target!.witnessB.getHistory?.();
    expect(sent.length).toBeGreaterThan(1);
    expect(new Set(sent.map((request) => new URL(request.url).protocol))).toEqual(new Set(["https:"]));
    const keys = sent.map((request) => /Credential=([^/]+)\//.exec(request.headers.get("authorization")!)![1]);
    expect(new Set(keys)).toEqual(new Set(["log-key-id", "witness-key-id"]));
    expect(new Set(sent.map(({ method }) => method))).toEqual(new Set(["GET"]));
    expect(target!.refused()).toBe(0);
    expect(await target!.close()).toBe(true);
  });

  it("sends no write, and counts the attempt", async () => {
    const { target, sent } = attempt(workflow());
    await expect(target!.logA.putIfAbsent("k", "v")).rejects.toThrow();
    // The client reads back after a write that failed: those reads go out, the write does not.
    expect(sent.filter(({ method }) => method !== "GET")).toEqual([]);
    expect(target!.refused()).toBeGreaterThan(0);
    await target!.close();
  });

  it("is held to the run's limits", async () => {
    const fake = new FakeS3();
    const target = readTarget(workflow(), { ...runtime, fetch: fake.fetch }, { ...LIMITS, requests: 0 });
    await expect(target.logA.get("log/seq-000000000001.json")).rejects.toThrow("Read budget reached");
    expect(target.exhausted()).toBe("requests");
    expect(fake.requests).toEqual([]);
    await target.close();
  });

  it.each([
    "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL", "WITNESS_B_ENDPOINT", "WITNESS_B_BUCKET", "WITNESS_B_REGION",
    "RAPT_OPS_R2_ACCESS_KEY_ID", "RAPT_OPS_R2_SECRET_ACCESS_KEY", "RAPT_OPS_WITNESS_B_ACCESS_KEY_ID",
    "RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY", "RAPT_OPS_LEDGER_ANCHOR",
  ])("needs %s, empty counting as missing", (name) => {
    refused(workflow({ [name]: undefined }), `Missing ${name}`);
    refused(workflow({ [name]: "" }), `Missing ${name}`);
  });

  it("does not fall back to the runtime's read-write keys", () => {
    refused(workflow({ RAPT_OPS_R2_ACCESS_KEY_ID: undefined, R2_ACCESS_KEY_ID: "CUSTOMER" }),
      "Missing RAPT_OPS_R2_ACCESS_KEY_ID");
  });

  it.each([
    "CUSTOMER", `0:${"a".repeat(64)}`, `1:${"A".repeat(64)}`, `1:${"a".repeat(63)}`,
    `1234567890123:${"a".repeat(64)}`, `1:${"a".repeat(64)}\n`, ` 1:${"a".repeat(64)}`,
  ])("takes no anchor like %j", (anchor) => {
    refused(workflow({ RAPT_OPS_LEDGER_ANCHOR: anchor }), "RAPT_OPS_LEDGER_ANCHOR takes SEQ:HASH");
  });

  const WORKFLOW_ONLY = "staging and production run only inside the workflow_dispatch workflow";
  const PREFIX =
    "Set RAPT_STORE_PREFIX to the runtime's prefix, or leave it empty and set RAPT_OPS_PREFIX_IS_ROOT to true";
  const UNSAFE = "Unset --trace-tls, --tls-keylog, --inspect and Node config files: Node would write past this tool";

  it.each<[string, Env, string]>([
    ["from a shell", { GITHUB_ACTIONS: undefined }, WORKFLOW_ONLY],
    ["from a push run", { GITHUB_EVENT_NAME: "push" }, WORKFLOW_ONLY],
    ["with no environment", { RAPT_ENVIRONMENT: undefined }, "RAPT_ENVIRONMENT must be staging, production or local"],
    ["with another environment's bucket", { RAPT_ENVIRONMENT: "production" }, "Environment mismatch for R2_BUCKET_WAL"],
    ["with a key with a space", { RAPT_OPS_R2_ACCESS_KEY_ID: "CUSTOMER 1" }, "Invalid RAPT_OPS_R2_ACCESS_KEY_ID"],
    ["with an unusable endpoint", { WITNESS_B_ENDPOINT: "http://CUSTOMER" }, "Invalid WITNESS_B_ENDPOINT"],
    ["with no prefix setting", { RAPT_STORE_PREFIX: undefined }, PREFIX],
    ["with an empty prefix that was not confirmed", { RAPT_OPS_PREFIX_IS_ROOT: "" }, PREFIX],
    ["with a prefix and the root flag", { RAPT_STORE_PREFIX: "a/" }, PREFIX],
    ["with no checkpoint settings",
      { WAL_CHECKPOINT_LEDGER_ID: "", WAL_CHECKPOINT_PUBLIC_KEY_PEM: "" },
      "Missing WAL_CHECKPOINT_LEDGER_ID and WAL_CHECKPOINT_PUBLIC_KEY_PEM"],
    ["with a payload key", { WAL_AES_GCM_KEY_HEX: "0".repeat(64) },
      "Unset WAL_AES_GCM_KEY_HEX: the CLI takes no payload key in staging or production"],
    ["with a payload key label", { WAL_AES_GCM_KEY_ID: "CUSTOMER" },
      "Unset WAL_AES_GCM_KEY_ID: the CLI takes no payload key in staging or production"],
    ["with historical keys", { WAL_AES_GCM_HISTORICAL_KEYS_JSON: "{}" },
      "Unset WAL_AES_GCM_HISTORICAL_KEYS_JSON: the CLI takes no payload key in staging or production"],
    ["with a signing key", { WAL_CHECKPOINT_PRIVATE_KEY_PEM: "CUSTOMER" },
      "Unset WAL_CHECKPOINT_PRIVATE_KEY_PEM: the CLI takes no signing key"],
    ["with Node's debug output", { NODE_DEBUG: "http" }, "Unset NODE_DEBUG: debug output is not redacted"],
    ["with native debug output", { NODE_DEBUG_NATIVE: "inspector" },
      "Unset NODE_DEBUG_NATIVE: debug output is not redacted"],
    ["with certificates unchecked", { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
      "Unset NODE_TLS_REJECT_UNAUTHORIZED: certificates are checked"],
    ["with Node's handshake trace", { NODE_OPTIONS: "--trace-tls" }, UNSAFE],
    ["with TLS keys written out", { NODE_OPTIONS: "--tls-keylog=keys.txt" }, UNSAFE],
    ["with a debugger", { NODE_OPTIONS: "--inspect-brk" }, UNSAFE],
    ["with a Node config file", { NODE_OPTIONS: "--experimental-config-file=node.json" }, UNSAFE],
    ["with a config file as newer Node names it", { NODE_OPTIONS: "--config-file=node.json" }, UNSAFE],
    ["with the default config file", { NODE_OPTIONS: "--default-config-file" }, UNSAFE],
    ["with an option spelled with quotes and _", { NODE_OPTIONS: '--trace_t"l"s' }, UNSAFE],
  ])("is refused %s", (_name, change, message) => {
    refused(workflow(change), message);
  });

  it.each([
    ["NODE_DEBUG", "http", "Unset NODE_DEBUG: debug output is not redacted"],
    ["NODE_DEBUG_NATIVE", "inspector", "Unset NODE_DEBUG_NATIVE: debug output is not redacted"],
    ["NODE_TLS_REJECT_UNAUTHORIZED", "0", "Unset NODE_TLS_REJECT_UNAUTHORIZED: certificates are checked"],
    ["NODE_OPTIONS", "--trace-tls", UNSAFE],
  ])("also sees %s set for this process", (name, value, message) => {
    vi.stubEnv(name, value);
    try {
      refused(workflow(), message);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("also sees an option given to this process", () => {
    process.execArgv.push("--experimental-default-config-file");
    try {
      refused(workflow(), UNSAFE);
    } finally {
      process.execArgv.pop();
    }
  });
});

describe("the local target", () => {
  it("reaches a local server over plain HTTP, with its own names", async () => {
    const sent: string[] = [];
    const target = readTarget(local(), {
      ...runtime, fetch: async (request) => {
        sent.push(`${request.method} ${new URL(request.url).origin}`);
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      },
    });
    expect(target.anchor).toBeUndefined();
    expect(target.checkpoints.ledgerId).toBe("local-ledger");
    expect(await target.logA.get("log/seq-000000000001.json")).toBeNull();
    expect(sent).toEqual(["GET http://127.0.0.1:59321"]);
    await target.close();
  });

  it("applies the local prefix to what it asks for", async () => {
    const paths: string[] = [];
    const target = readTarget(local({ RAPT_OPS_LOCAL_PREFIX: "a/" }), {
      ...runtime, fetch: async (request) => {
        paths.push(new URL(request.url).pathname);
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      },
    });
    await target.logA.get("k");
    expect(paths).toEqual(["/log-local/a/k"]);
    await target.close();
  });

  it.each([
    "http://localhost:9000", "http://10.0.0.1:9000", "https://example.com", "http://user@127.0.0.1",
    "http://127.0.0.1:99999", "http://127.1", "http://127.0.0.1/path", "nonsense",
  ])("takes only a literal loopback address, not %s", (endpoint) => {
    refused(local({ RAPT_OPS_LOCAL_ENDPOINT: endpoint }),
      "RAPT_OPS_LOCAL_ENDPOINT must be a literal loopback address");
  });

  it("refuses port 443 over plain HTTP, which would reach port 80", () => {
    refused(local({ RAPT_OPS_LOCAL_ENDPOINT: "http://127.0.0.1:443" }),
      "RAPT_OPS_LOCAL_ENDPOINT cannot use port 443 over plain HTTP");
  });

  it.each([
    "CLOUDFLARE_ACCOUNT_ID", "R2_BUCKET_WAL", "WITNESS_B_ENDPOINT", "WITNESS_B_BUCKET", "WITNESS_B_REGION",
    "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "WITNESS_B_ACCESS_KEY_ID", "WITNESS_B_SECRET_ACCESS_KEY",
    "RAPT_OPS_R2_ACCESS_KEY_ID", "RAPT_OPS_R2_SECRET_ACCESS_KEY", "RAPT_OPS_WITNESS_B_ACCESS_KEY_ID",
    "RAPT_OPS_WITNESS_B_SECRET_ACCESS_KEY", "WAL_AES_GCM_KEY_HEX", "WAL_AES_GCM_KEY_ID",
    "WAL_AES_GCM_HISTORICAL_KEYS_JSON", "RAPT_STORE_PREFIX", "RAPT_OPS_PREFIX_IS_ROOT", "RAPT_OPS_LEDGER_ANCHOR",
    "WAL_CHECKPOINT_LEDGER_ID", "WAL_CHECKPOINT_PUBLIC_KEY_PEM", "WAL_CHECKPOINT_PRIVATE_KEY_PEM",
  ])("refuses the live setting %s, empty or not", (name) => {
    for (const value of ["CUSTOMER", ""]) {
      refused(local({ [name]: value }), `Unset ${name}: local mode takes no live setting`);
    }
  });

  const PROXY = "Unset NODE_USE_ENV_PROXY and --use-env-proxy: local mode sends nothing through a proxy";

  it.each<[Env]>([
    [{ NODE_USE_ENV_PROXY: "1" }], [{ NODE_OPTIONS: "--max-old-space-size=64 --use-env-proxy" }],
    [{ NODE_OPTIONS: "--use_env_proxy" }], [{ NODE_OPTIONS: '--use-env-pro"x"y' }],
  ])("refuses to run where Node would use a proxy: %o", (setting) => {
    refused(local(setting), PROXY);
  });

  it("also sees a proxy set for this process", () => {
    for (const [name, value] of [["NODE_USE_ENV_PROXY", "1"], ["NODE_OPTIONS", "--use-env-proxy"]] as const) {
      vi.stubEnv(name, value);
      try {
        refused(local(), PROXY);
      } finally {
        vi.unstubAllEnvs();
      }
    }
    process.execArgv.push("--use-env-proxy");
    try {
      refused(local(), PROXY);
    } finally {
      process.execArgv.pop();
    }
    expect(attempt(local()).refusal).toBeNull();
  });

  it.each<[Env, string]>([
    [{ RAPT_OPS_LOCAL_LOG_BUCKET: "log-production" }, "RAPT_OPS_LOCAL_LOG_BUCKET names a live environment"],
    [{ RAPT_OPS_LOCAL_WITNESS_BUCKET: "staging.history" }, "RAPT_OPS_LOCAL_WITNESS_BUCKET names a live environment"],
    [{ RAPT_OPS_LOCAL_LOG_BUCKET: "log-prd" }, "RAPT_OPS_LOCAL_LOG_BUCKET names a live environment"],
    [{ RAPT_OPS_LOCAL_LOG_BUCKET: "log-live" }, "RAPT_OPS_LOCAL_LOG_BUCKET names a live environment"],
    [{ RAPT_OPS_LOCAL_LOG_BUCKET: "log-stg" }, "RAPT_OPS_LOCAL_LOG_BUCKET names a live environment"],
    [{ RAPT_OPS_LOCAL_LOG_BUCKET: "a/../CUSTOMER" }, "Invalid RAPT_OPS_LOCAL_LOG_BUCKET"],
    [{ RAPT_OPS_LOCAL_PREFIX: "/CUSTOMER" }, "Invalid RAPT_OPS_LOCAL_PREFIX"],
    [{ RAPT_OPS_LOCAL_PREFIX: "a//b" }, "Invalid RAPT_OPS_LOCAL_PREFIX"],
    [{ RAPT_OPS_LOCAL_PREFIX: "../a/" }, "Invalid RAPT_OPS_LOCAL_PREFIX"],
    [{ RAPT_OPS_LOCAL_REGION: "CUSTOMER 1" }, "Invalid RAPT_OPS_LOCAL_REGION"],
    [{ RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY: "CUSTOMER 1" }, "Invalid RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY"],
    [{ RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID: undefined }, "Missing RAPT_OPS_LOCAL_WITNESS_ACCESS_KEY_ID"],
    [{ RAPT_OPS_LOCAL_WAL_CHECKPOINT_LEDGER_ID: undefined }, "Missing RAPT_OPS_LOCAL_WAL_CHECKPOINT_LEDGER_ID"],
    [{ RAPT_OPS_LOCAL_WAL_CHECKPOINT_PUBLIC_KEY_PEM: "" }, "Missing RAPT_OPS_LOCAL_WAL_CHECKPOINT_PUBLIC_KEY_PEM"],
    [{ RAPT_OPS_LOCAL_WAL_CHECKPOINT_PUBLIC_KEY_PEM: "CUSTOMER" },
      "Invalid RAPT_OPS_LOCAL_WAL_CHECKPOINT_PUBLIC_KEY_PEM"],
  ])("is refused with %o", (change, message) => {
    refused(local(change), message);
  });
});
