import { z } from "zod";
import { type PrintJob, PrintJobSchema } from "../contract/jan-v1-contract.js";
import type { PrintFulfillmentAdapter, PrintOrderResult, PrintQuote } from "./adapter.js";
import { requestJson, PrintHttpError, type Transport } from "./http.js";

export interface CardlyConfig extends Transport {
  apiKey: string;
  /** Resolve the immutable, pre-uploaded artwork for this generation. */
  artworkId(job: PrintJob): Promise<string>;
  vendorOrderId(clientOrderId: string): Promise<string | null>;
  /** The quote API returns credits. Supply the contracted USD pricing separately. */
  price(creditCost: number): Pick<PrintQuote, "unitCostCents" | "shippingCostCents" | "estimatedDispatchDays">;
}

const order = z.object({
  id: z.string().min(1), status: z.string(),
  items: z.array(z.object({
    timings: z.object({ shipped: z.string().nullish(), lodged: z.string().nullish() }).nullish(),
  })).optional(),
});

function result(data: z.infer<typeof order>, clientOrderId: string): PrintOrderResult {
  const timing = data.items?.[0]?.timings;
  const state = data.status.toLowerCase();
  const status = state === "cancelled" ? "cancelled" : state === "failed" ? "failed"
    : timing?.shipped || state === "shipped" ? "shipped" : timing?.lodged ? "in_production" : "accepted";
  return { vendor: "cardly", clientOrderId, vendorOrderId: data.id, status };
}

export class CardlyFulfillmentAdapter implements PrintFulfillmentAdapter {
  readonly vendor = "cardly" as const;
  constructor(private readonly config: CardlyConfig) {}

  private async request(path: string, body?: object, key?: string) {
    if (!this.config.apiKey) throw new Error("Missing Cardly configuration");
    const response = await requestJson(this.config, "https://api.card.ly/v2/orders" + path, {
      "API-Key": this.config.apiKey, "Content-Type": "text/json", ...(key && { "Idempotency-Key": key }),
    }, body);
    return z.object({ state: z.object({ status: z.literal("OK") }), data: z.unknown() }).parse(response).data;
  }

  private async line(job: PrintJob) {
    const parsed = PrintJobSchema.parse(job);
    const r = parsed.recipient;
    if (parsed.fulfillment_mode !== "direct_gift_mail" || r.country_code.toUpperCase() !== "US" || !r.state)
      throw new Error("Cardly requires US direct gift mail with a region");
    const artwork = await this.config.artworkId(parsed);
    if (!artwork) throw new Error("Missing Cardly artwork");
    const [firstName, ...rest] = r.name.trim().split(/\s+/);
    return { artwork, shipToMe: false, recipient: {
      firstName, lastName: rest.join(" ") || undefined, address: r.line1, address2: r.line2,
      city: r.city, region: r.state, postcode: r.postal_code, country: "US",
    } };
  }

  async quote(job: PrintJob): Promise<PrintQuote> {
    const data = await this.request("/quote", await this.line(job));
    const { order } = z.object({ order: z.object({ creditCost: z.number().nonnegative() }) }).parse(data);
    const pricing = this.config.price(order.creditCost);
    for (const value of Object.values(pricing)) {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid Cardly pricing");
    }
    return { vendor: this.vendor, sku: job.sku, currency: "USD", ...pricing };
  }

  async submit(job: PrintJob, key: string) {
    if (!key.trim() || key.length > 64) throw new Error("Invalid Cardly idempotency key");
    const data = await this.request("/place", {
      purchaseOrderNumber: job.client_order_id, lines: [{ ...await this.line(job), quantity: job.copies }],
    }, key);
    return result(z.object({ order }).parse(data).order, job.client_order_id);
  }

  async lookup(clientOrderId: string) {
    const id = await this.config.vendorOrderId(clientOrderId);
    return id ? this.lookupByVendorId(id, clientOrderId) : null;
  }

  async lookupByVendorId(id: string, clientOrderId: string) {
    try {
      const data = order.parse(await this.request("/" + encodeURIComponent(id)));
      if (data.id !== id) throw new Error("Mismatched Cardly order");
      return result(data, clientOrderId);
    } catch (error) {
      if (error instanceof PrintHttpError && error.status === 404) return null;
      throw error;
    }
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
