import { offline, rollback } from "./offline.js";
import { shell, settlement } from "./shell.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { AuditFencedError } from "../../src/ledger/audit-fence.js";
import { entryKey, toWitness } from "../../src/ledger/protocol.js";
import { decisionKey, SupersededByEpochError, StorageUnavailableError, type TwoPhaseLedger } from "../../src/ledger/wal.js";
import { open, requests, type Fault } from "./stores.js";

const takeover = "drill-02-wal-takeover-crash";
const aborted = "drill-06-aborted-reinstatement";
const truncated = "drill-07-truncated-log-fail-closed";
const withdraw = { epoch: 1, op_id: "withdraw", op_type: "WITHDRAW_COPY" as const, payload: { copy_id: "copy" } };
const grant = { epoch: 1, op_id: "restore", op_type: "REINSTATE_COPY" as const, payload: withdraw.payload };
const ref = { epoch: 1, op_id: grant.op_id, ref_seq: 2 };

async function restrict(ledger: TwoPhaseLedger, input: Parameters<TwoPhaseLedger["recordRestriction"]>[0]) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if ((await ledger.recordRestriction(input)).witnessed) return;
    // The preflight budget is capped at 1 s. Cache immutable versions
    // outside it, then retry the same operation with a fresh inventory.
    if (attempt < 4) await ledger.reconstruct();
  }
  assert.fail();
}

async function prepare(drill: string, fault?: Fault) {
  const { ledger } = open(drill, fault);
  await restrict(ledger, withdraw);
  assert.equal((await ledger.proposeGrant(grant)).entry.seq, ref.ref_seq);
  return ledger;
}

export async function writer() {
  const ledger = await prepare(takeover, {
    provider: "logA", method: "PUT", key: decisionKey(ref.op_id), action: "stop-after",
  });
  // The first holder has a second, still undecided request in flight.
  const late = await ledger.proposeGrant({ ...grant, op_id: "late", payload: { copy_id: "other" } });
  assert.equal(late.entry.seq, 3);
  await ledger.commitGrant(ref);
  throw new Error("Writer missed the crash point");
}

async function verifyHead(drill: string, seq: number, kind: string) {
  const { logA, witnessB } = open(drill);
  const entry = JSON.parse((await logA.get(entryKey(seq)))!.body);
  assert.equal(entry.kind, kind);
  assert.equal(entry.seq, seq);
  assert.deepEqual(await witnessB.getHead(), toWitness(entry));
  assert.equal((await logA.list("log/seq-")).length, seq);
  return entry;
}

// A durable decision loses its ACK and writer. A fresh coordinator must
// finish the grant exactly once, including after another cold restart.
async function recover() {
  assert(requests.logA < 1400 && requests.witnessB < 1400);
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "writer"], {
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGENT_|VERCEL_|EDGE_|PRINT_|PRODIGI_|R2_BUCKET_(MEDIA|EDGE)$)/.test(key))),
    stdio: ["ignore", "pipe", "ignore", 2], timeout: 180_000, killSignal: "SIGKILL",
  });
  let valid = true;
  child.stdout!.on("data", (chunk: Buffer) => {
    for (const code of chunk) {
      if (code === 65) requests.logA++;
      else if (code === 66) requests.witnessB++;
      else valid = false;
    }
  });
  const [code] = await once(child, "close");
  assert(valid && code === 86);
  assert.equal((await verifyHead(takeover, 3, "PROPOSE")).op_id, "late");
  const { ledger } = open(takeover);
  assert.equal((await ledger.getDecision(grant.op_id))?.record.decision, "COMMIT");
  assert((await ledger.reconstruct()).withdrawnCopies.has("copy"));
  assert.deepEqual((await ledger.reconcilePendingDecisions(2)).drivenCommits, [grant.op_id]);
  assert.deepEqual((await open(takeover).ledger.reconcilePendingDecisions(2)).drivenCommits, []);
  assert.equal((await verifyHead(takeover, 4, "COMMIT")).op_id, grant.op_id);
  assert(!(await open(takeover).ledger.audit()).withdrawnCopies.has("copy"));

  // Recover the durable decision before fencing the old writer. Merely
  // passing 2 to reconciliation cannot advance the epoch.
  const first = open(takeover).ledger;
  const late = await first.findProposalForOp("late");
  assert(late && late.epoch === 1);
  await restrict(ledger, {
    epoch: 2, op_id: "takeover", op_type: "EPOCH_INCREMENT", payload: { new_epoch: 2 },
  });
  const head = await verifyHead(takeover, 5, "RESTRICT");
  assert(head.epoch === 2 && head.op_type === "EPOCH_INCREMENT");
  await assert.rejects(first.commitGrant({ epoch: late.epoch, op_id: late.op_id, ref_seq: late.seq }),
    error => error instanceof SupersededByEpochError && error.epoch === 2);
  assert.equal(await open(takeover).logA.get(decisionKey(late.op_id)), null);
  assert.deepEqual(await verifyHead(takeover, 5, "RESTRICT"), head);
  return { takeover_epoch_witnessed: true, stale_writer_refused: true, decision_recovered_once: true, commit_witnessed: true };
}

// Lose the first successful witness PUT response for the ABORT. Later
// witness advancement must never make that reinstatement effective.
async function reinstate() {
  const fault: Fault = {
    provider: "witnessB", method: "PUT", key: "witness/00000000000000000003.json", action: "drop",
  };
  const ledger = await prepare(aborted, fault);
  await ledger.abortGrant(ref);
  assert(fault.fired);
  assert.equal((await verifyHead(aborted, 3, "ABORT")).op_id, grant.op_id);
  const later = { ...withdraw, op_id: "later", payload: { copy_id: "other" } };
  await restrict(open(aborted).ledger, later);
  await verifyHead(aborted, 4, "RESTRICT");
  const cold = open(aborted).ledger;
  assert.equal((await cold.getDecision(grant.op_id))?.record.decision, "ABORT");
  assert((await cold.audit()).withdrawnCopies.has("copy"));
  return { abort_retained: true, withdrawn_after_witness_advance: true };
}

// Remove a witnessed tail. Both reconstruction and a new grant must fail
// for the specific integrity violation, even with both providers online.
async function truncate() {
  const { ledger, logA } = open(truncated);
  await restrict(ledger, withdraw);
  const tail = await verifyHead(truncated, 1, "RESTRICT");
  const key = entryKey(1);
  const etag = (await logA.get(key))!.etag;
  for (let pass = 0; pass < 3; pass++) {
    try { await logA.deleteIfMatch(key, etag); }
    catch (error) {
      if (!(error instanceof StorageUnavailableError) || pass === 2) throw error;
    }
    if (!(await logA.get(key))) break;
  }
  const cold = open(truncated);
  assert.equal(await cold.logA.get(key), null);
  assert.deepEqual(await cold.witnessB.getHead(), toWitness(tail));
  await assert.rejects(cold.ledger.reconstruct(), /Log A truncated behind Witness B/);
  assert(await cold.logA.get("audit/fence.json"));
  await assert.rejects(open(truncated).ledger.proposeGrant(grant), AuditFencedError);
  assert.deepEqual(await cold.logA.list("log/seq-"), []);
  assert.deepEqual(await cold.logA.list("payloads/"), []);
  assert.equal(await cold.logA.get(decisionKey(grant.op_id)), null);
  return { witness_ahead: true, recovery_blocked: true, grant_blocked: true };
}

export const drills = { [offline]: rollback, [shell]: settlement, [takeover]: recover, [truncated]: truncate, [aborted]: reinstate };
