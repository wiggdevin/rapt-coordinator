/** The verdict, output and budget rules, each with the case that would break it. */
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { inspect, LIMITS, run, type CommandName, type Limits, type Stores } from "../../src/cli/index.js";
import { NOT_CLEARANCE } from "../../src/cli/report.js";
import { timestamp } from "../../src/cli/safe.js";
import { readTarget } from "../../src/cli/settings.js";
import { SHAPES } from "../../src/cli/shapes.js";
import { entryKey } from "../../src/ledger/protocol.js";
import {
  decisionKey, sha256Hex, StorageUnavailableError, TwoPhaseLedger, type ConditionalObjectStore, type WitnessStore,
} from "../../src/ledger/wal.js";
import { runtime } from "../storage/fakes.js";
import {
  codes, healthy, lease, localServer, minutesAgo, pointer, RECONCILE, SHELL, unknownCodes, workflow, world,
  type World,
} from "./helpers.js";

const COMMANDS: CommandName[] = [
  "ledger head", "ledger verify", "ledger proposals", "ledger pending", "ledger checkpoint", "lease show",
  "freeze explain",
];

const restrict = (w: World, n: number) => w.ledger.recordRestriction({
  epoch: 1, op_id: `withdraw-${n}`, op_type: "WITHDRAW_COPY", payload: { copy_id: `copy-${n}` },
});

/** Log A with chosen reads or listings preceded or replaced. */
function hooked(w: World, hooks: {
  get?: (key: string) => Promise<string | null | void> | string | null | void;
  list?: (prefix: string, keys: string[]) => Promise<string[]> | string[];
}): ConditionalObjectStore {
  const { logA } = w.open();
  return {
    get: async (key) => {
      const body = await hooks.get?.(key);
      const stored = await logA.get(key);
      return body === undefined || !stored ? stored : body === null ? null : { ...stored, body };
    },
    list: async (prefix) => {
      const keys = await logA.list(prefix);
      return hooks.list ? hooks.list(prefix, keys) : keys;
    },
    putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
    putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
    deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
  };
}

/** publish-2: proposed at seq 4. */
async function proposed() {
  const w = await healthy();
  await w.ledger.proposeGrant(pointer(2));
  return w;
}

const commitMutex = (w: World) => w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "COMMIT", ref_seq: 4 });
const takeover = (op_id: string) => lease({}, { action: "ROLLBACK", op_id });

describe("a COMMIT seen once stays in the verdict", () => {
  it.each([["no lease", null], ["a takeover of that operation", takeover("rb-op-publish-2")]])(
    "when its decision object is gone at the second look, with %s", async (_name, held) => {
      const w = await proposed();
      await commitMutex(w);
      if (held) w.set(SHELL, held);
      let done = false;
      // While the first look waits for the COMMIT's entry.
      const sleep = async () => {
        if (done) return;
        done = true;
        w.fake.r2.delete(decisionKey("publish-2"));
        await restrict(w, 2);
      };
      const report = await w.run("freeze explain", {}, { sleep });
      expect(done).toBe(true);
      expect(["unclear", "ledger_fail_closed"]).toContain(report.data.verdict);
      expect(report.data.next).toBeUndefined();
      expect(codes(report)).toContain("decision_changed");
      expect(report.summary.join("\n")).toMatch(/COMMIT (is recorded|may be waiting)/);
      if (held) expect(report.data.original_operation).toMatchObject({ commit_recorded: true });
    });
});

/** The witness takes no write while publish-2's COMMIT is appended, so it is in the log and not witnessed. */
async function unwitnessedCommit(w: World) {
  const { logA, witnessB, cipher } = w.open();
  const refuse = async () => {
    throw new StorageUnavailableError("Witness B unreachable");
  };
  const silent: WitnessStore = {
    getHead: () => witnessB.getHead(), getHistory: () => witnessB.getHistory(), commitHead: refuse, commitBatch: refuse,
  };
  const writer = new TwoPhaseLedger(logA, silent, { cipher, now: runtime.now });
  await writer.commitGrant({ epoch: 1, op_id: "publish-2", ref_seq: 4 }).catch(() => {});
  expect(w.fake.r2.has(entryKey(5))).toBe(true);
}

