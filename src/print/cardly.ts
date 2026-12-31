import { z } from "zod";
import type { PrintJob } from "../contract/jan-v1-contract.js";
import type { PrintFulfillmentAdapter, PrintOrderResult, PrintQuote } from "./adapter.js";
import { normalize } from "./address.js";
import { parse, PrintFailure, requestJson, type PrintRequest, type Transport } from "./http.js";

export interface CardlyConfig extends Transport {
  apiKey: string;
  testMode?: boolean;
  artworkId(job: PrintJob, signal?: AbortSignal): Promise<string>;
  vendorOrderId(clientOrderId: string, signal?: AbortSignal): Promise<string | null>;
  price(creditCost: number): Pick<PrintQuote, "unitCostCents" | "shippingCostCents" | "estimatedDispatchDays">;
}

const order = z.object({
  id: z.string().min(1), status: z.string(),
  items: z.array(z.object({
    timings: z.object({ held: z.string().nullish(), shipped: z.string().nullish(), lodged: z.string().nullish() }).nullish(),
  })).optional(),
});

function result(data: z.infer<typeof order>, clientOrderId: string, warned: boolean): PrintOrderResult {
  const timing = data.items?.[0]?.timings;
  let status: PrintOrderResult["status"];
  switch (data.status.toLowerCase()) {
    case "cancelled": case "canceled": status = "cancelled"; break;
    case "failed": case "refunded": case "declined": status = "failed"; break;
    case "shipped": case "dispatched": status = "shipped"; break;
    case "delivered": status = "delivered"; break;
    case "new": case "paid":
      status = timing?.shipped ? "shipped" : timing?.lodged ? "in_production" : "accepted";
      break;
    default: return { vendor: "cardly", clientOrderId, vendorOrderId: data.id, status: "accepted", attention: "unknown_status" };
  }
  return { vendor: "cardly", clientOrderId, vendorOrderId: data.id, status, attention: timing?.held ? "on_hold" : warned ? "vendor_issues" : undefined };
}

/** UNVERIFIED against a live Cardly account. Requires explicit qualification. */
export class CardlyFulfillmentAdapter implements PrintFulfillmentAdapter {
  readonly vendor = "cardly" as const;
  constructor(private readonly config: CardlyConfig) {
    if (config.testMode && process.env.NODE_ENV === "production") throw new PrintFailure("configuration");
  }

  private async request(path: string, body?: object, context?: PrintRequest, key?: string) {
    if (!this.config.apiKey) throw new PrintFailure("configuration");
    const response = await requestJson(this.config, "https://api.card.ly/v2/orders" + path, {
      "API-Key": this.config.apiKey, "Content-Type": "text/json", ...(key && { "Idempotency-Key": key }),
    }, body, context, !!key);
    const { testMode } = parse(z.object({ testMode: z.unknown() }), response);
    if ((testMode === undefined || typeof testMode === "boolean") && Boolean(testMode) !== Boolean(this.config.testMode))
      throw new PrintFailure("configuration");
    return response;
  }

  private envelope(response: unknown) {
    return parse(z.object({
      state: z.object({ status: z.enum(["OK", "WARN"]) }), testMode: z.boolean().optional(), data: z.unknown(),
    }), response);
  }

  private async line(job: PrintJob, signal?: AbortSignal) {
    const parsed = normalize(job);
    const r = parsed.recipient;
    if (parsed.fulfillment_mode !== "direct_gift_mail" || r.country_code !== "US")
      throw new PrintFailure("validation");
    const artwork = await this.config.artworkId(parsed, signal);
    signal?.throwIfAborted();
    if (!artwork) throw new PrintFailure("configuration");
    const [firstName, ...rest] = r.name.split(/\s+/);
    return { artwork, shipToMe: false, recipient: {
      firstName, lastName: rest.join(" ") || undefined, address: r.line1, address2: r.line2,
      city: r.city, region: r.state, postcode: r.postal_code, country: "US",
    } };
  }

  async quote(job: PrintJob): Promise<PrintQuote> {
    const { state, data } = this.envelope(await this.request("/quote", await this.line(job)));
    if (state.status !== "OK") throw new PrintFailure("vendor_attention");
    const quote = parse(z.object({ order: z.object({ creditCost: z.number().nonnegative() }) }), data);
    const pricing = this.config.price(quote.order.creditCost);
    for (const value of Object.values(pricing)) {
      if (!Number.isSafeInteger(value) || value < 0) throw new PrintFailure("configuration");
    }
    return { vendor: this.vendor, sku: job.sku, currency: "USD", ...pricing };
  }

  async submit(job: PrintJob, key: string, context?: PrintRequest) {
    if (!key.trim() || key.length > 64) throw new PrintFailure("validation");
    const response = await this.request("/place", {
      purchaseOrderNumber: job.client_order_id, lines: [{ ...await this.line(job, context?.signal), quantity: job.copies }],
    }, context, key);
    const identity = z.object({ data: z.object({ order: z.object({ id: z.string().min(1) }) }) }).safeParse(response);
    if (!identity.success) throw new PrintFailure("uncertain_create");
    try {
      const { data, state } = this.envelope(response);
      return result(parse(z.object({ order }), data).order, job.client_order_id, state.status === "WARN");
    } catch (error) {
      if (!(error instanceof PrintFailure)) throw error;
      return { vendor: this.vendor, clientOrderId: job.client_order_id, vendorOrderId: identity.data.data.order.id,
        status: "accepted", attention: "unknown_status" } as const;
    }
  }

  async lookup(clientOrderId: string, context?: PrintRequest) {
    const id = await this.config.vendorOrderId(clientOrderId, context?.signal);
    return id ? this.lookupByVendorId(id, clientOrderId, context) : null;
  }

  async lookupByVendorId(id: string, clientOrderId: string, context?: PrintRequest) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new PrintFailure("validation");
    const { data, state } = this.envelope(await this.request("/" + id, undefined, context));
    const current = parse(order, data);
    if (current.id !== id) throw new PrintFailure("order_mismatch");
    return result(current, clientOrderId, state.status === "WARN");
  }

  async cancel(_id: string) {
    return { cancelled: false, reason: "Cardly requires manual cancellation" };
  }

  async verifyWebhook(_body: string, _token: string | null): Promise<never> {
    throw new Error("Cardly callbacks disabled. Reconcile by polling");
  }

  async requestDeletion(vendorOrderId: string) {
    return { vendor: this.vendor, vendorOrderId, status: "outstanding" as const };
  }
}
