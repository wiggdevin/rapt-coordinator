import { writeFileSync } from "node:fs";
import type { LoadReport, OpClass } from "./harness.js";

/**
 * The numbers-only file the staging gate reads ("Harness contract" in docs/ops/STAGING-DRILLS.md,
 * limits in docs/ops/load-thresholds.json). The gate rejects any missing or extra key.
 */
export interface GateMetrics {
  customers: number;
  peak_orders_per_hour: number;
  grant_p95_ms: number;
  restriction_p95_ms: number;
  print_submit_p95_ms: number;
  entitlement_check_p95_ms: number;
  invariant_violations: number;
  duplicate_vendor_orders: number;
  lost_acknowledged_writes: number;
  withdrawal_resurrections: number;
}

function p95(report: LoadReport, cls: OpClass): number {
  const d = report.latencyMs[cls];
  // No samples means nothing was measured: write no file rather than a passing zero.
  if (!d || d.count === 0) throw new Error(`load metrics: no ${cls} samples`);
  return d.p95;
}

export function gateMetrics(report: LoadReport): GateMetrics {
  const customers = report.counts.journeysCompleted ?? 0;
  if (report.runtimeMs <= 0) throw new Error("load metrics: run has no measured duration");
  return {
    customers,
    // The synthetic day has no time-of-day curve, so this is the average order rate the run
    // actually sustained end to end, reconciles included. A real peak is at least this high.
    peak_orders_per_hour: Math.floor((customers * 3_600_000) / report.runtimeMs),
    grant_p95_ms: p95(report, "grant"),
    restriction_p95_ms: p95(report, "restriction"),
    print_submit_p95_ms: p95(report, "print_submit"),
    entitlement_check_p95_ms: p95(report, "entitlement_check"),
    invariant_violations: report.violationCount,
    duplicate_vendor_orders: report.invariants.vendorExactlyOnce.violations,
    lost_acknowledged_writes: report.invariants.acknowledgedWritesPresent.violations,
    withdrawal_resurrections: report.invariants.withdrawalResurrections.violations,
  };
}

/** Writes the metrics to RAPT_LOAD_METRICS_FILE when set; otherwise does nothing. */
export function writeGateMetrics(report: LoadReport): void {
  const file = process.env.RAPT_LOAD_METRICS_FILE;
  if (!file) return;
  writeFileSync(file, JSON.stringify(gateMetrics(report), null, 2) + "\n");
}
