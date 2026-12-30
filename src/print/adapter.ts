import { PrintEvent, PrintJob } from "../contract/jan-v1-contract.js";

export interface PrintQuote {
  vendor: "prodigi" | "truesense" | "cardly";
  sku: string;
  unitCostCents: number;
  shippingCostCents: number;
  currency: "USD";
  estimatedDispatchDays: number;
}

export interface PrintOrderResult {
  vendor: "prodigi" | "truesense" | "cardly";
  vendorOrderId: string;
  clientOrderId: string;
  status: "accepted" | "in_production" | "shipped" | "delivered" | "cancelled" | "failed";
}

export interface PrintCancelResult {
  cancelled: boolean;
  reason?: string;
}

export interface PrintVendorDeletionResult {
  vendor: "prodigi" | "truesense" | "cardly";
  vendorOrderId: string;
  status: "confirmed" | "outstanding";
  expectedCompletionDays?: number;
  ticketId?: string;
  proofReference?: string;
}

export interface PrintFulfillmentAdapter {
  readonly vendor: "prodigi" | "truesense" | "cardly";
  quote(job: PrintJob): Promise<PrintQuote>;
  submit(job: PrintJob, idempotencyKey: string): Promise<PrintOrderResult>;
  lookup(clientOrderId: string): Promise<PrintOrderResult | null>;
  lookupByVendorId?(vendorOrderId: string, clientOrderId: string): Promise<PrintOrderResult | null>;
  cancel(vendorOrderId: string): Promise<PrintCancelResult>;
  verifyWebhook(rawBody: string, callbackToken: string | null): Promise<PrintEvent>;
  requestDeletion(vendorOrderId: string): Promise<PrintVendorDeletionResult>;
}
