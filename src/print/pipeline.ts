import type { PrintJob } from "../contract/jan-v1-contract.js";
import type { PrintHandler, PrintTask, QueuePort, Vendor } from "../queue/port.js";
import type { PrintCancelResult, PrintFulfillmentAdapter, PrintOrderResult, PrintVendorDeletionResult } from "./adapter.js";

import { PrintFailure, PrintHttpError, SubmissionRefused, UncertainCancel, unreadableReply } from "./http.js";
import { prepareProdigi } from "./prodigi.js";

export class PrintRouter {
  constructor(
    private readonly primary: PrintFulfillmentAdapter,
    private readonly fallback?: PrintFulfillmentAdapter,
    private readonly enabled = process.env.PRINT_FALLBACK_VENDOR,
  ) {
    if (primary.vendor !== "prodigi" || (fallback && fallback.vendor !== "cardly"))
      throw new PrintFailure("configuration");
  }

  route(job: PrintJob): Vendor {
    if (job.fulfillment_mode !== "direct_gift_mail" || job.recipient.country_code.trim().toUpperCase() !== "US") {
      prepareProdigi(job);
      return "prodigi";
    }
    if (this.enabled !== "cardly" || !this.fallback) throw new PrintFailure("configuration");
    return "cardly";
  }

  /** Existing orders stay pinned, even after disabling new fallback submissions. */
  adapter(vendor: Vendor) {
    if (vendor === "prodigi") return this.primary;
    if (!this.fallback) throw new PrintFailure("configuration");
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

export interface StoredOrder {
  order: PrintOrderResult;
  acceptedAt: Date;
  disposition: "active" | "cleanup";
}

export interface PrintSubmission {
  job: PrintJob;
  artworkExpiresAt: Date;
}

/** Keep the immutable binding even after deletion. Never recreate media on cleanup. */
export interface PrintStore {
  clientOrderId(task: PrintTask, signal: AbortSignal): Promise<string>;
  loadForSubmission(task: PrintTask, signal: AbortSignal): Promise<PrintSubmission | null>;
  canSubmit(task: PrintTask, signal: AbortSignal): Promise<boolean>;
  order(task: PrintTask, signal: AbortSignal): Promise<StoredOrder | null>;
  recordOrder(task: PrintTask, order: PrintOrderResult): Promise<StoredOrder>;
  recordCancellation(task: PrintTask, result: PrintCancelResult): Promise<void>;
  recordDeletion(task: PrintTask, record: DeletionRecord): Promise<void>;
}

const HOUR = 3600000;
const HORIZON = 21 * 24 * HOUR;

function pending(order: PrintOrderResult) {
  return order.status === "accepted" || order.status === "in_production";
}

function nextPoll(saved: StoredOrder, now: number) {
  const start = saved.acceptedAt.getTime();
  const age = now - start;
  if (!Number.isFinite(age) || age >= HORIZON) throw new PrintFailure("reconcile_horizon_exceeded");
  const interval = age < HOUR ? HOUR : age < 5 * HOUR ? 4 * HOUR : 12 * HOUR;
  return new Date(Math.min(start + HORIZON, now + interval));
}

function awaitingVisibility(order: PrintOrderResult) {
  return order.attention === "on_hold" || order.attention === "unknown_status";
}

function checkLifetime(expiry: Date) {
  if (!(expiry instanceof Date && expiry.getTime() - Date.now() >= 24 * HOUR))
    throw new PrintFailure("artwork_expiring");
}

export class AcceptancePending extends Error {
  constructor(readonly deadline?: number, readonly uncertainCancel?: UncertainCancel) { super("unresolved_acceptance"); }
}

export function printHandler(router: PrintRouter, store: PrintStore, queue: QueuePort): PrintHandler {
  return async (task, key, signal, attempt) => {
    const context = { signal, generation: task.generation, beforeRequest: attempt.beforeRequest, dispatch: attempt.dispatch };
    const adapter = router.adapter(task.vendor);
    let saved = await store.order(task, signal);
    signal.throwIfAborted();
    if (saved && saved.order.vendor !== task.vendor) throw new PrintFailure("order_mismatch");
    const refresh = async (binding: StoredOrder) => {
      const previous = binding.order;
      const { vendorOrderId: id, clientOrderId } = previous;
      let current: PrintOrderResult | null;
      try {
        current = adapter.lookupByVendorId
          ? await adapter.lookupByVendorId(id, clientOrderId, context) : await adapter.lookup(clientOrderId, context);
      } catch (error) {
        const missing = error instanceof PrintHttpError && error.status === 404;
        const rejected = error instanceof PrintHttpError && [400, 403].includes(error.status);
        if (!missing && (task.type !== "print.reconcile" || (!rejected && !unreadableReply(error)))) throw error;
        current = null;
      }
      if (!current && awaitingVisibility(previous)) return binding;
      if (!current && task.type === "print.reconcile")
        current = { ...previous, attention: previous.attention ?? "unknown_status" };
      if (!current || current.vendorOrderId !== id) throw new PrintFailure("order_mismatch");
      return store.recordOrder(task, current);
    };
    const checkAttention = (order: PrintOrderResult) => {
      if (order.warning) attempt.reportWarning?.();
      if (order.attention) throw new PrintFailure("vendor_attention");
    };
    const cleanup = async () => {
      await Promise.all((["print.cancel", "print.vendor-deletion"] as const)
        .filter(type => type !== task.type).map(type => queue.enqueue({ ...task, type })));
    };

    if (!saved && (task.type !== "print.submit" || attempt.replay)) {
      const ref = await store.clientOrderId(task, signal);
      signal.throwIfAborted();
      const found = await adapter.lookup(ref, context).catch(error => {
        // An unreadable search is not evidence that the original create failed.
        if (unreadableReply(error)) throw new PrintFailure("uncertain_create");
        throw error;
      });
      if (found) saved = await store.recordOrder(task, found);
    }
    if (task.type === "print.submit") {
      if (!saved) {
        const submission = await store.loadForSubmission(task, signal);
        signal.throwIfAborted();
        if (!submission) return;
        const { job, artworkExpiresAt } = submission;
        checkLifetime(artworkExpiresAt);
        if (job.client_order_id !== await store.clientOrderId(task, signal)) throw new PrintFailure("order_mismatch");
        if (!await store.canSubmit(task, signal)) return;
        if (router.route(job) !== task.vendor) throw new PrintFailure("order_mismatch");
        let order: PrintOrderResult;
        try {
          signal.throwIfAborted();
          order = await adapter.submit(job, key, {
            ...context, beforeSubmit: async () => {
              if (!await store.canSubmit(task, signal)) return false;
              checkLifetime(artworkExpiresAt);
              return true;
            },
          });
        } catch (error) {
          if (error instanceof SubmissionRefused) return;
          throw error;
        }
        // Intentional non-abortable write, even for a stale/deleted generation.
        saved = await store.recordOrder(task, order);
      }
      if (saved.disposition === "cleanup") return cleanup();
      if (attempt.redriven && saved.order.attention) {
        saved = await refresh(saved);
        if (saved.disposition === "cleanup") return cleanup();
      }
      if (pending(saved.order))
        await queue.schedule({ ...task, type: "print.reconcile" }, nextPoll(saved, Date.now()));
      checkAttention(saved.order);
      return;
    }
    // Cleanup may run while the create request is still in flight.
    if (!saved) throw new AcceptancePending();
    if (saved.disposition === "cleanup") {
      await cleanup();
      if (task.type === "print.reconcile") return;
    }
    const { order } = saved;
    const { vendorOrderId: id } = order;
    switch (task.type) {
      case "print.reconcile": {
        if (!pending(order)) return;
        nextPoll(saved, Date.now());
        const updated = await refresh(saved);
        if (updated.disposition === "cleanup") return cleanup();
        if ((updated.order.attention && updated.order.attention !== order.attention) ||
            (updated.order.warning && updated.order.warning !== order.warning)) attempt.reportWarning?.();
        if (pending(updated.order)) return nextPoll(updated, Date.now());
        return;
      }
      case "print.cancel": {
        let result: PrintCancelResult;
        try {
          result = order.status === "cancelled" ? { cancelled: true } : await adapter.cancel(id, context);
        } catch (error) {
          const uncertain = error instanceof UncertainCancel ? error : undefined;
          const response = uncertain?.confirmation ?? error;
          if (!(response instanceof PrintHttpError && response.status === 404 && awaitingVisibility(order))) throw error;
          const deadline = saved.acceptedAt.getTime() + HORIZON;
          if (!(Date.now() < deadline)) throw new PrintFailure("reconcile_horizon_exceeded");
          throw new AcceptancePending(deadline, uncertain);
        }
        await store.recordCancellation(task, result);
        return;
      }
      case "print.vendor-deletion": {
        const deletion = await adapter.requestDeletion(id);
        if (deletion.vendorOrderId !== id || deletion.vendor !== task.vendor ||
            (deletion.status === "confirmed" && !deletion.proofReference?.trim()))
          throw new PrintFailure("invalid_response");
        await store.recordDeletion(task, {
          ...deletion, recordedAt: new Date().toISOString(),
          nextAction: deletion.status === "confirmed" ? "check_remaining_copies"
            : deletion.ticketId ? "await_vendor_proof" : "request_ticket",
        });
      }
    }
  };
}
