import { describe, expect, it } from "vitest";
import {
  ConditionalObjectStore,
  PreconditionFailedError,
  WitnessStore,
} from "../../src/ledger/wal.js";
import { StoreFactory, inMemoryStores, makeWorld, pointerPayload, recordEvidence } from "../chaos/support/index.js";
import {
  CUSTOMER_FACING_CLASSES,
  LoadConfig,
  LoadReport,
  activateIfWitnessedCommit,
  fingerprintOf,
  formatSummary,
  historyDigest,
  runLoad,
} from "./harness.js";
import { gateMetrics, writeGateMetrics } from "./metrics.js";

const CUSTOMERS = Number(process.env.LOAD_CUSTOMERS ?? 1000);
const SEED = Number(process.env.LOAD_SEED ?? 20270214);
/** Opt-in in-memory p95 budget. The staging gate holds its own limits in load-thresholds.json. */
const P95_BUDGET_MS = process.env.LOAD_P95_BUDGET_MS ? Number(process.env.LOAD_P95_BUDGET_MS) : undefined;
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
  // A restriction Witness B missed is witnessed and finalized by the caller before it is acked.
  expect(report.counts.restrictionsFinalizedByCaller).toBe(report.contention.unwitnessedRestrictions);
}

function expectSamplesAndBudget(report: LoadReport): void {
  for (const cls of CUSTOMER_FACING_CLASSES) {
    const d = report.latencyMs[cls];
    expect(d, `no ${cls} samples`).toBeDefined();
    expect(d!.count, `no ${cls} samples`).toBeGreaterThan(0);
    if (P95_BUDGET_MS !== undefined) {
      expect(d!.p95, `p95 of ${cls} over the ${P95_BUDGET_MS} ms budget`).toBeLessThanOrEqual(P95_BUDGET_MS);
    }
  }
}

describe("load: synthetic customer day", () => {
  it(
    `${CUSTOMERS} customers: zero duplicate commits, orphans or resurrections`,
    async () => {
      const report = await runLoad({ customers: CUSTOMERS, seed: SEED });
      console.log(formatSummary(report));
      evidence("load-1k", report);
      writeGateMetrics(report);

      expectInvariants(report);
      expectSamplesAndBudget(report);
      expect(report.label).toMatch(/^SIMULATED/);
      expect(report.stores).toBe("in-memory");
      expect(Object.keys(gateMetrics(report)).sort()).toEqual([
        "customers",
        "duplicate_vendor_orders",
        "entitlement_check_p95_ms",
        "grant_p95_ms",
        "invariant_violations",
        "lost_acknowledged_writes",
        "print_submit_p95_ms",
        "restriction_p95_ms",
        "synthetic_orders_per_hour",
        "withdrawal_resurrections",
      ]);

      // The day must actually contain the traffic the invariants are about.
      if (CUSTOMERS >= 1000) {
        const c = report.counts;
        expect(c.restrictionsFinalizedByCaller).toBeGreaterThan(0);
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
          label: report.label,
          store: "in-memory",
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
        `${rows[0]!.label} (store: in-memory)\n` +
        rows
          .map(
            (r) =>
              `soak seed ${r.seed}: ok=${r.ok} ${r.runtimeMs} ms, ${r.entries} entries, ${r.store412s} store 412s, ` +
              `${r.appendBudgetsExhausted} append budgets exhausted, ${r.orphansDrivenByCaller} orphans driven, ` +
              `${r.witnessFaults} witness faults, ${r.emergencyRollbacks} emergency rollbacks`,
          )
          .join("\n"),
      );
      recordEvidence("load-soak", { label: rows[0]!.label, store: "in-memory", runs: rows });
    },
    600_000,
  );

  it("is deterministic: the same seed gives the same run", async () => {
    const config: Partial<LoadConfig> = { ...soak, customers: 60, seed: 777 };
    const a = await runLoad(config);
    const b = await runLoad(config);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.counts).toEqual(b.counts);
    // The fingerprint covers what callers were told and in which order, not only the totals.
    expect(a.ackCount).toBeGreaterThan(a.counts.customers!);
    expect(a.ackDigest).toBe(b.ackDigest);
    expect(a.fingerprint).toBe(fingerprintOf(a));
    expect(fingerprintOf({ ...a, ackDigest: historyDigest(["x", "y"]) })).not.toBe(a.fingerprint);
    expect(historyDigest(["x", "y"])).not.toBe(historyDigest(["y", "x"]));
    expectInvariants(a);
  }, 300_000);

  it("tells retryable contention from semantic conflicts without reading provider messages", async () => {
    const reworded = <T extends ConditionalObjectStore | WitnessStore>(target: T, methods: string[]): T => {
      const calls = target as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      for (const name of methods) {
        const original = calls[name]!.bind(target);
        calls[name] = (...args) =>
          original(...args).catch((err: unknown) => {
            throw err instanceof PreconditionFailedError
              ? new PreconditionFailedError("S3 precondition failed")
              : err;
          });
      }
      return target;
    };
    const writes = ["putIfAbsent", "putIfMatch", "deleteIfMatch"];
    const providerStores: StoreFactory = {
      name: "in-memory, provider-style 412 messages",
      logA: (options) => reworded(inMemoryStores.logA(options), writes),
      witness: (options) => reworded(inMemoryStores.witness(options), ["commitHead"]),
      restore: (snapshot, options) => inMemoryStores.restore(snapshot, options),
    };

    const report = await runLoad({ ...soak, customers: 60, seed: 101, maxAppendRetries: 2 }, providerStores);

    expect(report.stores).toBe(providerStores.name);
    expect(report.contention.appendContentionExhausted).toBeGreaterThan(0);
    expectInvariants(report);
  }, 300_000);
});

describe("load: takeover activation", () => {
  it("activates the primary only from a sequenced, witnessed COMMIT", async () => {
    const world = makeWorld();
    const activate = () => activateIfWitnessedCommit(world.ledger, world.witness, world.primary, "op-takeover");
    const proposal = await world.ledger.proposeGrant({
      epoch: 1,
      op_id: "op-takeover",
      op_type: "EDITION_POINTER_SET",
      payload: pointerPayload("edition-takeover", { approval_id: "appr-takeover" }),
    });
    expect(await activate()).toBe(false); // a durable proposal payload only

    await world.ledger.writeAtomicDecision({ op_id: "op-takeover", decision: "COMMIT", ref_seq: proposal.entry.seq });
    expect(await activate()).toBe(false); // a decision with no sequenced entry
    await world.logA.destroy("decisions/op-takeover.json");

    world.witness.failNextCommits(1);
    const commit = await world.ledger.commitGrant({ epoch: 1, op_id: "op-takeover", ref_seq: proposal.entry.seq });
    expect(commit.witnessed).toBe(false);
    expect(await activate()).toBe(false); // sequenced but not witnessed
    expect(world.primary.pointers.size).toBe(0);
    expect(world.primary.consumedApprovals.size).toBe(0);

    await world.ledger.witnessEntry(commit.entry);
    expect(await activate()).toBe(true);
    expect([...world.primary.consumedApprovals]).toEqual(["appr-takeover"]);
  });
});

// Opt-in scale gate, not a skipped failure: the 5x and 10x Valentine's-week bursts take far
// longer than a default test run.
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