describe("a COMMIT read while a decision waits for its entry", () => {
  /** An orphaned ABORT of another operation makes the walk list the log a second time. */
  async function waiting() {
    const w = await proposed();
    await w.ledger.writeAtomicDecision({ op_id: "other", decision: "ABORT", ref_intent_id: "intent-1" });
    return w;
  }

  it.each([["no lease", null], ["a takeover of that operation", takeover("rb-op-publish-2")]])(
    "stays in the verdict when it is gone at the next look, with %s", async (_name, held) => {
      const w = await waiting();
      if (held) w.set(SHELL, held);
      let waits = 0;
      const sleep = async () => {
        if (++waits === 1) await unwitnessedCommit(w);
        if (waits !== 2) return;
        w.fake.r2.delete(entryKey(5));
        w.fake.r2.delete(decisionKey("publish-2"));
      };
      const report = await w.run("freeze explain", {}, { sleep });
      expect(waits).toBeGreaterThan(1);
      expect(codes(report)).toContain("log_entry_changed");
      expect(report.data.verdict).toBe("ledger_fail_closed");
      expect(report.data.next).toBeUndefined();
      expect(report.summary.join("\n")).toMatch(/COMMIT (is recorded|may be waiting)/);
    });

  it.each(["first", "second"])("is still warned of when the %s listing of the log then fails", async (which) => {
    const w = await proposed();
    await commitMutex(w);
    let listings = 0;
    const logA = hooked(w, {
      list: (prefix, keys) => {
        if (prefix === "log/seq-" && ++listings === (which === "first" ? 1 : 2)) {
          throw new StorageUnavailableError("S3 unavailable");
        }
        return keys;
      },
    });
    const report = await w.run("freeze explain", {}, { logA });
    expect(report.data.verdict).toBe("check_failed");
    expect(report.summary.join("\n")).toContain("A COMMIT may be waiting");
  });
});

describe("replay and freeze explain agree", () => {
  it.each([["no lease", null], ["an unrelated takeover", takeover("rb-op-publish-9")]])(
    "about a COMMIT sealed after the walk, with %s", async (_name, held) => {
      const w = await proposed();
      if (held) w.set(SHELL, held);
      let listings = 0;
      // The walk lists the decisions first. The replay lists them again.
      const logA = hooked(w, {
        list: async (prefix, keys) => {
          if (prefix !== "decisions/" || ++listings !== 2) return keys;
          await commitMutex(w);
          return [...keys, decisionKey("publish-2")];
        },
      });
      const report = await w.run("freeze explain", { replay: true }, { logA });
      expect(report.data.replay).toMatchObject({ pending_commits: 1 });
      expect(["check_console", "no_lease", "wait"]).not.toContain(report.data.verdict);
      expect(report.data.next).toBeUndefined();
      expect(codes(report)).toContain("commit_pending");
      expect(report.summary.join("\n")).toMatch(/A COMMIT (is waiting|may be waiting)/);
      expect(report.exit_code).toBe(1);
      listings = 0;
      w.fake.r2.delete(decisionKey("publish-2"));
      const verified = await w.run("ledger verify", { replay: true }, { logA });
      expect(codes(verified)).toContain("commit_pending");
      expect(verified.exit_code).toBe(1);
    });
});

describe("a lease that changed hands more than once", () => {
  it("has every operation between it and the first one checked", async () => {
    const w = await healthy();
    // An operation may have been named this way to begin with.
    await w.ledger.proposeGrant(pointer(2, { op: "rb-op-name" }));
    await w.ledger.commitGrant({ epoch: 1, op_id: "rb-op-name", ref_seq: 4 });
    w.set(SHELL, takeover("rb-op-rb-op-name"));
    const report = await w.run("freeze explain");
    expect(report.data).toMatchObject({
      verdict: "commit_requires_primary_confirmation",
      operation: { commit_recorded: false },
      original_operation: { commit_recorded: false, proposal_seq: null },
      earlier_takeovers: { total: 1, rows: [{ commit_recorded: true, proposal_seq: 4, decision_seq: 5 }] },
    });
    expect(report.data.next).toBeUndefined();
  });

  it.each(["rb-op-", "rb-op-rb-op-"])("refuses the bare prefix %s", async (op) => {
    const w = await healthy();
    w.set(SHELL, takeover(op));
    const before = w.fake.requests.length;
    const report = await w.run("freeze explain");
    expect(report.data.verdict).toBe("malformed_lease");
    expect(report.data.next).toBeUndefined();
    expect(report.data.operation).toBeUndefined();
    const asked = w.fake.requests.slice(before).map(({ key }) => key);
    expect(asked).not.toContain("decisions/.json");
  });

  it("gives up on a chain too long to follow", async () => {
    const w = await healthy();
    w.set(SHELL, takeover(`${"rb-op-".repeat(40)}publish-9`));
    const report = await w.run("freeze explain");
    expect(report.data.verdict).toBe("unclear");
    expect(report.data.next).toBeUndefined();
  });
});

