import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, requests } from "./stores.js";
import { workerDrills } from "./worker.js";

// Only the local test starts this entry point. No staging bridge or secrets.
assert(process.env.FAKE_PORT && process.env.PRODIGI_API_KEY === "synthetic");
const calls: string[] = [];
const run = workerDrills(async input => {
  assert.equal(input.orderId, "drill8-123-2");
  assert.equal(input.generation, 1);
  calls.push(input.op);
  appendFileSync(join(process.env.RUNNER_TEMP!, "ops"), input.op + "\n");
  if (input.op === process.env.FAIL_CHILD) throw new Error("Fixture failure");
  if (input.op === "delete") {
    assert.equal(input.vendorOrderId, "fixture");
    assert.equal(input.ledger.seq, 1);
    assert.match(input.ledger.headHash, /^[0-9a-f]{64}$/);
  }
  const results = {
    prepare: {
      artworkUrl: "https://example.invalid/print/test", artworkSha256: "a".repeat(64),
      artworkExpiresAt: new Date(Date.now() + 172800000).toISOString(),
    },
    begin: { generation: process.env.FAIL_CHILD === "generation" ? 1 : 2 },
    delete: {
      ticketId: "fixture", expectedCompletionDays: 30, objects_and_versions_absent: true,
      receipt_provisional_while_vendor_outstanding: !process.env.FAIL_RECEIPT,
    },
    cleanup: {},
  };
  return { requests: { logA: input.op === "begin" ? 0 : 2, postgres: 3 }, result: results[input.op] };
});
const checks = await run["drill-08-deletion-active-worker"]().finally(cleanup);
console.log(JSON.stringify({ checks, calls, requests }));
