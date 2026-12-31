import assert from "node:assert/strict";
import { Client, type QueryResult } from "pg";
import { entryKey, toWitness } from "../../src/ledger/protocol.js";
import { sha256Hex } from "../../src/ledger/wal.js";
import { open, requests, started } from "./stores.js";

const race = "drill-03-concurrent-withdraw";
const loss = "drill-05-primary-destruction-baseline";
const env = process.env;
const table = "pg_temp.editions";

export function guardPostgres() {
  assert.equal(env.PGHOST, "127.0.0.1");
  assert.equal(env.PGUSER, "postgres");
  assert.equal(env.PGDATABASE, "drills");
  assert.match(env.PGPORT!, /^[1-9]\d{0,4}$/);
  assert(Number(env.PGPORT) <= 65535);
}

type Query = (sql: string, values?: string[]) => Promise<QueryResult>;

async function primary<T>(work: (query: Query) => Promise<T>): Promise<T> {
  guardPostgres();
  // No connection string or hosted fallback. Every row belongs to this
  // session, and even a failed drill drops all its state on disconnect.
  const client = new Client({
    host: "127.0.0.1", database: "drills", port: Number(env.PGPORT), user: "postgres",
    connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 6000,
  });
  const query: Query = (sql, values) => {
    assert(Date.now() - started < 440_000 && requests.postgres < 100);
    requests.postgres++;
    return client.query(sql, values);
  };
  await client.connect();
  try {
    await query("CREATE TEMP TABLE editions (id text PRIMARY KEY, bundle text, status text NOT NULL)");
    return await work(query);
  } finally {
    await client.end();
  }
}

function pointer(id: string) {
  return {
    epoch: 1, op_id: "publish-" + id, op_type: "EDITION_POINTER_SET" as const,
    payload: {
      edition_id: id, bundle_sha256: sha256Hex(id), release_epoch: 1,
      publication_rev: 1, min_shell_version: "1.0.0", approval_id: "approve-" + id,
    },
  };
}
function withdraw(id: string) {
  return { epoch: 1, op_id: "withdraw-" + id, op_type: "WITHDRAW_EDITION" as const, payload: { edition_id: id } };
}

// A stale publication races a withdrawal. Let it finish inside the
// durable hook after Witness B acknowledges the restriction but before
// the primary finalizes it. Neither the pending nor final row may reopen.
async function concurrentWithdraw() {
  return primary(async query => {
    const publisher = open(race).ledger;
    const grant = pointer("race");
    await query("INSERT INTO " + table + " VALUES ('race', null, 'open')");
    const { entry } = await publisher.proposeGrant(grant);
    const activate = () => query("UPDATE " + table + " SET bundle=$1 WHERE id='race' AND status='open'",
      [grant.payload.bundle_sha256]);
    const blocker = open(race, undefined, {
      primaryHook: {
        async markPendingDurable() {
          assert.equal((await query("UPDATE " + table + " SET status='pending' WHERE status='open'")).rowCount, 1);
        },
        async finalizeRestriction(_type, _payload, seq) {
          assert.equal(seq, entry.seq + 1);
          const commit = await publisher.commitGrant({ epoch: 1, op_id: grant.op_id, ref_seq: entry.seq });
          assert(commit.witnessed && commit.entry.seq === seq + 1);
          assert.equal((await activate()).rowCount, 0);
          assert.equal((await query("UPDATE " + table + " SET status='withdrawn' WHERE status='pending'")).rowCount, 1);
        },
      },
    });
    assert((await blocker.ledger.recordRestriction(withdraw("race"))).witnessed);
    const cold = open(race);
    const state = await cold.ledger.audit();
    assert(state.withdrawnEditions.has("race") && !state.editions.has("race"));
    assert.equal((await cold.ledger.getDecision(grant.op_id))?.record.decision, "COMMIT");
    assert.equal((await cold.witnessB.getHead())?.seq, 3);
    assert.equal((await activate()).rowCount, 0);
    assert.deepEqual((await query("SELECT * FROM " + table)).rows, [{ id: "race", bundle: null, status: "withdrawn" }]);
    return { withdrawal_wins: true, primary_restricted: true };
  });
}

async function seed(query: Query) {
  const { ledger } = open(loss);
  async function publish(id: string) {
    const grant = pointer(id);
    const { entry } = await ledger.proposeGrant(grant);
    assert((await ledger.commitGrant({ epoch: 1, op_id: grant.op_id, ref_seq: entry.seq })).witnessed);
    await query("INSERT INTO " + table + " VALUES ($1,$2,'open')", [id, grant.payload.bundle_sha256]);
  }
  async function restrict(id: string) {
    assert((await ledger.recordRestriction(withdraw(id))).witnessed);
    await query("INSERT INTO " + table + " VALUES ($1,null,'withdrawn')", [id]);
  }
  await publish("before");
  await restrict("early");
  const checkpoint = await ledger.writeBaselineCheckpoint(1, "base");
  assert.equal(checkpoint.seq, 5);
  await publish("after");
  await restrict("late");
  assert.equal((await query("SELECT * FROM " + table)).rowCount, 4);
  await query("DROP TABLE " + table);
  assert.equal((await query("SELECT to_regclass('pg_temp.editions') AS relation")).rows[0].relation, null);
}

// Destroy the whole drill primary. Recreate it in a new database session
// using a cold verification-only ledger, with no saved rows or signing key.
async function restore() {
  await primary(seed);
  return primary(async query => {
    let fallback = false;
    const { ledger, logA, witnessB } = open(loss, undefined, {
      readOnly: true, onCacheEvent(event) { if (event.kind === "read") fallback = true; },
    });
    assert(await logA.get("checkpoint-index/latest.json"));
    const state = await ledger.reconstruct();
    assert(!fallback);
    assert.equal(state.witnessedSeq, 8);
    assert.equal(state.logASeq, 8);
    assert.deepEqual(await witnessB.getHead(), toWitness(JSON.parse((await logA.get(entryKey(8)))!.body)));
    assert.deepEqual([...state.withdrawnEditions].sort(), ["early", "late"]);
    for (const [id, edition] of state.editions) {
      await query("INSERT INTO " + table + " VALUES ($1,$2,'open')", [id, edition.bundle_sha256]);
    }
    for (const id of state.withdrawnEditions) {
      await query("INSERT INTO " + table + " VALUES ($1,null,'withdrawn') ON CONFLICT (id) DO UPDATE SET status='withdrawn'", [id]);
    }
    assert.deepEqual((await query("SELECT * FROM " + table + " ORDER BY id")).rows, [
      { id: "after", bundle: sha256Hex("after"), status: "open" },
      { id: "before", bundle: sha256Hex("before"), status: "open" },
      { id: "early", bundle: null, status: "withdrawn" },
      { id: "late", bundle: null, status: "withdrawn" },
    ]);
    return { signed_baseline_restored: true, suffix_replayed: true, withdrawals_retained: true };
  });
}

// The staging job always supplies PGHOST. Local store-only fixtures can
// omit Postgres, in which case they produce no database evidence.
export const databaseDrills = env.GITHUB_ACTIONS === "true" || env.PGHOST !== undefined
  ? { [race]: concurrentWithdraw, [loss]: restore } : {};
