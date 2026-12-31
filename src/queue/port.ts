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
  redriveConflicts: number;
  stuck: number;
  oldestPendingSeconds: number;
}

export interface QueuePort {
  /** False means a matching job already exists. */
  enqueue(task: PrintTask): Promise<boolean>;
  schedule(task: PrintTask, at: Date): Promise<boolean>;
  /** Only never-started jobs can be withdrawn. Use print.cancel for a vendor order. */
  cancel(task: PrintTask): Promise<boolean>;
  stats(): Promise<QueueStats>;
}

export interface PrintAttempt {
  replay: boolean;
  redriven?: boolean;
  reportWarning?(): void;
  beforeRequest(): Promise<void>;
  /** Start HTTP synchronously under the final vendor cooldown check. */
  dispatch?<T>(start: () => Promise<T>): Promise<T>;
}

/** Return the next poll time to continue reconciliation without an acknowledgement gap. */
export type PrintHandler = (task: PrintTask, key: string, signal: AbortSignal, attempt: PrintAttempt) => Promise<void | Date>;

export function printKey(task: PrintTask): string {
  const parsed = PrintTaskSchema.safeParse(task);
  if (!parsed.success) throw new Error("Invalid print task");
  const { orderId, generation, type } = parsed.data;
  return createHash("sha256").update(JSON.stringify([orderId, generation, type])).digest("hex");
}

export const priority = {
  "print.reconcile": 0, "print.submit": 1, "print.vendor-deletion": 2, "print.cancel": 3,
} as const;
