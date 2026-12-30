import { describe, expect, it } from "vitest";
import { recordEvidence } from "../chaos/support/index.js";
import { CUSTOMER_FACING_CLASSES, LoadConfig, LoadReport, formatSummary, runLoad } from "./harness.js";
import { writeGateMetrics } from "./metrics.js";

const CUSTOMERS = Number(process.env.LOAD_CUSTOMERS ?? 1000);
const SEED = Number(process.env.LOAD_SEED ?? 20270214);
/** In-memory p95 budget per customer-facing op class. Generous: shared CI runners are slow. */
const P95_BUDGET_MS = Number(process.env.LOAD_P95_BUDGET_MS ?? 5000);
const BURST = process.env.LOAD_BURST === "1";
const BURST_SIZES = (process.env.LOAD_BURST_CUSTOMERS ?? "5000,10000").split(",").map(Number);

function evidence(name: string, report: LoadReport): void {
  recordEvidence(name, report as unknown as Record<string, unknown>);
}

function expectInvariants(report: LoadReport): void {
  expect(report.violations).toEqual([]);
  for (const [name, result] of Object.entries(report.invariants)) {
    expect(result.ok, `invariant ${name}`).toBe(true);
    expect(result.checked, `invariant ${name} was never checked`).toBeGreaterThan(0);
  }
  expect(report.ok).toBe(true);
  expect(report.contention.unrecoverable).toBe(0);
  expect(report.ledger.witnessSeq).toBe(report.ledger.entries);
  expect(report.ledger.restoredStateMatches).toBe(true);
  expect(report.counts.printOrders).toBe(report.config.customers);
  expect(report.counts.journeysCompleted).toBe(report.config.customers);
}

function expectP95Budget(report: LoadReport): void {
  for (const cls of CUSTOMER_FACING_CLASSES) {
    const d = report.latencyMs[cls];
    expect(d, `no ${cls} samples`).toBeDefined();
    expect(d!.count, `no ${cls} samples`).toBeGreaterThan(0);
    expect(d!.p95, `p95 of ${cls} over the ${P95_BUDGET_MS} ms budget`).toBeLessThanOrEqual(P95_BUDGET_MS);
  }
}

describe("load: synthetic customer day", () => {
  it(
    `${CUSTOMERS} customers: zero duplicate commits, orphans or resurrections, p95 within budget`,
    async () => {
      const report = await runLoad({ customers: CUSTOMERS, seed: SEED });
      console.log(formatSummary(report));
      evidence("load-1k", report);
      writeGateMetrics(report);

      expectInvariants(report);
      expectP95Budget(report);

      // The day must actually contain the traffic the invariants are about.
      if (CUSTOMERS >= 1000) {
        const c = report.counts;
        expect(c.copyWithdrawals).toBeGreaterThan(0);
        expect(c.orderDeletions).toBeGreaterThan(0);
        expect(c.reinstateAborted).toBeGreaterThan(0);
        expect(c.reinstateLegit).toBeGreaterThan(0);
        expect(c.reinstateStale).toBeGreaterThan(0);
        expect(c.grantDuplicateSubmits).toBeGreaterThan(0);
        expect(c.publicationsAttempted).toBe(report.config.publications);
        expect(c.publicationsLiveVerified).toBeGreaterThan(0);
        expect(c.samplePoints).toBeGreaterThan(0);
        expect(c.checkpointsWritten).toBeGreaterThan(0);
        expect(report.contention.witnessFaultsInjected).toBeGreaterThan(0);
        expect(report.contention.storePreconditionFailures).toBeGreaterThan(0);
        expect(report.contention.vendorTimeoutsAfterAccept).toBeGreaterThan(0);
      }
    },
    900_000,
  );
});

describe("load: multi-seed concurrency soak", () => {
  const soak: Partial<LoadConfig> = {
    customers: 150,
    concurrency: 32,
    maxInterleaveYields: 6,
    witnessFaultRate: 0.2,
    duplicateSubmitRate: 0.4,
    withdrawalRate: 0.35,
    deletionRate: 0.15,
    publications: 8,
    reconcileEvery: 50,
    checkpointEvery: 40,
    sampleEvery: 20,
  };

  it(
    "5 seeds x 150 customers at high concurrency and fault rates keep every invariant",
    async () => {
      const rows: Array<Record<string, unknown>> = [];
      for (const seed of [101, 202, 303, 404, 505]) {
        const report = await runLoad({ ...soak, seed });
        rows.push({
          seed,
          ok: report.ok,
          runtimeMs: report.runtimeMs,
          entries: report.ledger.entries,
          store412s: report.contention.storePreconditionFailures,
          appendBudgetsExhausted: report.contention.appendContentionExhausted,
          orphansDrivenByCaller: report.contention.orphansDrivenByCaller,
          witnessFaults: report.contention.witnessFaultsInjected,
          emergencyRollbacks: report.counts.publicationsEmergencyRolledBack,
          violations: report.violations,
        });
        expectInvariants(report);
      }
      console.log(
        rows
          .map(
            (r) =>
              `soak seed ${r.seed}: ok=${r.ok} ${r.runtimeMs} ms, ${r.entries} entries, ${r.store412s} store 412s, ` +
              `${r.appendBudgetsExhausted} append budgets exhausted, ${r.orphansDrivenByCaller} orphans driven, ` +
              `${r.witnessFaults} witness faults, ${r.emergencyRollbacks} emergency rollbacks`,
          )
          .join("\n"),
      );
      recordEvidence("load-soak", { runs: rows });
    },
    600_000,
  );

  it("is deterministic: the same seed gives the same run", async () => {
    const config: Partial<LoadConfig> = { ...soak, customers: 60, seed: 777 };
    const a = await runLoad(config);
    const b = await runLoad(config);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.counts).toEqual(b.counts);
    expectInvariants(a);
  }, 300_000);
});

// Opt-in scale gate, not a skipped failure: the 5x and 10x Valentine's-week bursts take far
// longer than a default test run because ledger cost grows with the square of the log length.
describe.skipIf(!BURST)("load: burst (LOAD_BURST=1)", () => {
  for (const customers of BURST_SIZES) {
    it(
      `${customers} customers keep every invariant`,
      async () => {
        const report = await runLoad({ customers, seed: SEED });
        console.log(formatSummary(report));
        evidence(`load-burst-${customers}`, report);
        expectInvariants(report);
      },
      6 * 60 * 60 * 1000,
    );
  }
});
