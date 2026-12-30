import { createHash } from "node:crypto";
import { z } from "zod";

// Only opaque references belong in Postgres, including the dead-letter queue.
export const PrintTaskSchema = z.object({
  orderId: z.string().min(1),
  generation: z.number().int().positive().safe(),
  type: z.enum(["print.submit", "print.reconcile", "print.cancel", "print.vendor-deletion"]),
  vendor: z.enum(["prodigi", "cardly"]),
}).strict();

export type PrintTask = z.infer<typeof PrintTaskSchema>;
export type Vendor = PrintTask["vendor"];
export interface QueueStats {
  pending: number;
  active: number;
  retrying: number;
  dead: number;
  stuck: number;
  oldestPendingSeconds: number;
}

export interface QueuePort {
  /** False means a matching job already exists. */
  enqueue(task: PrintTask): Promise<boolean>;
  schedule(task: PrintTask, at: Date): Promise<boolean>;
  /** Only pending jobs can be withdrawn. Use print.cancel for a vendor order. */
  cancel(task: PrintTask): Promise<boolean>;
  stats(): Promise<QueueStats>;
}

/** Return the next poll time to continue reconciliation without an acknowledgement gap. */
export type PrintHandler = (task: PrintTask, key: string, signal: AbortSignal) => Promise<void | Date>;

export function printKey(task: PrintTask): string {
  const { orderId, generation, type } = PrintTaskSchema.parse(task);
  return createHash("sha256").update(JSON.stringify([orderId, generation, type])).digest("hex");
}
