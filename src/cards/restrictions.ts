import { z } from "zod";
import type { TwoPhaseLedger } from "../ledger/wal.js";

const requestSchema = z.tuple([z.string().regex(/^[A-Za-z0-9_-]{1,150}$/), z.number().int().positive().safe()]);

type Recorded = { ledgerSeq: number; headHash: string };
/** The same shape as `AppendDeleteOrder` in rapt-private (`src/db/deletion-store.ts`). */
export type AppendDeleteOrder = (orderId: string, orderGeneration: number) => Promise<Recorded>;
/** `round` is 1, and one more for each time that somebody switched the card back on. Another round is another withdrawal. */
export type AppendWithdrawCopy = (copyId: string, round: number) => Promise<Recorded>;
type Ledger = Pick<TwoPhaseLedger, "checkGrant" | "findGrant" | "recordRestriction" | "witnessEntry">;
/** Gets the operation's id and the class of the error, and nothing it said. */
type OnFailure = (opId: string, failure: string) => void;

/** Records that the media of an order is being deleted. rapt-private removes the files on the strength of the answer. */
export const deleteOrderIn = (ledger: Ledger, onFailure?: OnFailure): AppendDeleteOrder =>
  recorder(ledger, "a deletion of an order", "delete-order", (order_id) => ({ op_type: "DELETE_ORDER", payload: { order_id } }), onFailure);

/** Records that a card is off, so that it stays off when the database is rebuilt. rapt-private has switched it off before. */
export const withdrawCopyIn = (ledger: Ledger, onFailure?: OnFailure): AppendWithdrawCopy =>
  recorder(ledger, "a withdrawal of a card", "withdraw-copy", (copy_id) => ({ op_type: "WITHDRAW_COPY", payload: { copy_id } }), onFailure);

/** Answers only once Log A and Witness B both have the entry, and with the same one each time. */
function recorder(
  ledger: Ledger, what: string, prefix: string,
  entryOf: (id: string) => Pick<Parameters<TwoPhaseLedger["recordRestriction"]>[0], "op_type" | "payload">, onFailure: OnFailure = () => {},
) {
  const append = async (op_id: string, id: string): Promise<Recorded> => {
    // The epoch at which the ledger stands. A repeat under a later one finds the first entry.
    const { epoch } = await ledger.findGrant(op_id);
    const { entry, witnessed } = await ledger.recordRestriction({ epoch, op_id, ...entryOf(id) });
    // To the ledger, a restriction counts from Log A on, so it gives B only a moment. Here B has to have it, however long that takes.
    if (!witnessed) await ledger.witnessEntry(entry);
    // Somebody may have found the ledger broken meanwhile.
    await ledger.checkGrant();
    return { ledgerSeq: entry.seq, headHash: entry.entry_hash };
  };
  return async (...request: [id: string, number: number]): Promise<Recorded> => {
    const opId = requestSchema.safeParse(request).success ? `${prefix}-${request[0]}-${request[1]}` : null;
    try {
      if (opId === null) throw new TypeError(`Not ${what}`);
      return await append(opId, request[0]);
    } catch (error) {
      try {
        onFailure(opId ?? "unreadable", error instanceof Error ? error.constructor.name : "unknown");
      } catch { /* The caller gets the first error. */ }
      throw error;
    }
  };
}
