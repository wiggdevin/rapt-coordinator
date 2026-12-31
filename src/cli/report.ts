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
  code: z.string().regex(/^[a-z][a-z0-9_]*$/), seq: counter.optional(), count: counter.optional(),
}).strict();
export type Issue = z.infer<typeof ISSUE>;

const ISSUES = z.object({ total: z.number().int().nonnegative(), rows: z.array(ISSUE).max(ROW_LIMIT) }).strict();
/** Every key a report has. What `data` may hold is the command's own shape. */
const REPORT = z.object({
  tool: z.literal("rapt-ops"),
  command: z.string().regex(/^[a-z]+( [a-z]+)?$/).nullable(),
  environment: z.enum(["staging", "production", "local"]).nullable(),
  status: z.enum(["ok", "finding", "unknown", "usage"]),
  exit_code: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(64)]),
  data: z.record(z.unknown()),
  findings: ISSUES,
  unknowns: ISSUES,
  unchecked: z.array(z.string()),
  summary: z.array(z.string()),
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
  forced?: Status;
}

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

  private build(
    command: string | null, environment: string | null, data: Record<string, unknown>, forced?: Status,
  ) {
    // A finding already made stands, whatever else could not be checked.
    const status = forced ?? (this.findings.length ? "finding" : this.unknowns.length ? "unknown" : "ok");
    return {
      tool: "rapt-ops",
      command,
      environment,
      status,
      exit_code: EXIT_CODES[status],
      data,
      findings: rows(this.findings),
      unknowns: rows(this.unknowns),
      unchecked: [...this.unchecked],
      summary: [
        `rapt-ops${command ? ` ${command}` : ""}${environment ? ` (${environment})` : ""}: ${status}`,
        NOT_CLEARANCE,
        ...this.lines,
        ...describe("FINDING", this.findings),
        ...describe("UNKNOWN", this.unknowns),
      ],
    };
  }

  /** A copy of what was collected, holding nothing the shapes do not name. */
  report(command: string | null, environment: string | null, { shape = NO_DATA, forced }: ReportOptions = {}): Report {
    // The parsed data is a copy made of the shape's own keys.
    const data = shape.safeParse(this.data);
    if (!data.success) {
      for (const key of Object.keys(this.data)) delete this.data[key];
      this.lines.length = 0;
      this.say(WITHHELD);
      this.unknown("report_withheld");
    }
    const whole = REPORT.safeParse(this.build(command, environment, data.success ? data.data : {}, forced));
    return whole.success ? whole.data : this.bare();
  }

  /** What is left when the report as a whole is not in shape: the issues that are, and nothing else. */
  private bare(): Report {
    const clean = new Collector();
    const sound = (all: Issue[]) => all.filter((entry) => ISSUE.safeParse(entry).success);
    clean.findings.push(...sound(this.findings));
    clean.unknowns.push(...sound(this.unknowns));
    clean.say(WITHHELD);
    clean.unknown("report_withheld");
    // A finding was made even if its row cannot be shown, so the status still says so.
    return REPORT.parse(clean.build(null, null, {}, this.findings.length ? "finding" : undefined));
  }
}
