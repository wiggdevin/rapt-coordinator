// A signed ledger of a given size on the fake stores, with every storage request
// attributed to the operation that sent it.
//
// The history holds one open proposal at every size. Each unresolved proposal
// costs a cold load two more requests, so these budgets assume that abandoned
// proposals do not pile up as the ledger grows.
import { AsyncLocalStorage } from "node:async_hooks";
import { generateKeyPairSync } from "node:crypto";
import { createStoresFromEnv } from "../../src/config/index.js";
import type { GrantingOpType, LogAEntry } from "../../src/contract/jan-v1-contract.js";
import { entryKey, toWitness } from "../../src/ledger/protocol.js";
import { canonicalJson, decisionKey, sha256Hex, TwoPhaseLedger, type CheckpointKeys } from "../../src/ledger/wal.js";
import { fakeStores, runtime } from "../storage/fakes.js";

export interface Call {
  operation: string;
  method: string;
  /** Object key, or the prefix for a LIST. */
  key: string;
  witness: boolean;
}

interface Hold {
  operation: string;
  at: (call: Call) => boolean;
  reached: () => void;
  released: Promise<void>;
}

/** Production op_ids are UUIDs. Their length sets the size of a checkpoint. */
export function uuid(label: string) {
  const h = sha256Hex(label);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The proposal left open when the checkpoint is written, at sequence 1. */
export const OPEN_PROPOSAL = uuid("open-proposal");

export async function seededLedger(size: number) {
  if (size % 5) throw new Error("size must be a multiple of 5");
  const { fake, env, cipher } = fakeStores();
  fake.pageSize = 1000; // The page size of both providers.
  const checkpoints: CheckpointKeys = { ledgerId: "budget", ...generateKeyPairSync("ed25519") };
  const now = runtime.now().toISOString();

  // History is written straight into the fakes. The checkpoint's full audit
  // below rejects it if any record, digest or chain link is wrong.
  let seq = 0;
  let prev_hash = "0".repeat(64);
  const put = (key: string, body: string) => fake.r2.set(key, { body, etag: `"${sha256Hex(body)}"` });
  const append = (fields: Pick<LogAEntry, "kind" | "op_id"> & Partial<LogAEntry>) => {
    const unsigned = { ...fields, epoch: 1, seq: ++seq, prev_hash, ts: now };
    const entry: LogAEntry = { ...unsigned, entry_hash: sha256Hex(canonicalJson(unsigned)) };
    prev_hash = entry.entry_hash;
    put(entryKey(seq), JSON.stringify(entry));
    fake.addVersion(`witness/${String(seq).padStart(20, "0")}.json`, canonicalJson(toWitness(entry)));
    return entry;
  };
  const propose = (op_id: string, op_type: GrantingOpType, payload: Record<string, unknown>) => {
    const body = cipher.encrypt(canonicalJson(payload), { op_id, op_type, epoch: 1 });
    const payload_sha256 = sha256Hex(body);
    const payload_blob_key = `payloads/${op_id}-${payload_sha256}.json`;
    put(payload_blob_key, body);
    return append({ kind: "PROPOSE", op_id, op_type, payload_sha256, payload_blob_key });
  };
  const decide = (op_id: string, kind: "COMMIT" | "ABORT", ref: { ref_seq: number } | { ref_intent_id: string }) => {
    const body = canonicalJson({ op_id, decision: kind, ...ref, decided_at: now });
    put(decisionKey(op_id), body);
    return append({ kind, op_id, ...ref, decision_hash: sha256Hex(body) });
  };
  // One proposal that stays open sits far below the checkpoint, at sequence 1.
  propose(OPEN_PROPOSAL, "REINSTATE_COPY", { copy_id: uuid("copy0.1") });
  // Then five entries a round: a committed grant, two withdrawals and an abort.
  for (let i = 0; i < size / 5; i++) {
    const grant = uuid("grant" + i);
    const proposal = i % 2
      ? propose(grant, "REINSTATE_COPY", { copy_id: uuid(`copy${i - 1}.0`) })
      : propose(grant, "CREDENTIAL_MAPPED", { credential_hash: sha256Hex("credential" + i), copy_id: uuid("mapped" + i) });
    decide(grant, "COMMIT", { ref_seq: proposal.seq });
    for (const half of [0, 1]) {
      append({ kind: "RESTRICT", op_id: uuid(`withdraw${i}.${half}`), op_type: "WITHDRAW_COPY", payload: { copy_id: uuid(`copy${i}.${half}`) } });
    }
    decide(uuid("aborted" + i), "ABORT", { ref_intent_id: uuid("intent" + i) });
  }
  // Markers that a failed DELETE left behind. Reading them one by one would show.
  for (const i of [0, 1, 2]) put(`pending/${uuid("grant" + i)}.json`, "pending");
  const boundary = seq;

  const tag = new AsyncLocalStorage<string>();
  const calls: Call[] = [];
  const net: { silentWitness: boolean; hold?: Hold } = { silentWitness: false };
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const list = url.searchParams.has("list-type") || url.searchParams.has("versions");
    const call: Call = {
      operation: tag.getStore() ?? "",
      method: list ? "LIST" : request.method,
      key: list ? url.searchParams.get("prefix")! : decodeURIComponent(url.pathname.split("/").slice(2).join("/")),
      witness: url.hostname === "witness.invalid",
    };
    calls.push(call);
    const hold = net.hold;
    if (hold && hold.operation === call.operation && hold.at(call)) {
      net.hold = undefined;
      hold.reached();
      await hold.released;
    }
    if (call.witness && net.silentWitness) {
      return new Promise((_, reject) => {
        const fail = () => reject(request.signal.reason);
        if (request.signal.aborted) fail();
        else request.signal.addEventListener("abort", fail, { once: true });
      });
    }
    return fake.fetch(request);
  };
  /** A new instance: nothing cached, nothing recovered. */
  const instance = () => {
    const stores = createStoresFromEnv(env, { ...runtime, fetch });
    return new TwoPhaseLedger(stores.logA, stores.witnessB, { cipher: stores.cipher, checkpoints });
  };

  // Checkpoint the history, then add a short fixed suffix of three entries.
  const issuer = instance();
  await issuer.writeBaselineCheckpoint(1, uuid("checkpoint"));
  await issuer.recordRestriction({ epoch: 1, op_id: uuid("suffix-withdraw"), op_type: "WITHDRAW_COPY", payload: { copy_id: uuid("suffix") } });
  const suffix = await issuer.proposeGrant({ epoch: 1, op_id: uuid("suffix-grant"), op_type: "REINSTATE_COPY", payload: { copy_id: uuid("suffix") } });
  await issuer.commitGrant({ epoch: 1, op_id: uuid("suffix-grant"), ref_seq: suffix.entry.seq });
  // Everything in Log A: the history, the checkpoint's two entries and the suffix.
  const entries = [...fake.r2.keys()].filter(key => key.startsWith("log/")).length;
  const segments = [...fake.r2.keys()].filter(key => key.startsWith("checkpoint-segments/")).length;

  const saved = { r2: [...fake.r2], writeIds: [...fake.writeIds], versions: [...fake.versions] };
  let operations = 0;
  return {
    size,
    segments,
    /** Sequence of the last entry the checkpoint covers. */
    boundary,
    entries,
    instance,
    /** Puts both stores back to the state right after seeding. */
    reset() {
      fake.r2.clear();
      for (const [key, value] of saved.r2) fake.r2.set(key, value);
      fake.writeIds.clear();
      for (const [key, value] of saved.writeIds) fake.writeIds.set(key, value);
      fake.versions.length = 0;
      for (const version of saved.versions) fake.versions.push(version);
      calls.length = 0;
      net.silentWitness = false;
      net.hold = undefined;
    },
    /** Returns only the requests sent by `work`, even while other work runs. */
    async measure(work: () => Promise<unknown>) {
      const operation = "measured-" + ++operations;
      await tag.run(operation, work);
      const sent = () => calls.filter(call => call.operation === operation);
      // A request that `work` did not await is still being signed when it returns.
      for (let seen = -1; seen !== sent().length;) {
        seen = sent().length;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return sent();
    },
    /** Runs `work` and pauses it at its first request matching `at`. */
    async startPaused<T>(at: (call: Call) => boolean, work: () => Promise<T>) {
      const reached = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      net.hold = { operation: "background", at, reached: reached.resolve, released: released.promise };
      const done = tag.run("background", work);
      // A failure before the pause must surface instead of hanging the test.
      await Promise.race([reached.promise, done.then(() => { throw new Error("Work finished without pausing"); })]);
      return { done, resume: released.resolve };
    },
    silenceWitness() { net.silentWitness = true; },
  };
}

export type SeededLedger = Awaited<ReturnType<typeof seededLedger>>;
