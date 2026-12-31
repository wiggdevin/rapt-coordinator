/**
 * The output of the operator CLI. It is treated as public: it goes to the logs
 * of a public repository. It is built from fixed words, safe integers, booleans,
 * timestamps in one form and verified ledger digests (see safe.ts), and the
 * whole of it is checked against a closed shape before it is handed on.
 */
import { z } from "zod";
import { bounded, MAX_COUNTER } from "./safe.js";

export const EXIT_CODES = { ok: 0, finding: 1, unknown: 2, usage: 64 } as const;
export type Status = keyof typeof EXIT_CODES;

/** In every summary, whatever the status: an "ok" here is not permission to change anything. */
export const NOT_CLEARANCE = "This run does not clear anyone to reconcile or to write.";
const WITHHELD = "The report held a value outside what it may print, so what was read is withheld.";

/** Every list in the output stops here and carries its total. */
export const ROW_LIMIT = 50;
const SUMMARY_ISSUES = 10;

export interface Rows<T> {
  total: number;
  rows: T[];
}

export function rows<T>(all: T[]): Rows<T> {
  return { total: all.length, rows: all.slice(0, ROW_LIMIT) };
}

const counter = z.number().int().nonnegative().max(MAX_COUNTER);
/** `code` is a fixed word from this source tree, never text read from a store. */
const ISSUE = z.object({
  code: z.string().max(64).regex(/^[a-z][a-z0-9_]*$/), seq: counter.optional(), count: counter.optional(),
}).strict();
export type Issue = z.infer<typeof ISSUE>;

const ISSUES = z.object({ total: z.number().int().nonnegative(), rows: z.array(ISSUE).max(ROW_LIMIT) }).strict();
/** A CI runner takes this for a command wherever it stands in a line, inside a JSON string too. */
const ANYWHERE_COMMAND = "##[";
/** One line of printable ASCII that a CI log does not take for a command from its first characters. */
const LINE = z.string().max(300).regex(/^(?!\s*::)[\x20-\x7e]*$/);
/** Every key a report has. What `data` may hold is the command's own shape. */
const REPORT = z.object({
  tool: z.literal("rapt-ops"),
  command: z.string().regex(/^[a-z]+( [a-z]+)?$/).nullable(),
  environment: z.enum(["staging", "production", "local"]).nullable(),
  status: z.enum(["ok", "finding", "unknown", "usage"]),
  exit_code: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(64)]),
  data: z.record(z.string(), z.unknown()),
  findings: ISSUES,
  unknowns: ISSUES,
  unchecked: z.array(LINE).max(ROW_LIMIT),
  summary: z.array(LINE).max(100),
}).strict();
export type Report = z.infer<typeof REPORT>;

/** The data of a run that has none to give. */
const NO_DATA = z.object({}).strict();

/** A number outside what is printed is left out. The code still says what was found. */
function issue(code: string, seq?: number, count?: number): Issue {
  return { code, ...(bounded(seq) !== null && { seq }), ...(bounded(count) !== null && { count }) };
}

function describe(label: string, issues: Issue[]) {
  const lines = issues.slice(0, SUMMARY_ISSUES).map(({ code, seq, count }) =>
    `${label} ${code}${seq === undefined ? "" : ` at seq ${seq}`}${count === undefined ? "" : ` (${count})`}`);
  if (issues.length > SUMMARY_ISSUES) lines.push(`${label} and ${issues.length - SUMMARY_ISSUES} more`);
  return lines;
}

export interface ReportOptions {
  /** The closed shape of this command's data. Without one, data must be empty. */
  shape?: z.ZodType<Record<string, unknown>>;
  /** For a run that never started. A finding outranks it. */
  forced?: "usage";
}

/** Everything a report is built from. */
interface Parts {
  command: string | null;
  environment: string | null;
  data: Record<string, unknown>;
  findings: Issue[];
  unknowns: Issue[];
  unchecked: string[];
  lines: string[];
}

/** `found` is whether a finding was made, which stands even where its row cannot be shown. */
function build(parts: Parts, found: boolean, forced?: "usage") {
  const { command, environment, data, findings, unknowns, unchecked, lines } = parts;
  // A finding already made stands, whatever else could not be checked.
  const status: Status = found ? "finding" : forced ?? (unknowns.length ? "unknown" : "ok");
  return {
    tool: "rapt-ops",
    command,
    environment,
    status,
    exit_code: EXIT_CODES[status],
    data,
    findings: rows(findings),
    unknowns: rows(unknowns),
    unchecked,
    summary: [
      `rapt-ops${command ? ` ${command}` : ""}${environment ? ` (${environment})` : ""}: ${status}`,
      NOT_CLEARANCE,
      ...lines,
      ...describe("FINDING", findings),
      ...describe("UNKNOWN", unknowns),
    ],
  };
}

/** Copies of the rows that are in shape, each read once. */
function sound(all: Issue[]): Issue[] {
  const kept: Issue[] = [];
  for (const entry of all) {
    try {
      const parsed = ISSUE.safeParse(entry);
      if (parsed.success) kept.push(parsed.data);
    } catch {
      // A row that cannot even be read is not in shape.
    }
  }
  return kept;
}

const HEADER = REPORT.pick({ command: true, environment: true });

export class Collector {
  readonly findings: Issue[] = [];
  readonly unknowns: Issue[] = [];
  readonly unchecked = new Set<string>();
  readonly data: Record<string, unknown> = {};
  private readonly lines: string[] = [];

  finding(code: string, seq?: number, count?: number) {
    this.findings.push(issue(code, seq, count));
  }

  unknown(code: string, seq?: number) {
    this.unknowns.push(issue(code, seq));
  }

  say(line: string) {
    this.lines.push(line);
  }

  /** A copy of what was collected, holding nothing the shapes do not name. Never throws. */
  report(command: string | null, environment: string | null, { shape = NO_DATA, forced }: ReportOptions = {}): Report {
    try {
      const findings = sound(this.findings);
      const unknowns = sound(this.unknowns);
      const rowsSound = findings.length === this.findings.length && unknowns.length === this.unknowns.length;
      if (rowsSound && HEADER.safeParse({ command, environment }).success) {
        // The parsed data is a copy made of the shape's own keys.
        const data = shape.safeParse(this.data);
        // Lines and unchecked entries may be built from what was read, so they go when the data does.
        const parts: Parts = data.success
          ? {
            command, environment, data: data.data, findings, unknowns, unchecked: [...this.unchecked],
            lines: this.lines,
          }
          : {
            command, environment, data: {}, findings, unknowns: [...unknowns, { code: "report_withheld" }],
            unchecked: ["what was read"], lines: [WITHHELD],
          };
        const whole = REPORT.safeParse(build(parts, findings.length > 0, forced));
        if (whole.success && !JSON.stringify(whole.data).includes(ANYWHERE_COMMAND)) return whole.data;
      }
    } catch {
      // What was thrown is not repeated: its message can carry what was read.
    }
    return this.bare();
  }

  /** What is left when the report as a whole is not in shape: the rows that are, and nothing else. */
  private bare(): Report {
    return REPORT.parse(build({
      command: null, environment: null, data: {}, findings: sound(this.findings),
      unknowns: [...sound(this.unknowns), { code: "report_withheld" }], unchecked: ["what was read"],
      lines: [WITHHELD],
    }, this.findings.length > 0));
  }
}
