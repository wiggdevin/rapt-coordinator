import type { PrintJob } from "../contract/jan-v1-contract.js";
import type { PrintHandler, PrintTask, QueuePort, Vendor } from "../queue/port.js";
import type { PrintCancelResult, PrintFulfillmentAdapter, PrintOrderResult, PrintVendorDeletionResult } from "./adapter.js";

export class PrintRouter {
  constructor(
    private readonly primary: PrintFulfillmentAdapter,
    private readonly fallback?: PrintFulfillmentAdapter,
    private readonly enabled = process.env.PRINT_FALLBACK_VENDOR,
  ) {
    if (primary.vendor !== "prodigi" || (fallback && fallback.vendor !== "cardly"))
      throw new Error("Invalid print adapters");
  }

  route(job: PrintJob): Vendor {
    if (job.fulfillment_mode !== "direct_gift_mail" || job.recipient.country_code.toUpperCase() !== "US")
      return "prodigi";
    if (this.enabled !== "cardly" || !this.fallback) throw new Error("US direct gift mail disabled");
    return "cardly";
  }

  /** Existing orders stay pinned, even after disabling new fallback submissions. */
  adapter(vendor: Vendor) {
    if (vendor === "prodigi") return this.primary;
    if (!this.fallback) throw new Error("Missing fallback adapter");
    return this.fallback;
  }

  quote(job: PrintJob) {
    return this.adapter(this.route(job)).quote(job);
  }
}

export interface DeletionRecord extends PrintVendorDeletionResult {
  recordedAt: string;
  nextAction: "request_ticket" | "await_vendor_proof" | "check_remaining_copies";
}

/** Implement in the private order store. All reads and writes must fence on generation. */
export interface PrintStore {
  loadForSubmission(task: PrintTask): Promise<PrintJob>;
  order(task: PrintTask): Promise<PrintOrderResult | null>;
  recordOrder(task: PrintTask, order: PrintOrderResult): Promise<void>;
  recordCancellation(task: PrintTask, result: PrintCancelResult): Promise<void>;
  recordDeletion(task: PrintTask, record: DeletionRecord): Promise<void>;
}

function pending(order: PrintOrderResult) {
  return order.status === "accepted" || order.status === "in_production";
}

export function printHandler(router: PrintRouter, store: PrintStore, queue: QueuePort, pollMs = 3600000): PrintHandler {
  return async (task, key, signal) => {
    const adapter = router.adapter(task.vendor);
    let order = await store.order(task);
    if (order && order.vendor !== task.vendor) throw new Error("Vendor mismatch");
    signal.throwIfAborted();
    if (task.type === "print.submit") {
      if (!order) {
        const job = await store.loadForSubmission(task);
        if (router.route(job) !== task.vendor) throw new Error("Incorrect print route");
        signal.throwIfAborted();
        order = await adapter.submit(job, key);
        await store.recordOrder(task, order);
      }
      // A crash after recording the order re-enters here without resubmitting.
      if (pending(order)) await queue.schedule({ ...task, type: "print.reconcile" }, new Date(Date.now() + pollMs));
      return;
    }
    if (!order) throw new Error("Missing vendor order");
    const { vendorOrderId: id, clientOrderId } = order;
    switch (task.type) {
      case "print.reconcile": {
        if (!pending(order)) return;
        const current = adapter.lookupByVendorId
          ? await adapter.lookupByVendorId(id, clientOrderId) : await adapter.lookup(clientOrderId);
        if (!current || current.vendorOrderId !== id) throw new Error("Cannot reconcile vendor order");
        await store.recordOrder(task, current);
        if (pending(current)) return new Date(Date.now() + pollMs);
        return;
      }
      case "print.cancel":
        await store.recordCancellation(task, await adapter.cancel(id));
        return;
      case "print.vendor-deletion": {
        const deletion = await adapter.requestDeletion(id);
        if (deletion.vendorOrderId !== id || deletion.vendor !== task.vendor ||
            (deletion.status === "confirmed" && !deletion.proofReference?.trim()))
          throw new Error("Invalid vendor deletion evidence");
        await store.recordDeletion(task, {
          ...deletion, recordedAt: new Date().toISOString(),
          nextAction: deletion.status === "confirmed" ? "check_remaining_copies"
            : deletion.ticketId ? "await_vendor_proof" : "request_ticket",
        });
      }
    }
  };
}
