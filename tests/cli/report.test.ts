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
const ROWS = [".findings.rows[].code", ".findings.rows[].seq", ".findings.rows[].count", ".unknowns.rows[].code"];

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
    out.unknown("storage_unavailable");
    out.unchecked.add("everything else");
    const report = out.report(null, "production");
    expect(keys(report)).toEqual([...ENVELOPE, ...ROWS].sort());
    expect(report).toMatchObject({ status: "finding", exit_code: 1, unchecked: ["everything else"] });
    expect(report.summary.slice(2)).toEqual(["FINDING log_gap at seq 4 (2)", "UNKNOWN storage_unavailable"]);
  });

  it("is unknown with an unknown alone, and takes a status that is forced", () => {
    const out = new Collector();
    out.unknown("no_ledger");
    expect(out.report(null, null)).toMatchObject({ status: "unknown", exit_code: 2 });
    expect(new Collector().report(null, null, { forced: "usage" })).toMatchObject({ status: "usage", exit_code: 64 });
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
