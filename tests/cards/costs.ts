import { randomUUID } from "node:crypto";
import { CardLedger } from "../../src/cards/ledger.js";
import { deleteOrderIn, withdrawCopyIn } from "../../src/cards/restrictions.js";
import { createStoresFromEnv, type StorageEnvironment } from "../../src/config/index.js";
import { canonicalJson, sha256Hex, TwoPhaseLedger } from "../../src/ledger/wal.js";
import type { StorageRuntime } from "../../src/storage/s3.js";

/** The numbers-only file for the staging gate. Limits in docs/ops/ledger-thresholds.json. */
export interface CardCosts {
  cards: number;
  records: number;
  batch_ms: number;
  card_p50_ms: number;
  card_max_ms: number;
  withdrawal_ms: number;
  deletion_ms: number;
  start_ms: number;
  checkpoint_ms: number;
  start_after_checkpoint_ms: number;
}

/**
 * Times what the card worker asks of the ledger, in the order in which it does: one grant after the other, as rapt-private's worker sends
 * them. Each `open` is a process that has read nothing yet. Throws unless a last one finds exactly what was recorded.
 */
export async function measureCards(env: StorageEnvironment, cards: number, runtime?: StorageRuntime): Promise<CardCosts> {
  const open = () => {
    const { logA, witnessB, cipher, checkpoints } = createStoresFromEnv(env, runtime);
    return new TwoPhaseLedger(logA, witnessB, { cipher, checkpoints });
  };
  const timed = async (work: () => Promise<unknown>) => {
    const from = performance.now();
    await work();
    return Math.ceil(performance.now() - from);
  };
  const copy = (n: number) => `copy-${n}`;
  const secret = (n: number) => sha256Hex(`synthetic ${n}`);

  const ledger = open();
  const worker = new CardLedger(ledger);
  const batch = { batch_id: "batch-1", edition_id: "edition-1", key_id: "key-1", size: cards };
  const card = (n: number) => ({ credential_hash: secret(n), copy_id: copy(n), order_id: "order-1", edition_id: "edition-1", batch_id: "batch-1" });
  const batch_ms = await timed(() => worker.record({ opId: "batch-1", opType: "BATCH_MINTED", payload: batch }));
  const each: number[] = [];
  for (let n = 1; n <= cards; n++) {
    each.push(await timed(() => worker.record({ opId: `card-${n}`, opType: "CREDENTIAL_MAPPED", payload: card(n) })));
  }
  const withdrawal_ms = await timed(() => withdrawCopyIn(ledger)(copy(1), 1));
  const deletion_ms = await timed(() => deleteOrderIn(ledger)("order-2", 1));

  const started = async () => {
    const next = open();
    let at = { witnessedSeq: 0, coveredSeq: 0 };
    const ms = await timed(async () => { at = await next.checkpointPosition(); });
    return { ms, ...at };
  };
  const first = await started();
  const checkpoint_ms = await timed(() => open().writeBaselineCheckpoint(0, `checkpoint-${randomUUID()}`));
  const second = await started();
  if (first.coveredSeq !== 0 || second.coveredSeq < first.witnessedSeq) throw new Error("The checkpoint does not cover the cards");

  const last = open();
  await last.audit();
  const state = await last.reconstruct();
  const found = [Object.fromEntries(state.batches), Object.fromEntries(state.credentialMappings), [...state.withdrawnCopies], [...state.deletedOrders]];
  const cardsBySecret = Object.fromEntries(Array.from({ length: cards }, (_, i) => [secret(i + 1), card(i + 1)]));
  if (canonicalJson(found) !== canonicalJson([{ "batch-1": batch }, cardsBySecret, [copy(1)], ["order-2"]])) {
    throw new Error("The ledger does not have what was recorded");
  }
  each.sort((a, b) => a - b);
  return {
    cards, records: first.witnessedSeq, batch_ms, card_p50_ms: each[Math.floor((cards - 1) / 2)]!, card_max_ms: each.at(-1)!,
    withdrawal_ms, deletion_ms, start_ms: first.ms, checkpoint_ms, start_after_checkpoint_ms: second.ms,
  };
}
