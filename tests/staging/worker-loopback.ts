import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { TwoPhaseLedger } from "../../src/ledger/wal.js";
import { cleanup, open, requests } from "./stores.js";
import { FailedDelete } from "./private.js";
import { workerDrills } from "./worker.js";

// Only the local test starts this entry point. No staging bridge or secrets.
assert(process.env.FAKE_PORT && process.env.PRODIGI_API_KEY === "synthetic");
// Change just the acknowledgement, leaving independent readbacks intact.
if (process.env.FAIL_CHILD === "unwitnessed") {
  const record = TwoPhaseLedger.prototype.recordRestriction;
  TwoPhaseLedger.prototype.recordRestriction = async function (input) {
    return Object.assign(await record.call(this, input), { witnessed: false });
  };
}
if (["late", "db", "writer"].includes(process.env.FAIL_CHILD ?? "")) {
  Client.prototype.query = new Proxy(Client.prototype.query, {
    apply(query, client, args) {
      const result = Reflect.apply(query, client, args);
      const completed = args[1]?.[2] === "completed";
      if ((process.env.FAIL_CHILD === "db" && String(args[0]).includes("SET state='DELETING'")) ||
          (process.env.FAIL_CHILD === "writer" && completed)) {
        queueMicrotask(() => client.emit("error", new Error("sensitive connection detail")));
      }
      return process.env.FAIL_CHILD === "late" && completed ? result.then((row: object) => ({ ...row, rowCount: 1 })) : result;
    },
  });
}
const calls: string[] = [];
let original: { seq: number; headHash: string } | undefined;
const run = workerDrills(async input => {
  assert.equal(input.orderId, "drill8-123-2");
  assert.equal(input.generation, 1);
  calls.push(input.op);
  appendFileSync(join(process.env.RUNNER_TEMP!, "ops"), input.op + "\n");
  if (input.op === "delete" && process.env.FAIL_CHILD === "budget") {
    throw new FailedDelete({ logA: 38, postgres: 1500 });
  }
  if (input.op === "delete" && (process.env.FAIL_CHILD === "delete" ||
      (process.env.FAIL_CHILD === "once" && calls.filter(op => op === "delete").length === 1))) {
    throw new FailedDelete({ logA: 38, postgres: 200 });
  }
  if (input.op === process.env.FAIL_CHILD) throw new Error("Fixture failure");
  if (input.op === "begin" && process.env.LATER_HEAD) {
    const { ledger } = open("drill-08-deletion-active-worker");
    const { entry } = await ledger.recordRestriction({
      epoch: 1, op_id: "delete", op_type: "DELETE_ORDER", payload: { order_id: input.orderId, generation: 2 },
    });
    original = { seq: entry.seq, headHash: entry.entry_hash };
    await ledger.recordRestriction({
      epoch: 1, op_id: "later", op_type: "WITHDRAW_COPY", payload: { copy_id: "later" },
    });
  }
  if (input.op === "delete") {
    if (original) assert.deepEqual(input.ledger, original);
    assert.equal(input.vendorOrderId, "fixture");
    assert.equal(input.ledger.seq, 1);
    assert.match(input.ledger.headHash, /^[0-9a-f]{64}$/);
  }
  const folder = process.env.WRONG_ORDER ? "other" : input.orderId;
  const results = {
    prepare: {
      artworkUrl: `https://synthetic.r2.cloudflarestorage.com/media-staging-abcdef/drills/123-2/orders/${folder}/artwork.jpg`,
      artworkSha256: "a".repeat(64),
      artworkExpiresAt: new Date(Date.now() + 172800000).toISOString(),
    },
    begin: { generation: process.env.FAIL_CHILD === "generation" ? 1 : 2 },
    delete: {
      ticketId: "fixture", expectedCompletionDays: 30, objects_and_versions_absent: true,
      receipt_provisional_while_vendor_outstanding: !process.env.FAIL_RECEIPT,
    },
    cleanup: {},
  };
  return { requests: { logA: input.op === "begin" ? 0 : 2, postgres: input.op === "cleanup" ? 0 : 3 }, result: results[input.op] };
});
const checks = await run["drill-08-deletion-active-worker"]().finally(cleanup);
console.log(JSON.stringify({ checks, calls, requests }));