describe("after a refused or failed step", () => {
  it.each([["no lease", null], ["a stale lease", lease()]])(
    "gives a failure verdict when a write was refused, with %s", async (_name, held) => {
      const w = await healthy();
      if (held) w.set(SHELL, held);
      const report = await w.run("freeze explain", {}, { refused: () => 1 });
      expect(unknownCodes(report)).toEqual(["write_refused"]);
      expect(report.data.verdict).toBe("check_failed");
      expect(report.data.next).toBeUndefined();
      expect(report.data.look_for).toBeUndefined();
      expect(report.status).not.toBe("ok");
    });
});

describe("a range", () => {
  it("is not repeated when nothing in it was checked", async () => {
    const w = await healthy();
    w.set("log/seq-004155550199.json", "{}");
    const report = await w.run("ledger verify", { from: 4155550100, to: 4155550150 });
    expect(report.data).toMatchObject({ range: null, checked: 0, length: 3 });
    expect(JSON.stringify(report)).not.toMatch(/41555501/);
  });
});

describe("what a report can hold", () => {
  const text = "FREE_TEXT";

  it.each([
    ["an environment", (s: Stores) => inspect("ledger head", s, {}, text)],
    ["a command", (s: Stores) => inspect(text as CommandName, s)],
    ["a range bound", (s: Stores) => inspect("ledger verify", s, { from: "00001" as never })],
    ["an expectation", (s: Stores) => inspect("ledger head", s, { expect: { seq: 1, hash: text } })],
  ])("does not take %s from its caller as it came", async (_name, call) => {
    const w = await healthy();
    const report = await call(w.open());
    expect(report).toMatchObject({ status: "usage", exit_code: 64, command: null, environment: null });
    expect(JSON.stringify(report)).not.toMatch(/FREE_TEXT|00001/);
  });

  it("does not take a witness record or a limit's name from its stores as it came", async () => {
    const w = await healthy();
    const { witnessB } = w.open();
    const chosen: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => (await witnessB.getHistory()).map((head) => ({ ...head, epoch: text as never })),
    };
    const report = await w.run("ledger head", {}, { witnessB: chosen, exhausted: () => text as never });
    expect(codes(report)).toContain("witness_invalid_record");
    expect(unknownCodes(report)).toContain("read_budget_limit");
    expect(report.data.witness).toBeNull();
    expect(JSON.stringify(report)).not.toContain(text);
  });

  it("leaves out numbers that a key or an object chose", async () => {
    const w = await healthy();
    w.set("log/seq-004155550195.json", "{}");
    w.set(`checkpoints/0000004155550196-${"0".repeat(64)}.json`, "{}");
    w.set(decisionKey("chosen"), JSON.stringify({
      op_id: "chosen", decision: "ABORT", ref_seq: 4155550197, decided_at: minutesAgo(0),
    }));
    w.set(SHELL, lease({ lease_generation: 4155550199 }, { expected_epoch: 4155550198 }));
    for (const command of COMMANDS) {
      const report = await w.run(command);
      expect(JSON.stringify(report), command).not.toMatch(/415555019\d/);
      expect(unknownCodes(report), command).not.toContain("report_withheld");
    }
  });

  it("has exactly these fields", async () => {
    const w = await healthy();
    w.set(SHELL, lease());
    const data = {
      "ledger head": ["agreement", "behind", "log", "record", "witness"],
      "ledger verify": ["checked", "length", "range", "witnessed"],
      "ledger proposals": ["open_proposals"],
      "ledger pending": ["markers", "orphaned_decisions", "unwitnessed"],
      "ledger checkpoint": ["baselines", "bundles", "latest_baseline"],
      "lease show": ["reconcile_lock", "shell_lease"],
      "freeze explain": [
        "ledger_epoch", "look_for", "next", "operation", "reconcile_lock", "shell_lease", "verdict",
      ],
    };
    const envelope = [
      "command", "data", "environment", "exit_code", "findings", "status", "summary", "tool", "unchecked", "unknowns",
    ];
    for (const command of COMMANDS) {
      const report = await w.run(command);
      expect(Object.keys(report).sort(), command).toEqual(envelope);
      expect(Object.keys(report.data).sort(), command).toEqual(data[command]);
      expect(SHAPES[command].safeParse({ ...report.data, extra: 1 }).success, command).toBe(false);
    }
    const usage = await inspect("ledger head", w.open(), {}, text);
    expect(Object.keys(usage).sort()).toEqual(envelope);
    expect(usage.data).toEqual({});
  });

  it("always says that it clears nobody to write", async () => {
    const w = await healthy();
    const env = workflow(w);
    for (const command of COMMANDS) {
      const report = await run(command.split(" "), env, { ...runtime, fetch: w.fake.fetch });
      expect(report.status, command).toBe("ok");
      expect(report.summary[1], command).toBe(NOT_CLEARANCE);
    }
    expect((await run(["CUSTOMER"], env)).summary[1]).toBe(NOT_CLEARANCE);
    expect((await run(["ledger", "head"], {})).summary[1]).toBe(NOT_CLEARANCE);
  });

  it("prints a time only from 2000 up to 2100", () => {
    expect(timestamp("1999-12-31T23:59:59.999Z")).toBeNull();
    expect(timestamp("2000-01-01T00:00:00.000Z")).not.toBeNull();
    expect(timestamp("2099-12-31T23:59:59.999Z")).not.toBeNull();
    expect(timestamp("2100-01-01T00:00:00.000Z")).toBeNull();
  });

  it.each(["1970-01-01T00:00:00.000Z", "2500-01-01T00:00:00.000Z"])(
    "gives no age and no wait for a lease taken %s", async (acquired_at) => {
      const w = await healthy();
      w.set(SHELL, lease({ acquired_at }));
      const shown = await w.run("lease show");
      expect(shown.data.shell_lease).toMatchObject({ acquired_at: null, age_seconds: null });
      expect(shown.summary.join("\n")).not.toContain("null");
      const report = await w.run("freeze explain");
      expect(report.data.verdict).toBe("unclear");
      expect(report.data.next).toBeUndefined();
    });
});

