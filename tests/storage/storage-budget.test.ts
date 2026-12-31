// Storage requests per ledger operation must not grow with the size of the ledger.
//
// Each count is exact: one request more or fewer fails. Checkpoint segment reads
// are counted apart, because a larger ledger has a larger checkpoint: they are the
// number of checkpoint downloads times the number of segments. The ledger has one
// checkpoint and one open proposal at every size.
//
// Runs at 2,500 and 10,000 entries. STORAGE_BUDGET_LARGE=1 adds 50,000. A size
// counts history entries: with the open proposal, the checkpoint's two entries
// and a suffix of three, Log A holds six more.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex, type ReconstructedLedgerState, type TwoPhaseLedger } from "../../src/ledger/wal.js";
import { OPEN_PROPOSAL, seededLedger, uuid, type Call, type SeededLedger } from "./storage-budget.fixture.js";

interface Budget {
  operation: string;
  /**
   * Requests, not counting checkpoint segment reads. A function marks today's
   * cost where the operation still reads all of Log A, so it grows with the ledger.
   */
  requests: number | ((ledger: SeededLedger) => number);
  /** Times the checkpoint is downloaded. A download is one read per segment. */
  loads: number;
  run: (ledger: SeededLedger) => Promise<Call[]>;
}

const SIZES = process.env.STORAGE_BUDGET_LARGE === "1" ? [2500, 10000, 50000] : [2500, 10000];

const grant = { epoch: 1, op_id: uuid("new-grant"), op_type: "REINSTATE_COPY" as const, payload: { copy_id: uuid("copy0.0") } };
// The coordinator publishes an edition with this operation.
const publication = {
  epoch: 1, op_id: uuid("new-publication"), op_type: "EDITION_POINTER_SET" as const,
  payload: {
    edition_id: uuid("edition"), bundle_sha256: sha256Hex("bundle"), min_shell_version: "1.0.0",
    publication_rev: 1, release_epoch: 1,
  },
};

const segmentReads = (calls: Call[]) =>
  calls.filter(call => call.method === "GET" && call.key.startsWith("checkpoint-segments/")).length;
/** Log entries read from before the checkpoint. A replay from genesis reads them all. */
const oldEntryReads = (calls: Call[], f: SeededLedger) => calls.filter(call => call.method === "GET" &&
  /^log\/seq-\d+\.json$/.test(call.key) && Number(call.key.slice(8, -5)) < f.boundary).length;

async function withdraw(ledger: TwoPhaseLedger, witnessed: boolean) {
  const result = await ledger.recordRestriction({
    epoch: 1, op_id: uuid("new-withdrawal"), op_type: "WITHDRAW_COPY", payload: { copy_id: uuid("new-copy") },
  });
  expect(result.witnessed).toBe(witnessed);
}

/** An instance that has resumed from the signed checkpoint, not replayed history. */
async function recovered(f: SeededLedger) {
  const ledger = f.instance();
  const calls = await f.measure(() => ledger.reconstruct());
  expect(segmentReads(calls)).toBe(f.segments);
  expect(oldEntryReads(calls, f)).toBe(0);
  return ledger;
}

async function withdrawDuringAudit(f: SeededLedger, ledger: TwoPhaseLedger, pause: (call: Call) => boolean) {
  const audit = await f.startPaused(pause, () => ledger.audit());
  try {
    return await f.measure(() => withdraw(ledger, true));
  } finally {
    audit.resume();
    await audit.done;
  }
}

const atWitnessRead = (call: Call) => call.witness;
const atLogListing = (call: Call) => !call.witness && call.method === "LIST" && call.key === "log/seq-";
const atPayloadRead = (call: Call) => call.method === "GET" && call.key.startsWith("payloads/");

