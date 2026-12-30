import { createHmac, timingSafeEqual } from "node:crypto";
import { PrintEvent, PrintEventSchema, PrintJob, PrintJobSchema } from "../contract/jan-v1-contract.js";
import {
  PrintCancelResult,
  PrintFulfillmentAdapter,
  PrintOrderResult,
  PrintQuote,
  PrintVendorDeletionResult,
} from "./adapter.js";

/** Primary verified SKU: 324gsm matte Mohawk 5x7 folded card + blank kraft envelope + sleeve (US production). */
export const PRODIGI_SKU_US_BLANK_ENVELOPE = "GLOBAL-GRE-MOH-7X5-BLA";

export interface ProdigiDeletionDispatch {
  dispatchDeletionTicket(vendorOrderId: string): Promise<{ ticketId: string; expectedCompletionDays: number }>;
}

export interface ProdigiAdapterConfig {
  apiKey: string;
  webhookSecret?: string;
  sandbox?: boolean;
  /** Explicit API base URL override; falls back to process.env.PRODIGI_BASE_URL, then v4.0 default. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  deletionDispatcher?: ProdigiDeletionDispatch;
}

/**
 * Prodigi Print API v4.0 Adapter (live verified HTTP 200 on sandbox + production).
 * Honors explicit `baseUrl` or `PRODIGI_BASE_URL`, includes required assets on quotes,
 * divides item total by copies for unit cost, validates cancel `outcome`, and requires
 * an explicit live deletion dispatcher (no silent stub!).
 */
export class ProdigiFulfillmentAdapter implements PrintFulfillmentAdapter {
  readonly vendor = "prodigi" as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: ProdigiAdapterConfig) {
    const rawBase =
      config.baseUrl?.trim() ||
      process.env.PRODIGI_BASE_URL?.trim() ||
      (config.sandbox ? "https://api.sandbox.prodigi.com/v4.0" : "https://api.prodigi.com/v4.0");
    this.baseUrl = rawBase.replace(/\/+$/, "");
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private headers(idempotencyKey?: string): Record<string, string> {
    const h: Record<string, string> = {
      "X-API-Key": this.config.apiKey,
      "Content-Type": "application/json",
    };
    if (idempotencyKey) {
      h["Idempotency-Key"] = idempotencyKey;
    }
    return h;
  }

  async quote(job: PrintJob): Promise<PrintQuote> {
    const parsed = PrintJobSchema.parse(job);
    const res = await this.fetchImpl(`${this.baseUrl}/quotes`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        shippingMethod: "Standard",
        destinationCountryCode: parsed.recipient.country_code,
        currencyCode: "USD",
        items: [
          {
            sku: parsed.sku,
            copies: parsed.copies,
            attributes: {},
            assets: [{ printArea: "default" }],
          },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`Prodigi quote failed (${res.status})`);
    }
    const data = (await res.json()) as {
      quotes?: Array<{
        costSummary?: {
          items?: { amount?: string };
          shipping?: { amount?: string };
        };
      }>;
    };
    const first = data.quotes?.[0];
    const totalItemsCents = Math.round(Number.parseFloat(first?.costSummary?.items?.amount ?? "0") * 100);
    const shipCents = Math.round(Number.parseFloat(first?.costSummary?.shipping?.amount ?? "0") * 100);
    if (totalItemsCents <= 0) {
      throw new Error("Prodigi quote returned invalid item cost");
    }
    return {
      vendor: "prodigi",
      sku: parsed.sku,
      unitCostCents: Math.round(totalItemsCents / parsed.copies),
      shippingCostCents: shipCents,
      currency: "USD",
      estimatedDispatchDays: 2,
    };
  }

  async submit(job: PrintJob, idempotencyKey: string): Promise<PrintOrderResult> {
    const parsed = PrintJobSchema.parse(job);
    if (parsed.fulfillment_mode === "direct_gift_mail" && parsed.recipient.country_code === "US") {
      throw new Error(
        "Prodigi direct gift mail (GLOBAL-GRE-MOH-7X5-DIR) is UK-only; route US direct gift mail to TrueSense/Cardly fallback.",
      );
    }

    const res = await this.fetchImpl(`${this.baseUrl}/orders`, {
      method: "POST",
      headers: this.headers(idempotencyKey),
      body: JSON.stringify({
        merchantReference: parsed.client_order_id,
        shippingMethod: "Standard",
        idempotencyKey,
        recipient: {
          name: parsed.recipient.name,
          email: parsed.recipient.email,
          phoneNumber: parsed.recipient.phone,
          address: {
            line1: parsed.recipient.line1,
            line2: parsed.recipient.line2,
            postalOrZipCode: parsed.recipient.postal_code,
            countryCode: parsed.recipient.country_code,
            townOrCity: parsed.recipient.city,
            stateOrCounty: parsed.recipient.state,
          },
        },
        items: [
          {
            merchantReference: `${parsed.client_order_id}-item-1`,
            sku: parsed.sku,
            copies: parsed.copies,
            sizing: "fillPrintArea",
            assets: [{ printArea: "default", url: parsed.artwork_url }],
          },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`Prodigi submit failed (${res.status})`);
    }
    const data = (await res.json()) as { order?: { id?: string } };
    if (!data.order?.id) {
      throw new Error("Prodigi response missing order.id");
    }
    return {
      vendor: "prodigi",
      vendorOrderId: data.order.id,
      clientOrderId: parsed.client_order_id,
      status: "accepted",
    };
  }

  async lookup(clientOrderId: string): Promise<PrintOrderResult | null> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/orders?merchantReferences=${encodeURIComponent(clientOrderId)}`,
      { method: "GET", headers: this.headers() },
    );
    if (!res.ok) {
      throw new Error(`Prodigi lookup failed (${res.status})`);
    }
    const data = (await res.json()) as {
      orders?: Array<{ id?: string; merchantReference?: string; status?: { stage?: string } }>;
    };
    const match = (data.orders ?? []).find((o) => o.merchantReference === clientOrderId);
    if (!match?.id) return null;
    const stage = (match.status?.stage ?? "").toLowerCase();
    const status =
      stage === "complete"
        ? "shipped"
        : stage === "cancelled"
          ? "cancelled"
          : stage === "inprogress"
            ? "in_production"
            : "accepted";
    return {
      vendor: "prodigi",
      vendorOrderId: match.id,
      clientOrderId,
      status,
    };
  }

  async cancel(vendorOrderId: string): Promise<PrintCancelResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/orders/${encodeURIComponent(vendorOrderId)}/actions/cancel`, {
      method: "POST",
      headers: this.headers(),
    });
    if (!res.ok) {
      return { cancelled: false, reason: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { outcome?: string };
    const outcome = (data.outcome ?? "").toLowerCase();
    if (outcome === "cancelled" || outcome === "canceled") {
      return { cancelled: true };
    }
    return { cancelled: false, reason: `Prodigi outcome: ${data.outcome ?? "unknown"}` };
  }

  async verifyWebhook(rawBody: string, signatureHeader: string | null): Promise<PrintEvent> {
    if (!this.config.webhookSecret) {
      throw new Error("Prodigi webhookSecret is required for webhook verification");
    }
    if (!signatureHeader) {
      throw new Error("Missing Prodigi webhook signature header");
    }
    const expected = createHmac("sha256", this.config.webhookSecret).update(rawBody, "utf8").digest("hex");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(signatureHeader, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new Error("Invalid Prodigi webhook signature");
    }
    const payload = JSON.parse(rawBody) as {
      id?: string;
      time?: string;
      data?: {
        order?: {
          id?: string;
          merchantReference?: string;
          status?: { stage?: string };
          shipments?: Array<{
            carrier?: { name?: string };
            tracking?: { number?: string; url?: string };
          }>;
        };
      };
    };
    const order = payload.data?.order;
    const shipment = order?.shipments?.[0];
    const stage = (order?.status?.stage ?? "").toLowerCase();
    const status =
      stage === "complete"
        ? "shipped"
        : stage === "cancelled"
          ? "cancelled"
          : stage === "inprogress"
            ? "in_production"
            : "accepted";

    return PrintEventSchema.parse({
      event_id: payload.id ?? `prodigi-${order?.id ?? "unknown"}-${Date.now()}`,
      vendor: "prodigi",
      vendor_order_id: order?.id ?? "unknown",
      client_order_id: order?.merchantReference ?? "unknown",
      status,
      tracking_number: shipment?.tracking?.number,
      tracking_url: shipment?.tracking?.url,
      carrier: shipment?.carrier?.name,
      occurred_at: payload.time ?? new Date().toISOString(),
    });
  }

  async requestDeletion(vendorOrderId: string): Promise<PrintVendorDeletionResult> {
    if (!this.config.deletionDispatcher) {
      throw new Error(
        `Cannot request Prodigi deletion for ${vendorOrderId}: deletionDispatcher not configured (DPA requires tracked deletion ticket).`,
      );
    }
    const ticket = await this.config.deletionDispatcher.dispatchDeletionTicket(vendorOrderId);
    return {
      vendor: "prodigi",
      vendorOrderId,
      status: "outstanding",
      expectedCompletionDays: ticket.expectedCompletionDays,
    };
  }
}