describe("the library's own entry for tests", () => {
  it("does not run for production", async () => {
    const w = await healthy();
    const report = await inspect("ledger verify", w.open(), {}, "production");
    expect(report).toMatchObject({ status: "usage", exit_code: 64, data: {} });
  });

  it("does not replay a staging ledger", async () => {
    const w = await healthy();
    const report = await inspect("ledger verify", w.open(), { replay: true }, "staging");
    expect(report).toMatchObject({ status: "usage", exit_code: 64 });
  });

  it("is not what refuses a live replay through run", async () => {
    const w = await healthy();
    expect(() => readTarget(workflow(w), { replay: true }, { ...runtime, fetch: w.fake.fetch }))
      .toThrow("--replay runs only against a local store: live replay is off");
  });
});

/** Runs a command against the fake stores through `run`, with the answer to each request under control. */
async function live(
  w: World, line: string, answer: (request: Request, n: number) => Promise<Response>, limits: Partial<Limits> = {},
  now = runtime.now, sleep: (ms: number) => Promise<void> = runtime.sleep,
) {
  let sent = 0;
  const report = await run(line.split(" "), workflow(w), {
    ...runtime, now, sleep, fetch: (request) => answer(request, ++sent),
  }, { ...LIMITS, ...limits });
  return { report, sent: () => sent };
}

/** The same response, with its body arriving after a wait. `closed` is told when it is done with. */
async function slowBody(response: Response, ms: number, closed: () => void = () => {}) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  let done = false;
  const finish = () => {
    if (!done) closed();
    done = true;
  };
  return new Response(new ReadableStream({
    async pull(controller) {
      await delay(ms);
      if (done) return;
      controller.enqueue(bytes);
      controller.close();
      finish();
    },
    cancel: finish,
  }, { highWaterMark: 0 }), { status: response.status, headers: response.headers });
}

