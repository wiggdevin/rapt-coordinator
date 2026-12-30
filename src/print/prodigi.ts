import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { PrintEventSchema, type PrintJob, PrintJobSchema } from "../contract/jan-v1-contract.js";
import type { PrintFulfillmentAdapter, PrintOrderResult, PrintQuote, PrintVendorDeletionResult } from "./adapter.js";
import { PrintHttpError, requestJson, type Transport } from "./http.js";

export const PRODIGI_SKU_US_BLANK_ENVELOPE = "GLOBAL-GRE-MOH-7X5-BLA";

export interface ProdigiDeletionDispatch {
  dispatchDeletionTicket(vendorOrderId: string): Promise<{ ticketId: string; expectedCompletionDays: number }>;
}
export interface ProdigiAdapterConfig extends Transport {
  apiKey?: string;
  webhookSecret?: string;
  callbackBaseUrl?: string;
  sandbox?: boolean;
  baseUrl?: string;
  deletionDispatcher?: ProdigiDeletionDispatch;
}

const money = z.object({ amount: z.string(), currency: z.literal("USD") });
const quoteResponse = z.object({
  outcome: z.enum(["Created", "CreatedWithIssues", "Ok"]),
  quotes: z.array(z.object({
    shipmentMethod: z.string().optional(),
    costSummary: z.object({ items: money, shipping: money }),
    items: z.array(z.object({ unitCost: money.optional() })).optional(),
  })),
});
const orderSchema = z.object({
  id: z.string().min(1), merchantReference: z.string().min(1),
  status: z.object({ stage: z.string(), details: z.record(z.string()).optional() }),
  created: z.string().optional(), lastUpdated: z.string().nullish(),
  shipments: z.array(z.object({
    carrier: z.object({ name: z.string().nullish() }).nullish(),
    tracking: z.object({ number: z.string().nullish(), url: z.string().nullish() }).nullish(),
  })).optional(),
});
type Order = z.infer<typeof orderSchema>;

export function usdCents(amount: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) throw new Error("Invalid USD amount");
  const [whole, fraction = ""] = amount.split(".");
  const cents = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("USD amount too large");
  return Number(cents);
}

export function prodigiStatus({ stage, details = {} }: Order["status"]): PrintOrderResult["status"] {
  if (stage === "Cancelled") return "cancelled";
  if (stage === "Delivered") return "delivered";
  if (stage === "Complete" || details.shipping === "Complete") return "shipped";
  if (stage === "Failed" || stage === "Error" || Object.values(details).includes("Error")) return "failed";
  if (["InProgress", "Complete"].includes(details.inProduction ?? "") || details.shipping === "InProgress")
    return "in_production";
  if (stage === "InProgress") return "accepted";
  throw new Error("Unrecognized Prodigi order stage");
}

function result(order: Order, clientOrderId: string): PrintOrderResult {
  if (order.merchantReference !== clientOrderId) throw new Error("Mismatched Prodigi order");
  return { vendor: "prodigi", vendorOrderId: order.id, clientOrderId, status: prodigiStatus(order.status) };
}

export function defaultProdigiSku() {
  return process.env.PRODIGI_DEFAULT_SKU?.trim() || PRODIGI_SKU_US_BLANK_ENVELOPE;
}

function prepare(job: PrintJob) {
  const parsed = PrintJobSchema.parse({ ...job,
    sku: job.sku?.trim() || defaultProdigiSku() });
  if (parsed.recipient.country_code.toUpperCase() === "US" &&
      (parsed.fulfillment_mode === "direct_gift_mail" || parsed.sku.endsWith("-DIR")))
    throw new Error("Prodigi US direct gift mail is unavailable");
  return parsed;
}

export class ProdigiFulfillmentAdapter implements PrintFulfillmentAdapter {
  readonly vendor = "prodigi";
  private readonly baseUrl: string;

  constructor(private readonly config: ProdigiAdapterConfig = {}) {
    this.baseUrl = (config.baseUrl?.trim() || process.env.PRODIGI_BASE_URL?.trim() ||
      (config.sandbox === false ? "https://api.prodigi.com/v4.0" : "https://api.sandbox.prodigi.com/v4.0"))
      .replace(/\/+$/, "");
  }

  private request(path: string, body?: object, key?: string) {
    const apiKey = this.config.apiKey || process.env.PRODIGI_API_KEY;
    if (!apiKey) throw new Error("Missing Prodigi API key");
    return requestJson(this.config, this.baseUrl + path, {
      "X-API-Key": apiKey, "Content-Type": "application/json",
      ...(key && { "Idempotency-Key": key }),
    }, body);
  }

  private token(clientOrderId: string) {
    const secret = this.config.webhookSecret || process.env.PRINT_CALLBACK_TOKEN_SECRET;
    if (!secret) throw new Error("Missing callback secret");
    return createHmac("sha256", secret).update(clientOrderId).digest("hex");
  }

  private callbackUrl(clientOrderId: string) {
    const base = this.config.callbackBaseUrl || process.env.PRINT_CALLBACK_BASE_URL;
    if (!base) return undefined; // poll-only mode
    const url = new URL(base);
    if (url.protocol !== "https:") throw new Error("Callback requires HTTPS");
    url.searchParams.set("token", this.token(clientOrderId));
    return url.href;
  }

