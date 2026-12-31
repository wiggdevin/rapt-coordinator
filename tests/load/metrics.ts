import { writeFileSync } from "node:fs";
import type { LoadReport, OpClass } from "./harness.js";

/**
 * The numbers-only file the staging gate reads ("Harness contract" in docs/ops/STAGING-DRILLS.md,
 * limits in docs/ops/load-thresholds.json). The gate rejects any missing or extra key.
 *
 * Every number comes from a simulated, in-memory run. None of them shows that the launch load
 * target is met.
 */
export interface GateMetrics {
  customers: number;
  synthetic_orders_per_hour: number;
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
    // Simulated journeys divided by the harness's own runtime. There is no arrival curve and no
    // real order, so this is neither a peak rate nor a capacity claim.
    synthetic_orders_per_hour: Math.floor((customers * 3_600_000) / report.runtimeMs),
    grant_p95_ms: p95(report, "grant"),
    restriction_p95_ms: p95(report, "restriction"),
    print_submit_p95_ms: p95(report, "print_submit"),
    entitlement_check_p95_ms: p95(report, "entitlement_check"),
    invariant_violations: report.violationCount,
    // The next three count distinct violation messages, not incidents. Their limit is zero.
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