describe("one deadline for the whole run", () => {
  async function requestsOf(w: World, line: string) {
    return (await live(w, line, (request) => w.fake.fetch(request))).sent();
  }

  it.each([
    ["answers", async (w: World, request: Request) => (await delay(600), w.fake.fetch(request))],
    ["sends its body", async (w: World, request: Request) => slowBody(await w.fake.fetch(request), 600)],
  ])("covers a last request that is slow in how it %s", async (_name, slow) => {
    const w = await healthy();
    const last = await requestsOf(w, "lease show");
    const started = Date.now();
    const { report } = await live(w, "lease show",
      (request, n) => (n === last ? slow(w, request) : w.fake.fetch(request)), { milliseconds: 200 });
    expect(Date.now() - started).toBeLessThan(550);
    expect(unknownCodes(report)).toContain("read_budget_time");
    expect(report.status).not.toBe("ok");
  });

  it("is checked when the last answer arrives", async () => {
    const w = await healthy();
    const last = await requestsOf(w, "lease show");
    let time = runtime.now().getTime();
    const { report } = await live(w, "lease show", async (request, n) => {
      if (n === last) time += LIMITS.milliseconds + 1;
      return w.fake.fetch(request);
    }, {}, () => new Date(time));
    expect(unknownCodes(report)).toContain("read_budget_time");
    expect(report.status).toBe("unknown");
  });

  it("includes the wait for a write in progress", async () => {
    const w = await healthy();
    w.outage(true);
    await restrict(w, 2);
    w.outage(false);
    const started = Date.now();
    const { report } = await live(w, "ledger head", (request) => w.fake.fetch(request), { milliseconds: 200 },
      runtime.now, (ms) => delay(ms));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(unknownCodes(report)).toContain("read_budget_time");
  });
});

describe("requests in flight", () => {
  /** Counts the bodies that are open, from the answer until it is read or dropped. */
  function counting(w: World, ms: (request: Request) => number, refuse: (request: Request) => boolean = () => false) {
    const seen = { open: 0, most: 0 };
    const answer = async (request: Request) => {
      if (refuse(request)) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      const response = await w.fake.fetch(request);
      seen.most = Math.max(seen.most, ++seen.open);
      return slowBody(response, ms(request), () => seen.open--);
    };
    return { seen, answer };
  }

  it.each([1, 2])("stay at %i until their bodies are read", async (concurrent) => {
    const w = world();
    for (let i = 1; i <= 12; i++) await restrict(w, i);
    const { seen, answer } = counting(w, () => 3);
    const { report } = await live(w, "ledger verify", answer, { concurrent });
    expect(report.status).toBe("ok");
    expect(seen.most).toBe(concurrent);
    expect(seen.open).toBe(0);
  });

  it("have all ended when the report is made, also when one is refused", async () => {
    const w = world();
    for (let i = 1; i <= 35; i++) await restrict(w, i);
    let refused = false;
    const witness = (request: Request) => new URL(request.url).hostname === "witness.invalid";
    const { seen, answer } = counting(w, (request) => (witness(request) ? 40 : 5), (request) => {
      if (refused || !witness(request) || !new URL(request.url).searchParams.has("versionId")) return false;
      return (refused = true);
    });
    const { report, sent } = await live(w, "ledger verify", answer);
    expect(refused).toBe(true);
    expect(unknownCodes(report)).toContain("storage_auth_refused");
    const after = sent();
    expect(seen.open).toBe(0);
    await delay(150);
    expect(sent()).toBe(after);
    expect(seen.open).toBe(0);
  });
});

describe("limits at their edge", () => {
  it("allows exactly the bytes a run needs and not one fewer", async () => {
    const w = await healthy();
    let total = 0;
    await live(w, "ledger verify", async (request) => {
      const response = await w.fake.fetch(request);
      total += (await response.clone().arrayBuffer()).byteLength;
      return response;
    });
    const fetch = (request: Request) => w.fake.fetch(request);
    expect((await live(w, "ledger verify", fetch, { bytes: total })).report.status).toBe("ok");
    expect(unknownCodes((await live(w, "ledger verify", fetch, { bytes: total - 1 })).report))
      .toContain("read_budget_bytes");
  });

  it("counts every page of the witness's versions", async () => {
    const w = await healthy();
    w.fake.pageSize = 1;
    const pages: string[] = [];
    const { report } = await live(w, "ledger head", (request) => {
      const query = new URL(request.url).searchParams;
      if (query.has("versions") || query.has("list-type")) pages.push(query.has("versions") ? "versions" : "list");
      return w.fake.fetch(request);
    }, { pages: 1 });
    expect(pages).toEqual(["versions"]);
    expect(unknownCodes(report)).toContain("read_budget_pages");
  });
});