  async quote(job: PrintJob): Promise<PrintQuote> {
    const { sku, recipient, copies } = prepare(job);
    const data = quoteResponse.parse(await this.request("/quotes", {
      shippingMethod: "Standard", destinationCountryCode: recipient.country_code, currencyCode: "USD",
      items: [{ sku, copies, attributes: {}, assets: [{ printArea: "default" }] }],
    }));
    const quote = data.quotes.find(q => !q.shipmentMethod || q.shipmentMethod.toLowerCase() === "standard");
    if (!quote) throw new Error("Missing standard quote");
    const unit = quote.items?.[0]?.unitCost;
    const total = usdCents(quote.costSummary.items.amount);
    const unitCostCents = unit ? usdCents(unit.amount) : Number((BigInt(total) + BigInt(copies) / 2n) / BigInt(copies));
    if (!unitCostCents) throw new Error("Invalid unit price");
    return { vendor: this.vendor, sku, unitCostCents, shippingCostCents: usdCents(quote.costSummary.shipping.amount),
      currency: "USD", estimatedDispatchDays: 2 };
  }

  async submit(job: PrintJob, idempotencyKey: string) {
    if (!idempotencyKey.trim()) throw new Error("Missing idempotency key");
    const { sku, recipient: r, client_order_id: ref, artwork_url, copies } = prepare(job);
    const data = await this.request("/orders", {
      merchantReference: ref, idempotencyKey, callbackUrl: this.callbackUrl(ref), shippingMethod: "Standard",
      recipient: { name: r.name, email: r.email, phoneNumber: r.phone, address: {
        line1: r.line1, line2: r.line2, postalOrZipCode: r.postal_code, countryCode: r.country_code,
        townOrCity: r.city, stateOrCounty: r.state,
      } },
      items: [{ merchantReference: ref + "-item-1", sku, copies, sizing: "fillPrintArea",
        assets: [{ printArea: "default", url: artwork_url }] }],
    }, idempotencyKey);
    const response = z.object({
      outcome: z.enum(["Created", "AlreadyExists", "CreatedWithIssues"]), order: orderSchema,
    }).parse(data);
    return result(response.order, ref);
  }

  async lookup(clientOrderId: string) {
    const data = await this.request("/orders?merchantReferences=" + encodeURIComponent(clientOrderId));
    const { orders } = z.object({ outcome: z.literal("Ok"), orders: z.array(orderSchema) }).parse(data);
    const matches = orders.filter(o => o.merchantReference === clientOrderId);
    if (matches.length > 1) throw new Error("Ambiguous Prodigi reference");
    return matches[0] ? result(matches[0], clientOrderId) : null;
  }

  private async fetchOrder(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid Prodigi order id");
    try {
      const data = await this.request("/orders/" + encodeURIComponent(id));
      const { order } = z.object({ outcome: z.literal("Ok"), order: orderSchema }).parse(data);
      if (order.id !== id) throw new Error("Mismatched Prodigi order");
      return order;
    } catch (error) {
      if (error instanceof PrintHttpError && error.status === 404) return null;
      throw error;
    }
  }

  async lookupByVendorId(id: string, clientOrderId: string) {
    const order = await this.fetchOrder(id);
    return order ? result(order, clientOrderId) : null;
  }

  async cancel(id: string) {
    const path = "/orders/" + encodeURIComponent(id) + "/actions";
    const actions = z.object({ outcome: z.literal("Ok"), cancel: z.object({ isAvailable: z.string() }) })
      .parse(await this.request(path));
    if (actions.cancel.isAvailable !== "Yes") return { cancelled: false, reason: "Cancellation unavailable" };
    const { outcome } = z.object({ outcome: z.string() }).parse(await this.request(path + "/cancel", {}));
    return outcome === "Cancelled" ? { cancelled: true } : { cancelled: false, reason: "Cancellation not confirmed" };
  }

  async verifyWebhook(rawBody: string, callbackToken: string | null) {
    if (!callbackToken || callbackToken.length !== 64) throw new Error("Invalid callback token");
    let body: unknown;
    try { body = JSON.parse(rawBody); } catch { throw new Error("Malformed callback"); }
    const payload = z.object({ data: z.object({ order: z.object({
      id: z.string().min(1), merchantReference: z.string().min(1),
    }) }) }).parse(body);
    const { id, merchantReference } = payload.data.order;
    const expected = Buffer.from(this.token(merchantReference));
    const supplied = Buffer.from(callbackToken);
    if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied))
      throw new Error("Invalid callback token");
    const order = await this.fetchOrder(id);
    if (!order) throw new Error("Unknown callback order");
    const { status } = result(order, merchantReference);
    const shipment = order.shipments?.[0];
    const occurred_at = new Date(order.lastUpdated || order.created || "").toISOString();
    const event = {
      vendor: this.vendor, vendor_order_id: id, client_order_id: merchantReference, status,
      tracking_number: shipment?.tracking?.number || undefined, tracking_url: shipment?.tracking?.url || undefined,
      carrier: shipment?.carrier?.name || undefined, occurred_at,
    };
    return PrintEventSchema.parse({ ...event, event_id: createHash("sha256").update(JSON.stringify(event)).digest("hex") });
  }

  async requestDeletion(vendorOrderId: string): Promise<PrintVendorDeletionResult> {
    const ticket = await this.config.deletionDispatcher?.dispatchDeletionTicket(vendorOrderId);
    return { vendor: this.vendor, vendorOrderId, status: "outstanding", ticketId: ticket?.ticketId,
      expectedCompletionDays: ticket?.expectedCompletionDays ?? 45 };
  }
}
