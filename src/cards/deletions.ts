import { z } from "zod";
import { RecoveryFailClosedError, type TwoPhaseLedger } from "../ledger/wal.js";

const requestSchema = z.tuple([z.string().regex(/^[A-Za-z0-9_-]{1,150}$/), z.number().int().positive().safe()]);

/** The same shape as `AppendDeleteOrder` in rapt-private (`src/db/deletion-store.ts`). */
export type AppendDeleteOrder = (orderId: string, orderGeneration: number) => Promise<{ ledgerSeq: number; headHash: string }>;

/**
 * Records that the media of an order is being deleted. Answers only once Log A and Witness B both have it, and with the same
 * entry each time, because rapt-private removes the files on the strength of that answer.
 *
 * `onFailure` gets the operation's id and the class of the error, and nothing it said.
 */
export function deleteOrderIn(
  ledger: Pick<TwoPhaseLedger, "findGrant" | "recordRestriction">, onFailure: (opId: string, failure: string) => void = () => {},
): AppendDeleteOrder {
  const append: AppendDeleteOrder = async (orderId, orderGeneration) => {
    const op_id = opIdOf(orderId, orderGeneration);
    // The epoch at which the ledger stands. A repeat under a later one finds the first entry.
    const { epoch } = await ledger.findGrant(op_id);
    const { entry, witnessed } = await ledger.recordRestriction({ epoch, op_id, op_type: "DELETE_ORDER", payload: { order_id: orderId } });
    // It does not throw for this: what it is made for, a withdrawal, counts from Log A on.
    if (!witnessed) throw new RecoveryFailClosedError("The deletion is not witnessed yet");
    return { ledgerSeq: entry.seq, headHash: entry.entry_hash };
  };
  return async (...request) => {
    const isReadable = requestSchema.safeParse(request).success;
    try {
      if (!isReadable) throw new TypeError("Not a deletion of an order");
      return await append(...request);
    } catch (error) {
      try {
        onFailure(isReadable ? opIdOf(...request) : "unreadable", error instanceof Error ? error.constructor.name : "unknown");
      } catch { /* The caller gets the first error. */ }
      throw error;
    }
  };
}

const opIdOf = (orderId: string, orderGeneration: number) => `delete-order-${orderId}-${orderGeneration}`;