describe("smaller rules", () => {
  it.each([
    "ledger verify --from 1 --from 2", "ledger verify --to 2 --to 3", "ledger verify --replay --replay",
    `ledger head --expect 1:${"a".repeat(64)} --expect 1:${"b".repeat(64)}`,
    `ledger head --expect 1:${"A".repeat(64)}`, `ledger head --expect 1000000000000:${"a".repeat(64)}`,
  ])("refuses %s before any request", async (line) => {
    const w = await healthy();
    const local = localServer(w);
    const report = await run(line.split(" "), local.env, { ...runtime, fetch: local.fetch });
    expect(report.exit_code).toBe(64);
    expect(local.seen).toEqual([]);
  });

  it.each([
    ["RAPT_OPS_LOCAL_ENDPOINT", "http://127.0.0.1:9000/sub"], ["RAPT_OPS_LOCAL_ENDPOINT", "http://127.0.0.1:9000?a=1"],
    ["RAPT_OPS_LOCAL_ENDPOINT", "http://127.0.0.1:9000#x"], ["RAPT_OPS_LOCAL_ENDPOINT", "http://127.1:9000"],
    ["RAPT_OPS_LOCAL_ENDPOINT", "http://127.0.1:9000"], ["RAPT_OPS_LOCAL_ENDPOINT", "http://2130706433:9000"],
    ["RAPT_OPS_LOCAL_ENDPOINT", "http://0x7f000001:9000"],
    ["RAPT_OPS_LOCAL_ENDPOINT", "http://[0:0:0:0:0:0:0:1]:9000"], ["RAPT_OPS_LOCAL_ENDPOINT", "http://127.0.0.1:443"],
    ["RAPT_OPS_LOCAL_PREFIX", "/bad/"], ["RAPT_OPS_LOCAL_PREFIX", "a//b/"], ["RAPT_OPS_LOCAL_PREFIX", "a b/"],
    ["RAPT_OPS_LOCAL_LOG_BUCKET", "log-production"], ["RAPT_OPS_LOCAL_LOG_BUCKET", "log-staging"],
    ["RAPT_OPS_LOCAL_LOG_BUCKET", "LOG-LOCAL"], ["RAPT_OPS_LOCAL_WITNESS_BUCKET", "history/local"],
    ["RAPT_OPS_LOCAL_REGION", "us east 1"], ["RAPT_OPS_LOCAL_LOG_ACCESS_KEY_ID", "k1 k2"],
    ["RAPT_OPS_LOCAL_LOG_SECRET_ACCESS_KEY", "s1\ns2"],
  ])("refuses a local %s of %j", async (name, value) => {
    const w = await healthy();
    const local = localServer(w);
    const report = await run(["ledger", "head"], { ...local.env, [name]: value }, { ...runtime, fetch: local.fetch });
    expect(report.exit_code).toBe(64);
    expect(local.seen).toEqual([]);
  });

  it.each([["WAL_AES_GCM_KEY_ID", "   "], ["R2_BUCKET_WAL", ""]])(
    "refuses a local run where %s is merely present", async (name, value) => {
      const w = await healthy();
      const local = localServer(w);
      const report = await run(["ledger", "head"], { ...local.env, [name]: value },
        { ...runtime, fetch: local.fetch });
      expect(report.summary).toContain(`Unset ${name}: local mode takes no live setting`);
      expect(local.seen).toEqual([]);
    });

  it("refuses a proxy that was set for this process", async () => {
    const w = await healthy();
    const local = localServer(w);
    const attempt = async () => run(["ledger", "head"], local.env, { ...runtime, fetch: local.fetch });
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    try {
      expect((await attempt()).exit_code).toBe(64);
    } finally {
      vi.unstubAllEnvs();
    }
    process.execArgv.push("--use-env-proxy");
    try {
      expect((await attempt()).exit_code).toBe(64);
    } finally {
      process.execArgv.pop();
    }
    expect(local.seen).toEqual([]);
    expect((await attempt()).status).toBe("ok");
  });

  it("compares the witness record that --expect names", async () => {
    const w = await healthy();
    const { witnessB } = w.open();
    const other: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => (await witnessB.getHistory())
        .map((head) => (head.seq === 2 ? { ...head, head_hash: sha256Hex("other") } : head)),
    };
    const hash = w.read(entryKey(2)).entry_hash as string;
    const report = await w.run("ledger head", { expect: { seq: 2, hash } }, { witnessB: other });
    expect(codes(report)).toContain("expect_failed");
  });

  it("checks entry 1 for any range", async () => {
    const w = await healthy();
    w.set(entryKey(1), "{}");
    const report = await w.run("ledger verify", { from: 3, to: 3 });
    expect(report.findings.rows).toContainEqual({ code: "log_invalid_entry", seq: 1 });
    expect(report.exit_code).toBe(1);
  });

  it("notices a reconcile lock that appears during the run", async () => {
    const w = await healthy();
    let reads = 0;
    const logA = hooked(w, {
      get: (key) => {
        if (key !== RECONCILE || ++reads !== 2) return;
        w.set(RECONCILE, JSON.stringify({ state: "released", generation: 4, nonce: "n" }));
      },
    });
    const report = await w.run("freeze explain", {}, { logA });
    expect(report.data.verdict).toBe("unclear");
  });

  it("notices an entry that a second listing no longer holds", async () => {
    const w = await proposed();
    await w.ledger.writeAtomicDecision({ op_id: "publish-2", decision: "ABORT", ref_seq: 4 });
    let listings = 0;
    const logA = hooked(w, {
      list: (prefix, keys) => (prefix === "log/seq-" && ++listings === 2 ? keys.slice(0, -1) : keys),
    });
    const report = await w.run("ledger pending", {}, { logA });
    expect(codes(report)).toContain("log_entry_changed");
    expect(report.status).not.toBe("ok");
  });

  it("does not offer to take over a reconcile lock that cannot be taken", async () => {
    const w = await healthy();
    w.set(RECONCILE, JSON.stringify({
      holder_id: "reconciler", expires_at: minutesAgo(1), generation: Number.MAX_SAFE_INTEGER, nonce: "n",
    }));
    const report = await w.run("lease show");
    expect(codes(report)).toEqual(["reconcile_lock_malformed"]);
    expect(report.summary.join("\n")).not.toContain("takes it over");
  });

  it("does not call a list complete beside a decision object it cannot use", async () => {
    const w = await healthy();
    w.set(decisionKey("broken"), "{}");
    const report = await w.run("ledger pending");
    expect(codes(report)).toContain("decision_invalid");
    expect(report.data.orphaned_decisions).toBeNull();
  });

  it("does not count a bundle as consistent when its proposal failed a check", async () => {
    const w = await healthy();
    await w.ledger.writeBaselineCheckpoint(1, "baseline-1");
    const { witnessB } = w.open();
    const other: WitnessStore = {
      getHead: () => witnessB.getHead(),
      commitHead: (head) => witnessB.commitHead(head),
      getHistory: async () => (await witnessB.getHistory())
        .map((head) => (head.seq === 4 ? { ...head, head_hash: sha256Hex("other") } : head)),
    };
    const report = await w.run("ledger checkpoint", {}, { witnessB: other });
    expect(codes(report)).toContain("witness_mismatch");
    expect(report.data).toMatchObject({ latest_baseline: null, baselines: null, bundles: { inconsistent: null } });
  });

  it("finds an entry 1 that is not text without walking the ledger", async () => {
    const w = await healthy();
    const { logA } = w.open();
    const store: ConditionalObjectStore = {
      get: async (key) => {
        const stored = await logA.get(key);
        return key === entryKey(1) && stored ? { ...stored, body: null as never } : stored;
      },
      list: (prefix) => logA.list(prefix),
      putIfAbsent: (key, body) => logA.putIfAbsent(key, body),
      putIfMatch: (key, body, etag) => logA.putIfMatch(key, body, etag),
      deleteIfMatch: (key, etag) => logA.deleteIfMatch(key, etag),
    };
    const report = await w.run("lease show", {}, { logA: store });
    expect(report.findings.rows).toEqual([{ code: "log_invalid_entry", seq: 1 }]);
  });

  it("counts only marker objects", async () => {
    const w = await healthy();
    w.set("pending/publish-1.json", "{}");
    w.set("pending/publish-1.tmp", "{}");
    const report = await w.run("ledger pending");
    expect(report.data.markers).toEqual({ total: 2, with_sequenced_decision: 1 });
  });
});
