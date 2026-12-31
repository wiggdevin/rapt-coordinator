/** What a report may hold, and what happens to anything else that reaches it. */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Collector, NOT_CLEARANCE, ROW_LIMIT, type Report } from "../../src/cli/report.js";
import { bounded, MAX_COUNTER, timestamp } from "../../src/cli/safe.js";

const MARKER = "CUSTOMER-marker";
const SHAPE = z.object({ count: z.number().int(), rows: z.array(z.object({ seq: z.number() }).strict()) }).strict();

/** Every key path in a value, so that a key nobody listed shows up whatever the code's own shape says. */
function paths(value: unknown, at = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => paths(item, `${at}[]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => [`${at}.${key}`, ...paths(item, `${at}.${key}`)]);
}

const ENVELOPE = [
  ".tool", ".command", ".environment", ".status", ".exit_code", ".data", ".findings", ".findings.total",
  ".findings.rows", ".unknowns", ".unknowns.total", ".unknowns.rows", ".unchecked", ".summary",
];
const ROWS = [
  ".findings.rows[].code", ".findings.rows[].seq", ".findings.rows[].count", ".unknowns.rows[].code", ".unknowns.rows[].seq",
];

function keys(report: Report) {
  return [...new Set(paths(report))].sort();
}

/** A report that nothing from the run got into, apart from the fixed words of its rows. */
function expectWithheld(report: Report, status: "unknown" | "finding" = "unknown") {
  expect(report.status).toBe(status);
  expect(report.exit_code).toBe(status === "finding" ? 1 : 2);
  expect(report.data).toEqual({});
  expect(report.unknowns.rows.map(({ code }) => code)).toContain("report_withheld");
  expect(JSON.stringify(report)).not.toContain(MARKER);
  expect(keys(report).filter((path) => !ENVELOPE.includes(path) && !ROWS.includes(path))).toEqual([]);
}

function filled() {
  const out = new Collector();
  out.data.count = 2;
  out.data.rows = [{ seq: 1 }, { seq: 2 }];
  out.say("A fixed line.");
  return out;
}

describe("a report", () => {
  it("has exactly these keys when all is well", () => {
    const report = filled().report("ledger head", "staging", { shape: SHAPE });
    expect(keys(report)).toEqual([...ENVELOPE, ".data.count", ".data.rows", ".data.rows[].seq"].sort());
    expect(report).toMatchObject({
      tool: "rapt-ops", command: "ledger head", environment: "staging", status: "ok", exit_code: 0,
      data: { count: 2, rows: [{ seq: 1 }, { seq: 2 }] },
      summary: ["rapt-ops ledger head (staging): ok", NOT_CLEARANCE, "A fixed line."],
    });
  });

  it("has exactly these keys when something is wrong", () => {
    const out = new Collector();
    out.finding("log_gap", 4, 2);
    out.unknown("storage_unavailable", 5);
    out.unchecked.add("everything else");
    const report = out.report(null, "production");
    expect(keys(report)).toEqual([...ENVELOPE, ...ROWS].sort());
    expect(report).toMatchObject({ status: "finding", exit_code: 1, unchecked: ["everything else"] });
    expect(report.summary.slice(2)).toEqual(["FINDING log_gap at seq 4 (2)", "UNKNOWN storage_unavailable at seq 5"]);
  });

  it("is unknown with an unknown alone, and says usage only where no finding was made", () => {
    const out = new Collector();
    out.unknown("no_ledger");
    expect(out.report(null, null)).toMatchObject({ status: "unknown", exit_code: 2 });
    expect(new Collector().report(null, null, { forced: "usage" })).toMatchObject({ status: "usage", exit_code: 64 });
    out.finding("log_gap");
    expect(out.report(null, null, { forced: "usage" })).toMatchObject({ status: "finding", exit_code: 1 });
  });

  it("stops every list at the row limit and gives the total", () => {
    const out = new Collector();
    for (let seq = 1; seq <= ROW_LIMIT + 3; seq++) {
      out.finding("log_gap", seq);
      out.unknown("unreadable", seq);
    }
    const report = out.report(null, null);
    for (const list of [report.findings, report.unknowns]) {
      expect(list.total).toBe(ROW_LIMIT + 3);
      expect(list.rows).toHaveLength(ROW_LIMIT);
    }
    expect(report.summary).toContain(`FINDING and ${ROW_LIMIT + 3 - 10} more`);
  });

  it("is a copy: a later change to what was collected does not reach it", () => {
    const out = filled();
    out.finding("log_gap", 1);
    const report = out.report("ledger head", "local", { shape: SHAPE });
    (out.data.rows as { seq: number }[])[0]!.seq = 99;
    out.findings[0]!.seq = 99;
    expect(report.data.rows).toEqual([{ seq: 1 }, { seq: 2 }]);
    expect(report.findings.rows).toEqual([{ code: "log_gap", seq: 1 }]);
  });

  it("leaves out a number outside what is printed, and keeps the code", () => {
    const out = new Collector();
    out.finding("log_gap", MAX_COUNTER + 1, -1);
    out.unknown("unreadable", 1.5);
    const report = out.report(null, null);
    expect(report.findings.rows).toEqual([{ code: "log_gap" }]);
    expect(report.unknowns.rows).toEqual([{ code: "unreadable" }]);
  });
});

const thrower = () => {
  throw new Error(`connect failed: ${MARKER}`);
};

describe("what is not in shape", () => {
  it.each<[string, (data: Record<string, unknown>) => void]>([
    ["a key nobody named", (data) => void (data[MARKER] = 1)],
    ["a key inside a row", (data) => void (data.rows = [{ seq: 1, holder: MARKER }])],
    ["a string where a number goes", (data) => void (data.count = MARKER)],
  ])("is withheld from data: %s", (_name, spoil) => {
    const out = filled();
    out.say(`a line built from ${MARKER}`);
    spoil(out.data);
    expectWithheld(out.report("ledger head", "staging", { shape: SHAPE }));
  });

  it("is withheld together with what may have been built from it", () => {
    const out = filled();
    out.say(`a line built from ${MARKER}`);
    out.unchecked.add(`object ${MARKER}`);
    out.data[MARKER] = 1;
    const report = out.report("ledger head", "staging", { shape: SHAPE });
    expectWithheld(report);
    expect(report).toMatchObject({ command: "ledger head", unchecked: ["what was read"] });
    expect(report.summary.join("\n")).toContain("is withheld");
    // The collector itself is left as it was.
    expect(out.report("ledger head", "staging", { shape: SHAPE })).toEqual(report);
  });

  it("keeps the unknowns beside the one that says it was withheld", () => {
    const out = new Collector();
    out.unknown("unreadable", 2);
    const report = out.report(`ledger head ${MARKER}`, "staging");
    expectWithheld(report);
    expect(report.command).toBeNull();
    expect(report.unknowns.rows).toEqual([{ code: "unreadable", seq: 2 }, { code: "report_withheld" }]);
    expect(report.summary.join("\n")).toContain("is withheld");
  });

  it.each<[string, (data: Record<string, unknown>) => void]>([
    ["a getter that throws", (data) => void Object.defineProperty(data, "count", { get: thrower })],
    ["a getter that throws inside a row", (data) => {
      data.rows = [Object.defineProperty({}, "seq", { get: thrower, enumerable: true })];
    }],
    ["a promise look-alike", (data) => void (data.count = Object.defineProperty({}, "then", { get: thrower }))],
    ["a proxy that was revoked", (data) => {
      const { proxy, revoke } = Proxy.revocable([], {});
      revoke();
      data.rows = proxy;
    }],
    ["a key that cannot be removed", (data) => void Object.defineProperty(data, MARKER, { value: 1, enumerable: true })],
  ])("never throws, and repeats nothing: %s", (_name, spoil) => {
    const out = filled();
    out.finding("log_gap", 4);
    spoil(out.data);
    const report = out.report("ledger head", "staging", { shape: SHAPE });
    expectWithheld(report, "finding");
    expect(report.findings.rows).toEqual([{ code: "log_gap", seq: 4 }]);
  });

  it("reads each row once, so that what is checked is what is printed", () => {
    let reads = 0;
    const out = new Collector();
    out.findings.push({
      code: "log_gap",
      get seq() {
        return reads++ ? (MARKER as never) : 1;
      },
    });
    const report = out.report(null, null);
    expect(report.findings.rows).toEqual([{ code: "log_gap", seq: 1 }]);
    expect(report.summary).toContain("FINDING log_gap at seq 1");
    expect(JSON.stringify(report)).not.toContain(MARKER);
  });

  it("keeps the rows of a very large run", () => {
    const out = new Collector();
    for (let seq = 1; seq <= 200_000; seq++) out.finding("log_gap", seq);
    out.unknown("storage-unavailable");
    const report = out.report("ledger head", "staging");
    expectWithheld(report, "finding");
    expect(report.findings.total).toBe(200_000);
  });

  it("is withheld when a command has no shape for its data", () => {
    expectWithheld(filled().report("ledger head", "staging"));
  });

  it("does not let a value write itself into the output", () => {
    class Row {
      seq = 1;
      toJSON() {
        return { holder: MARKER };
      }
    }
    const out = filled();
    out.data.rows = [new Row()];
    const report = out.report("ledger head", "staging", { shape: SHAPE });
    expect(JSON.stringify(report)).not.toContain(MARKER);
    expect(report.data.rows).toEqual([{ seq: 1 }]);
  });

  it("is withheld when a shape lets a CI command into the data", () => {
    const out = new Collector();
    out.data.note = `##[add-mask]${MARKER}`;
    expectWithheld(out.report("ledger head", "staging", { shape: z.object({ note: z.string() }).strict() }));
  });

  it("drops a code too long for a summary line, and does not throw", () => {
    const out = new Collector();
    out.finding("a".repeat(300));
    out.unknown("b".repeat(65));
    const report = out.report("ledger head", "staging");
    expectWithheld(report, "finding");
    expect(report.findings.total).toBe(0);
    expect(report.unknowns.rows).toEqual([{ code: "report_withheld" }]);
  });

  it("keeps a finding that was made when the data is withheld", () => {
    const out = filled();
    out.finding("log_gap", 4);
    out.data[MARKER] = 1;
    const report = out.report("ledger head", "staging", { shape: SHAPE });
    expectWithheld(report, "finding");
    expect(report.findings.rows).toEqual([{ code: "log_gap", seq: 4 }]);
  });

  it.each<[string, unknown, unknown]>([
    ["a command that is not a string", { toString: () => "ledger head", marker: MARKER }, "staging"],
    ["a command that is not a command's words", MARKER, "staging"],
    ["a command with more after its words", `ledger head ${MARKER}`, "staging"],
    ["a command that cannot be put into text", Symbol(MARKER), "staging"],
    ["a command with no prototype", Object.create(null), "staging"],
    ["a command that throws when put into text", { toString: thrower }, "staging"],
    ["another environment", "ledger head", MARKER],
    ["no environment at all", "ledger head", undefined],
  ])("is withheld from the envelope: %s", (_name, command, environment) => {
    const out = filled();
    out.finding("log_gap", 4);
    const report = out.report(command as string, environment as string, { shape: SHAPE });
    expectWithheld(report, "finding");
    expect(report).toMatchObject({ command: null, environment: null, findings: { total: 1 } });
  });

  it.each<[string, (out: Collector) => void]>([
    ["a finding with another key", (out) => void out.findings.push({ code: "log_gap", holder: MARKER } as never)],
    ["a finding whose code is not a word", (out) => void out.findings.push({ code: `log_gap ${MARKER}` })],
    ["a finding with a number out of range", (out) => void out.findings.push({ code: "log_gap", seq: 1e12 })],
  ])("drops the row and still says there was a finding: %s", (_name, spoil) => {
    const out = filled();
    spoil(out);
    const report = out.report("ledger head", "staging", { shape: SHAPE });
    expectWithheld(report, "finding");
    expect(report.findings.total).toBe(0);
  });

  it.each<[string, (out: Collector) => void]>([
    ["an unknown with another key", (out) => void out.unknowns.push({ code: "unreadable", holder: MARKER } as never)],
    ["a line that is not text", (out) => void out.say({ marker: MARKER } as never)],
    ["a row that is nothing", (out) => void out.unknowns.push(undefined as never)],
    ["a line that starts a CI command", (out) => void out.say(`::error::${MARKER}`)],
    ["a line that holds a CI command further in", (out) => void out.say(`x ##[error]${MARKER}`)],
    ["an unchecked entry that holds a CI command", (out) => void out.unchecked.add(`##[group]${MARKER}`)],
    ["a line with a line break in it", (out) => void out.say(`x\n::error::${MARKER}`)],
    ["a line too long to be a fixed one", (out) => void out.say(MARKER.repeat(30))],
    ["more lines than a report has", (out) => {
      for (let i = 0; i < 100; i++) out.say(MARKER);
    }],
    ["more unchecked entries than a report has", (out) => {
      for (let i = 0; i <= ROW_LIMIT; i++) out.unchecked.add(`${MARKER} ${i}`);
    }],
    ["an unchecked entry that is not text", (out) => void out.unchecked.add({ marker: MARKER } as never)],
  ])("is withheld from the envelope: %s", (_name, spoil) => {
    const out = filled();
    spoil(out);
    expectWithheld(out.report("ledger head", "staging", { shape: SHAPE }));
  });
});

describe("what may be copied from a store", () => {
  it("is a time in one form, within a century", () => {
    expect(timestamp("2026-01-02T03:04:05+01:00")).toBe("2026-01-02T02:04:05.000Z");
    expect(timestamp("2026-01-02T03:04:05.123456789Z")).toBe("2026-01-02T03:04:05.123Z");
    for (const value of [MARKER, "", "1999-12-31T23:59:59.999Z", "2100-01-01T00:00:00Z"]) {
      expect(timestamp(value), value).toBeNull();
    }
  });

  it("is a safe integer in range", () => {
    expect([0, MAX_COUNTER].map((value) => bounded(value))).toEqual([0, MAX_COUNTER]);
    for (const value of [-1, 1.5, MAX_COUNTER + 1, Number.NaN, "1", null]) expect(bounded(value)).toBeNull();
    expect(bounded(11, 10)).toBeNull();
  });
});
