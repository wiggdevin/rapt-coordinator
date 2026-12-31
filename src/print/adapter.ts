import type { PrintRequest } from "./http.js";
import { PrintEvent, PrintJob } from "../contract/jan-v1-contract.js";

export interface PrintQuote {
  vendor: "prodigi" | "truesense" | "cardly";
  sku: string;
  unitCostCents: number;
  shippingCostCents: number;
  currency: "USD";
  estimatedDispatchDays: number;
}

export interface Shipment {
  id?: string;
  status: "Processing" | "Shipped";
  trackingNumber?: string;
  trackingUrl?: string;
  carrier?: string;
}

export interface PrintOrderResult {
  warning?: "asset_download";
  attention?: "on_hold" | "vendor_issues" | "unknown_status";
  shipments?: Shipment[];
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
  submit(job: PrintJob, idempotencyKey: string, context?: PrintRequest): Promise<PrintOrderResult>;
  lookup(clientOrderId: string, context?: PrintRequest): Promise<PrintOrderResult | null>;
  lookupByVendorId?(vendorOrderId: string, clientOrderId: string, context?: PrintRequest): Promise<PrintOrderResult | null>;
  cancel(vendorOrderId: string, context?: PrintRequest): Promise<PrintCancelResult>;
  verifyWebhook(rawBody: string, callbackToken: string | null): Promise<PrintEvent & Pick<PrintOrderResult, "shipments" | "attention" | "warning">>;
  requestDeletion(vendorOrderId: string): Promise<PrintVendorDeletionResult>;
}