const budgets: Budget[] = [
  {
    operation: "recovery of a new instance from the checkpoint",
    requests: 26, loads: 1,
    run: f => f.measure(() => f.instance().reconstruct()),
  },
  {
    operation: "publication: propose, reconstruct, commit, reconstruct on a recovered instance",
    requests: 59, loads: 2,
    async run(f) {
      const ledger = await recovered(f);
      let after: ReconstructedLedgerState | undefined;
      const calls = await f.measure(async () => {
        const { entry } = await ledger.proposeGrant(publication);
        await ledger.reconstruct();
        const commit = await ledger.commitGrant({ epoch: 1, op_id: publication.op_id, ref_seq: entry.seq });
        expect(commit.witnessed).toBe(true);
        // The coordinator reads the ledger again before it activates the edition.
        after = await ledger.reconstruct();
      });
      const { edition_id } = publication.payload;
      expect(after?.editions.get(edition_id)).toEqual(publication.payload);
      expect(after?.withdrawnEditions.has(edition_id)).toBe(false);
      return calls;
    },
  },
  {
    operation: "abort of a new proposal on a recovered instance",
    requests: 16, loads: 0,
    async run(f) {
      const { entry } = await f.instance().proposeGrant(grant);
      const ledger = await recovered(f);
      return f.measure(() => ledger.abortGrant({ epoch: 1, op_id: grant.op_id, ref_seq: entry.seq }));
    },
  },
  {
    operation: "abort of a proposal older than the checkpoint on a recovered instance",
    requests: 17, loads: 0,
    async run(f) {
      const ledger = await recovered(f);
      return f.measure(() => ledger.abortGrant({ epoch: 1, op_id: OPEN_PROPOSAL, ref_seq: 1 }));
    },
  },
  {
    operation: "first restriction on a new instance, healthy witness",
    requests: 32, loads: 1,
    run: f => f.measure(() => withdraw(f.instance(), true)),
  },
  {
    operation: "first proposal on a new instance, healthy witness",
    requests: 38, loads: 1,
    run: f => f.measure(() => f.instance().proposeGrant(grant)),
  },
  {
    operation: "restriction during an audit paused at its witness read, recovered instance",
    requests: 9, loads: 0,
    run: async f => withdrawDuringAudit(f, await recovered(f), atWitnessRead),
  },
  {
    operation: "restriction during an audit paused at its log listing, recovered instance",
    requests: 9, loads: 0,
    run: async f => withdrawDuringAudit(f, await recovered(f), atLogListing),
  },
  {
    operation: "restriction during an audit paused at its payload reads, recovered instance",
    requests: 9, loads: 0,
    run: async f => withdrawDuringAudit(f, await recovered(f), atPayloadRead),
  },
  {
    // The audit has read nothing the restriction can reuse: the dearest case.
    operation: "restriction during an audit paused at its witness read, new instance",
    requests: 32, loads: 1,
    run: f => withdrawDuringAudit(f, f.instance(), atWitnessRead),
  },
  {
    operation: "restriction during an audit paused at its log listing, new instance",
    requests: 25, loads: 1,
    run: f => withdrawDuringAudit(f, f.instance(), atLogListing),
  },
  {
    operation: "restriction with a silent witness, recovered instance",
    requests: 4, loads: 0,
    async run(f) {
      const ledger = await recovered(f);
      f.silenceWitness();
      return f.measure(() => withdraw(ledger, false));
    },
  },
  {
    // Not a budget yet. A silent witness should cost no more than a healthy one;
    // pin a fixed count here once the ledger bounds this read.
    operation: "restriction with a silent witness, new instance, reads all of Log A",
    // One read per entry in Log A, one listing page per 1,000, and 7 others.
    requests: f => f.entries + Math.ceil(f.entries / 1000) + 7,
    loads: 1,
    run(f) {
      f.silenceWitness();
      return f.measure(() => withdraw(f.instance(), false));
    },
  },
];

describe.each(SIZES)("storage requests at %i ledger entries", size => {
  let ledger: SeededLedger;
  beforeAll(async () => { ledger = await seededLedger(size); }, 600_000);
  beforeEach(() => ledger.reset());

  it("keeps the checkpoint within one segment per 10,000 entries", () => {
    expect(ledger.segments).toBeLessThanOrEqual(Math.ceil(size / 10_000));
  });

  const rows = budgets.map(budget => [budget.operation, budget] as const);

  it.each(rows)("%s", async (_, { operation, requests, loads, run }) => {
    const started = performance.now();
    const calls = await run(ledger);
    const segments = segmentReads(calls);
    const by = (method: string) => calls.filter(call => call.method === method).length;
    console.info(JSON.stringify({
      size, operation, requests: calls.length - segments, segmentReads: segments, segments: ledger.segments,
      oldEntryReads: oldEntryReads(calls, ledger), get: by("GET"), put: by("PUT"), list: by("LIST"), delete: by("DELETE"),
      witness: calls.filter(call => call.witness).length, ms: Math.round(performance.now() - started),
    }));
    expect.soft(segments).toBe(loads * ledger.segments);
    if (typeof requests === "number") {
      expect(calls.length - segments).toBe(requests);
    } else {
      expect.soft(calls.length - segments).toBe(requests(ledger));
      expect(oldEntryReads(calls, ledger)).toBe(ledger.boundary - 1);
    }
  }, 300_000);
});
