import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Client, type QueryResult } from "pg";
import { readStorageConfig } from "../../src/config/index.js";
import { Checkpoints } from "../../src/ledger/checkpoint.js";
import { entryKey, toWitness } from "../../src/ledger/protocol.js";
import { sha256Hex } from "../../src/ledger/wal.js";
import { verifyEdge } from "./edge.js";
import { open, requests, started } from "./stores.js";

const race = "drill-03-concurrent-withdraw";
const loss = "drill-05-primary-destruction-baseline";
export const scan = "drill-10-scan-matrix-dr-restore";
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

async function connected<T>(database: string, work: (query: Query) => Promise<T>): Promise<T> {
  guardPostgres();
  const client = new Client({
    host: "127.0.0.1", database, application_name: "staging-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT, port: Number(env.PGPORT), user: "postgres",
    connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 6000,
  });
  // Idle sockets can fail while another session is working. Leave the
  // runner alive to release both the drill database and provider objects.
  let disconnected = false;
  client.on("error", () => { disconnected = true; });
  const query: Query = (sql, values) => {
    if (disconnected) throw new Error("Postgres disconnected");
    const cleanup = sql.startsWith("DROP DATABASE ");
    assert(Date.now() - started < (cleanup ? 500_000 : 440_000) && requests.postgres < (cleanup ? 110 : 100));
    requests.postgres++;
    return client.query(sql, values);
  };
  await client.connect();
  try {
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
  return connected("drills", async query => {
    await query("CREATE TEMP TABLE editions (id text PRIMARY KEY, bundle text, status text NOT NULL)");
    const publisher = open(race).ledger;
    const grant = pointer("race");
    await query("INSERT INTO " + table + " VALUES ('race', 'prior', 'open')");
    const { entry } = await publisher.proposeGrant(grant);
    const playback = () => query("SELECT bundle FROM " + table + " WHERE id='race' AND status='open'");
    assert.deepEqual((await playback()).rows, [{ bundle: "prior" }]);
    const checkRestricted = async () => {
      const attempt = await query("UPDATE " + table + " SET bundle='uncommitted' WHERE id='race' AND status='open'");
      assert.equal(attempt.rowCount, 0);
      assert.deepEqual((await playback()).rows, []);
    };
    const blocker = open(race, undefined, {
      primaryHook: {
        async markPendingDurable() {
          assert.equal(await blocker.logA.get(entryKey(entry.seq + 1)), null);
          assert.equal((await query("UPDATE " + table + " SET status='pending' WHERE status='open'")).rowCount, 1);
          await checkRestricted();
        },
        async finalizeRestriction(_type, _payload, seq) {
          assert.equal(seq, entry.seq + 1);
          await checkRestricted();
          const commit = await publisher.commitGrant({ epoch: 1, op_id: grant.op_id, ref_seq: entry.seq });
          assert(commit.witnessed && commit.entry.seq === seq + 1);
          // A sequenced pointer must activate without reopening playback.
          const activated = await query("UPDATE " + table + " SET bundle=$1 WHERE id='race' RETURNING status",
            [grant.payload.bundle_sha256]);
          assert.deepEqual(activated.rows, [{ status: "pending" }]);
          assert.deepEqual((await playback()).rows, []);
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
    await checkRestricted();
    assert.deepEqual((await query("SELECT * FROM " + table)).rows, [{ id: "race", bundle: grant.payload.bundle_sha256, status: "withdrawn" }]);
    return { withdrawal_wins: true, primary_restricted: true };
  });
}

async function schema(query: Query) {
  await query("CREATE TABLE editions (id text PRIMARY KEY, bundle text NOT NULL, withdrawn boolean NOT NULL)");
  await query("CREATE TABLE cards (hash text PRIMARY KEY, edition text REFERENCES editions(id))");
}

const cardHash = (id: string) => sha256Hex("card-" + id);
async function verifyCards(query: Query) {
  // Read and validate every mapping, including denied cards. A missing
  // mapping, missing bundle or unknown edition is not a withdrawal.
  const { rows } = await query(
    "SELECT hash AS credential_hash, edition AS edition_id, bundle AS bundle_sha256, withdrawn " +
    "FROM cards LEFT JOIN editions ON cards.edition=editions.id ORDER BY edition");
  assert.deepEqual(rows, ["after", "before", "early", "late"].map(id => ({
    credential_hash: cardHash(id), edition_id: id, bundle_sha256: sha256Hex(id),
    withdrawn: id === "early" || id === "late",
  })));
  const active = await query("SELECT bundle FROM cards JOIN editions ON edition=id WHERE NOT withdrawn ORDER BY edition");
  assert.deepEqual(active.rows, ["after", "before"].map(id => ({ bundle: sha256Hex(id) })));
  return rows;
}

async function seed(query: Query, drill: string) {
  await schema(query);
  const { ledger } = open(drill);
  for (const id of ["before", "early", "after", "late"]) {
    const denied = id === "early" || id === "late";
    const mapping = {
      epoch: 1, op_id: "map-" + id, op_type: "CREDENTIAL_MAPPED" as const,
      payload: { credential_hash: cardHash(id), edition_id: id },
    };
    for (const grant of [pointer(id), mapping]) {
      const { entry } = await ledger.proposeGrant(grant);
      assert((await ledger.commitGrant({ epoch: 1, op_id: grant.op_id, ref_seq: entry.seq })).witnessed);
    }
    if (denied) assert((await ledger.recordRestriction(withdraw(id))).witnessed);
    await query("INSERT INTO editions VALUES ($1,$2,$3)", [id, sha256Hex(id), String(denied)]);
    await query("INSERT INTO cards VALUES ($1,$2)", [cardHash(id), id]);
    if (id === "early") assert.equal((await ledger.writeBaselineCheckpoint(1, "base")).seq, 11);
  }
  await verifyCards(query);
}

async function rebuild(query: Query, drill: string) {
  assert.equal((await query("SELECT to_regclass('public.cards') AS cards")).rows[0].cards, null);
  await schema(query);
  let fallback = false;
  const { ledger, logA, witnessB } = open(drill, undefined, {
    readOnly: true, onCacheEvent(event) { if (event.kind === "read") fallback = true; },
  });
  assert(await logA.get("checkpoint-index/latest.json"));
  const state = await ledger.reconstruct();
  assert(!fallback);
  // Keep every manifest field and segment intact. Only the signature
  // differs between the accepted checkpoint and the negative control.
  const { cipher, checkpoints } = readStorageConfig(env);
  const reader = new Checkpoints(logA, cipher, { ...checkpoints, privateKey: undefined });
  const proposal = await ledger.findProposalForOp("base");
  const payload = await ledger.getProposalPayload("base");
  assert(proposal && payload && typeof payload.signature === "string");
  await reader.load(payload, proposal, state.witnessedSeq);
  const signature = Buffer.from(payload.signature, "base64");
  signature[0] = signature[0]! ^ 1;
  await assert.rejects(reader.load({ ...payload, signature: signature.toString("base64") }, proposal, state.witnessedSeq),
    /Invalid signed checkpoint/);
  assert.equal(state.witnessedSeq, 20);
  assert.equal(state.logASeq, 20);
  assert.deepEqual(await witnessB.getHead(), toWitness(JSON.parse((await logA.get(entryKey(20)))!.body)));
  assert.deepEqual([...state.withdrawnEditions].sort(), ["early", "late"]);
  await query("BEGIN");
  for (const [id, edition] of state.editions) {
    await query("INSERT INTO editions VALUES ($1,$2,$3)", [id, edition.bundle_sha256, String(state.withdrawnEditions.has(id))]);
  }
  for (const [hash, card] of state.credentialMappings) {
    await query("INSERT INTO cards VALUES ($1,$2)", [hash, String(card.edition_id)]);
  }
  await query("COMMIT");
  return { ledger_seq: state.witnessedSeq, release_epoch: state.epoch };
}

// Drop only the fresh database we created. The job's control database
// stays connected and confirms destruction before the second CREATE.
async function restoredCards(drill: typeof loss | typeof scan) {
  return connected("drills", async admin => {
    const name = "drill_" + randomUUID().replaceAll("-", "");
    const oid = async () => (await admin("SELECT oid FROM pg_database WHERE datname=$1", [name])).rows[0]?.oid;
    let first: number | undefined;
    async function fresh<T>(work: (db: string) => Promise<T>) {
      try {
        await admin("CREATE DATABASE " + name + " TEMPLATE template0");
        const current = await oid();
        assert(current && current !== first);
        first = current;
        return await work(name);
      } finally {
        const drop = "DROP DATABASE IF EXISTS " + name + " WITH (FORCE)";
        try {
          await admin(drop);
        } catch (error) {
          // The control connection or the acknowledgement may have gone.
          await connected("drills", fresh => fresh(drop));
          throw error;
        }
        assert.equal(await oid(), undefined);
      }
    }
    await fresh(db => connected(db, query => seed(query, drill)));
    return fresh(async db => {
      const head = await connected(db, query => rebuild(query, drill));
      // A new session must resolve from the persisted rows alone.
      const cards = await connected(db, verifyCards);
      return { ...head, cards };
    });
  });
}

async function restore() {
  await restoredCards(loss);
  return {
    signed_baseline_restored: true, suffix_replayed: true, withdrawals_retained: true,
    primary_rebuilt_after_loss: true, active_cards_resolve: true,
  };
}

export async function publishRestoredCards() {
  const { ledger_seq, release_epoch, cards } = await restoredCards(scan);
  return verifyEdge({ epoch: release_epoch, seq: ledger_seq }, cards);
}

// The staging job always supplies PGHOST. Local store-only fixtures can
// omit Postgres, in which case they produce no database evidence.
export const databaseDrills = env.GITHUB_ACTIONS === "true" || env.PGHOST !== undefined
  ? { [race]: concurrentWithdraw, [loss]: restore,
    ...(env.GITHUB_ACTIONS === "true" || env.EDGE_PUBLIC_BASE_URL !== undefined ? { [scan]: publishRestoredCards } : {}) } : {};
