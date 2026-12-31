/**
 * The output of the operator CLI. It is treated as public: it goes to the logs
 * of a public repository. It is built from fixed words, safe integers, booleans,
 * timestamps in one form and verified ledger digests. See safe.ts and shapes.ts.
 */
import { bounded } from "./safe.js";
export type Status = "ok" | "finding" | "unknown" | "usage";

export const EXIT_CODES = { ok: 0, finding: 1, unknown: 2, usage: 64 } as const;

/** In every summary, whatever the status: an "ok" here is not permission to change anything. */
export const NOT_CLEARANCE = "This run does not clear anyone to reconcile or to write.";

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

/** `code` is a fixed word from this source tree, never text read from a store. */
export interface Issue {
  code: string;
  seq?: number;
  count?: number;
}

export interface Report {
  tool: "rapt-ops";
  command: string | null;
  environment: string | null;
  status: Status;
  exit_code: number;
  data: Record<string, unknown>;
  findings: Rows<Issue>;
  unknowns: Rows<Issue>;
  unchecked: string[];
  summary: string[];
}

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

  /** Adds what another attempt found and this one did not. Data stays as it was. */
  add(other: Collector, keep: (finding: string) => boolean = () => true) {
    const fresh = (have: Issue[], extra: Issue[]) => {
      const seen = new Set(have.map((entry) => JSON.stringify(entry)));
      have.push(...extra.filter((entry) => !seen.has(JSON.stringify(entry))));
    };
    fresh(this.findings, other.findings.filter(({ code }) => keep(code)));
    fresh(this.unknowns, other.unknowns);
    for (const line of other.unchecked) this.unchecked.add(line);
    this.lines.push(...other.lines.filter((line) => !this.lines.includes(line)));
  }

  /** A value outside the closed set got this far: nothing built from what was read is published. */
  withhold() {
    for (const key of Object.keys(this.data)) delete this.data[key];
    this.lines.length = 0;
    this.say("The report held a value outside what it may print, so what was read is withheld.");
    this.unknown("report_withheld");
  }

  /** Takes over what one attempt at a check collected. */
  merge(other: Collector) {
    this.findings.push(...other.findings);
    this.unknowns.push(...other.unknowns);
    for (const line of other.unchecked) this.unchecked.add(line);
    Object.assign(this.data, other.data);
    this.lines.push(...other.lines);
  }

  report(command: string | null, environment: string | null, forced?: Status): Report {
    // A finding already made stands, whatever else could not be checked.
    const status = forced ?? (this.findings.length ? "finding" : this.unknowns.length ? "unknown" : "ok");
    return {
      tool: "rapt-ops",
      command,
      environment,
      status,
      exit_code: EXIT_CODES[status],
      data: this.data,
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
}
