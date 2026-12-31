import { afterAll, it } from "vitest";
import { recordEvidence } from "./fixtures.js";

/**
 * True in the deployment (staging) gate. There, an unresolved guarantee runs as an ordinary
 * test asserting the guarantee itself, so the gate is red until the source is fixed.
 */
export const DEPLOY_GATE = process.env.RAPT_LIVE_STAGING === "1";

let unresolvedCount = 0;

type Body = () => void | Promise<void>;

export interface Unresolved {
  /** The safety property the architecture requires. */
  guarantee: string;
  /** What the code does today instead, stated concretely. */
  today: string;
  /** Asserts the required property. Fails until `src/` is fixed. */
  holds: Body;
  /**
   * Asserts today's behaviour precisely (the specific error, state or value), so that an
   * unrelated failure cannot satisfy it and a fix makes it fail.
   */
  observed: Body;
}

/**
 * Register a guarantee that `src/` does not yet meet. Never `it.fails` and never skipped:
 * outside the deployment gate it is a characterisation test whose name says it describes
 * today's behaviour; inside the gate it is the real requirement.
 */
export function unresolved(spec: Unresolved, timeout?: number): void {
  unresolvedCount += 1;
  if (DEPLOY_GATE) {
    it(`guarantee: ${spec.guarantee}`, spec.holds, timeout);
  } else {
    it(`today, unresolved: ${spec.today} (required: ${spec.guarantee})`, spec.observed, timeout);
  }
}

interface TaskLike {
  type: string;
  name?: string;
  tasks?: TaskLike[];
  result?: { state?: string };
}

function tally(tasks: TaskLike[], out: { passed: number; failed: number; not_run: number }): void {
  for (const t of tasks) {
    if (t.tasks) tally(t.tasks, out);
    else if (t.result?.state === "pass") out.passed += 1;
    else if (t.result?.state === "fail") out.failed += 1;
    else out.not_run += 1;
  }
}

function unmet(tasks: TaskLike[]): number {
  return tasks.reduce((n, t) => {
    if (t.tasks) return n + unmet(t.tasks);
    return n + (t.name?.startsWith("guarantee: ") && t.result?.state !== "pass" ? 1 : 0);
  }, 0);
}

/**
 * Write a drill's evidence from actual test outcomes. Call once at the top level of a drill
 * scenario. `details` supplies counts and synthetic ids only; `status` is always derived here
 * and can never be set by hand. `externalEvidence` names what only staging or a human can show.
 */
export function drillEvidence(
  drill: string,
  details: () => Record<string, unknown> = () => ({}),
  externalEvidence: string[] = [],
): void {
  afterAll((suite) => {
    const tests = { passed: 0, failed: 0, not_run: 0 };
    tally((suite as unknown as { tasks: TaskLike[] }).tasks, tests);
    // In the gate each guarantee is a real test, so a source fix lowers the count by itself.
    // Outside it the characterisation tests pass while the defect exists: count registrations.
    const unresolvedGuarantees = DEPLOY_GATE ? unmet((suite as unknown as { tasks: TaskLike[] }).tasks) : unresolvedCount;
    const status =
      tests.failed > 0 || tests.not_run > 0 || tests.passed === 0
        ? "failed"
        : unresolvedGuarantees > 0
          ? "simulated_checks_passed_with_unresolved_guarantees"
          : "simulated_checks_passed";
    recordEvidence(drill, {
      ...details(),
      status,
      tests,
      unresolved_guarantees: unresolvedGuarantees,
      external_evidence_required: externalEvidence,
    });
  });
}
