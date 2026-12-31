import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { PrintEventSchema, type PrintJob } from "../contract/jan-v1-contract.js";
import type { PrintFulfillmentAdapter, PrintOrderResult, PrintQuote, PrintVendorDeletionResult, Shipment } from "./adapter.js";
import { normalize } from "./address.js";
import { parse, PrintFailure, PrintHttpError, requestJson, UncertainCancel, unreadableReply, type PrintRequest, type Transport } from "./http.js";

export const PRODIGI_SKU_US_BLANK_ENVELOPE = "GLOBAL-GRE-MOH-7X5-BLA";
const LIVE = "https://api.prodigi.com/v4.0";
const SANDBOX = "https://api.sandbox.prodigi.com/v4.0";
const DIRECT = "GLOBAL-GRE-MOH-7X5-DIR";

export interface ProdigiDeletionDispatch {
  dispatchDeletionTicket(vendorOrderId: string): Promise<{ ticketId: string; expectedCompletionDays: number }>;
}
export interface ProdigiAdapterConfig extends Transport {
  apiKey?: string;
  webhookSecret?: string;
  previousWebhookSecret?: string;
  callbackBaseUrl?: string;
  /** Resolve locally. A known generation awaiting acceptance has a null vendorOrderId. */
  callbackBinding?(clientOrderId: string): Promise<{ generation: number; vendorOrderId: string | null } | null>;
  /** Atomic, shared per-order rate gate. False means retry the callback later. */
  claimCallback?(vendorOrderId: string): Promise<boolean>;
  sandbox?: boolean;
  baseUrl?: string;
  deletionDispatcher?: ProdigiDeletionDispatch;
}

const money = z.object({ amount: z.string(), currency: z.literal("USD") });
const issues = z.array(z.object({ errorCode: z.string() })).nullish();
const ok = z.string().toLowerCase().pipe(z.literal("ok"));
const quoteResponse = z.object({
  outcome: z.string().toLowerCase().pipe(z.enum(["created", "createdwithissues", "ok"])), issues,
  quotes: z.array(z.object({
    shipmentMethod: z.string().optional(), issues,
    costSummary: z.object({ items: money, shipping: money, branding: money.optional(), totalTax: money.optional(), totalCost: money.optional() }),
    items: z.array(z.object({ unitCost: money.optional() })).optional(),
  })),
});
const orderSchema = z.object({
  id: z.string().min(1), merchantReference: z.string().min(1), issues,
  status: z.object({ stage: z.string(), details: z.record(z.string()).optional(), issues }),
  created: z.string().optional(), lastUpdated: z.string().nullish(),
  shipments: z.array(z.object({
    id: z.string().optional(), status: z.enum(["Cancelled", "Processing", "Shipped"]), cancelled: z.boolean().optional(),
    carrier: z.object({ name: z.string().nullish() }).nullish(),
    tracking: z.object({ number: z.string().nullish(), url: z.string().nullish() }).nullish(),
  })).optional(),
});
type Order = z.infer<typeof orderSchema>;

export function usdCents(amount: string): number {
  if (!/^\d{1,16}(?:\.\d{1,2})?$/.test(amount)) throw new PrintFailure("validation");
  const [whole, fraction = ""] = amount.split(".");
  const cents = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new PrintFailure("validation");
  return Number(cents);
}

export function prodigiStatus({ stage, details = {} }: Order["status"]): PrintOrderResult["status"] {
  if (stage === "Cancelled") return "cancelled";
  if (!["Complete", "InProgress"].includes(stage) ||
      Object.values(details).some(value => !["InProgress", "Complete", "Error", "NotStarted"].includes(value)))
    throw new PrintFailure("unknown_status");
  if (stage === "Complete") return "shipped";
  if (["InProgress", "Complete"].includes(details.inProduction ?? "") ||
      ["InProgress", "Complete"].includes(details.shipping ?? "")) return "in_production";
  return "accepted";
}

function result(order: Order, clientOrderId: string, extra: { errorCode: string }[] = [], flagged = false): PrintOrderResult {
  if (order.merchantReference !== clientOrderId) throw new PrintFailure("order_mismatch");
  const status = prodigiStatus(order.status);
  const shipments: Shipment[] = [];
  for (const item of order.shipments ?? []) {
    if (item.status === "Cancelled" || item.cancelled) continue;
    const url = URL.parse(item.tracking?.url ?? "");
    shipments.push({ id: item.id, status: item.status, carrier: item.carrier?.name ?? undefined,
      trackingNumber: item.tracking?.number ?? undefined,
      trackingUrl: url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : undefined });
  }
  if (status === "shipped" && (!shipments.length || shipments.some(s => s.status !== "Shipped")))
    throw new PrintFailure("unknown_status");
  const codes = [...extra, ...order.issues ?? [], ...order.status.issues ?? []].map(i => i.errorCode);
  const downloading = (code: string) => /^(?:(?:order\.)?items\.assets\.)?NotDownloaded$/.test(code);
  const warning = codes.some(downloading);
  const attention = (flagged && !warning) || codes.some(code => !downloading(code)) ||
    Object.values(order.status.details ?? {}).includes("Error");
  return { vendor: "prodigi", vendorOrderId: order.id, clientOrderId, status, shipments,
    warning: warning ? "asset_download" : undefined, attention: attention ? "vendor_issues" : undefined };
}

// Persist an accepted identity even if the rest of the response cannot be mapped.
// Reference searches must positively identify the requested order.
const identity = z.object({ id: z.string().min(1), merchantReference: z.unknown() }).passthrough();
function recover(order: z.infer<typeof identity>, ref: string, envelope?: unknown): PrintOrderResult {
  const reference = order.merchantReference;
  if (reference !== ref && (!envelope || (typeof reference === "string" && reference.length > 0)))
    throw new PrintFailure("order_mismatch");
  const accepted = { vendor: "prodigi", vendorOrderId: order.id, clientOrderId: ref, status: "accepted" } as const;
  const response = z.object({ outcome: z.string(), issues }).safeParse(envelope);
  if (response.success && response.data.outcome.toLowerCase() === "onhold")
    return { ...accepted, attention: "on_hold" };
  try {
    if (envelope && !response.success) throw new PrintFailure("invalid_response");
    return result(parse(orderSchema, order), ref, response.data?.issues ?? [],
      response.success && !["created", "alreadyexists"].includes(response.data.outcome.toLowerCase()));
  } catch (error) {
    if (!(error instanceof PrintFailure)) throw error;
    return { ...accepted, attention: "unknown_status" };
  }
}

export function defaultProdigiSku() {
  return process.env.PRODIGI_DEFAULT_SKU?.trim() || PRODIGI_SKU_US_BLANK_ENVELOPE;
}

export function prepareProdigi(job: PrintJob) {
  const parsed = normalize({ ...job, sku: job.sku?.trim() || defaultProdigiSku() });
  if (parsed.fulfillment_mode === "direct_gift_mail"
    ? parsed.recipient.country_code !== "GB" || parsed.sku !== DIRECT
    : parsed.sku.toUpperCase().endsWith("-DIR")) throw new PrintFailure("validation");
  return parsed;
}

function permittedAsset(asset: URL) {
  if (asset.protocol !== "https:" || asset.username || asset.password || /%(?:2f|5c|25)/i.test(asset.pathname))
    return false;
  // Reject invalid UTF-8 and dot segments hidden by path parameters.
  try {
    const path = decodeURIComponent(asset.pathname);
    if (/\p{Cc}/u.test(path) || /\/\.{1,2};/.test(path)) return false;
  } catch { return false; }
  return process.env.PRINT_ASSET_ALLOWED_HOSTS?.split(",").some(entry => {
    const rule = entry.trim();
    const slash = rule.indexOf("/");
    if (slash <= 0 || rule.slice(0, slash).toLowerCase() !== asset.host) return false;
    const prefix = rule.slice(slash).replace(/\/+$/, "");
    if (!prefix || !asset.pathname.startsWith(prefix + "/")) return false;
    return /[^\s/\p{Default_Ignorable_Code_Point}]/u.test(decodeURIComponent(asset.pathname.slice(prefix.length + 1)));
  });
}

const orderId = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
function validId(id: string) {
  if (!orderId.safeParse(id).success) throw new PrintFailure("validation");
  return id;
}

function token(secret: string, ref: string, generation: number) {
  if (!secret || !Number.isSafeInteger(generation) || generation < 1) throw new PrintFailure("configuration");
  return createHmac("sha256", secret).update(JSON.stringify(["prodigi", ref, generation])).digest("hex");
}

export class ProdigiFulfillmentAdapter implements PrintFulfillmentAdapter {
  readonly vendor = "prodigi";
  private readonly baseUrl: string;

  constructor(private readonly config: ProdigiAdapterConfig = {}) {
    this.baseUrl = (config.baseUrl?.trim() || process.env.PRODIGI_BASE_URL?.trim() ||
      (config.sandbox === false ? LIVE : SANDBOX)).replace(/\/+$/, "");
    if (![LIVE, SANDBOX].includes(this.baseUrl) ||
        (config.sandbox !== undefined && config.sandbox !== (this.baseUrl === SANDBOX)))
      throw new PrintFailure("configuration");
  }

  private request(path: string, body?: object, context?: PrintRequest, key?: string) {
    const apiKey = this.config.apiKey || process.env.PRODIGI_API_KEY;
    if (!apiKey) throw new PrintFailure("configuration");
    return requestJson(this.config, this.baseUrl + path, {
      "X-API-Key": apiKey, "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }),
    }, body, context, !!key);
  }

  private secret() {
    const secret = this.config.webhookSecret || process.env.PRINT_CALLBACK_TOKEN_SECRET;
    if (!secret) throw new PrintFailure("configuration");
    return secret;
  }

  private callbackUrl(ref: string, generation?: number) {
    const base = this.config.callbackBaseUrl || process.env.PRINT_CALLBACK_BASE_URL;
    if (!base) return undefined;
    const url = URL.parse(base);
    if (!url || url.protocol !== "https:" || url.username || url.password || !generation)
      throw new PrintFailure("configuration");
    url.searchParams.set("token", token(this.secret(), ref, generation));
    return url.href;
  }

  async quote(job: PrintJob): Promise<PrintQuote> {
    const { sku, recipient, copies } = prepareProdigi(job);
    const data = parse(quoteResponse, await this.request("/quotes", {
      shippingMethod: "Standard", destinationCountryCode: recipient.country_code, currencyCode: "USD",
      items: [{ sku, copies, attributes: {}, assets: [{ printArea: "default" }] }],
    }));
    const quote = data.quotes.find(q => !q.shipmentMethod || q.shipmentMethod.toLowerCase() === "standard");
    if (!quote) throw new PrintFailure("invalid_response");
    const warnings = [...data.issues ?? [], ...quote.issues ?? []];
    if ((data.outcome === "createdwithissues" && !warnings.length) ||
        warnings.some(i => i.errorCode !== "destinationCountryCode.UsSalesTaxWarning" || recipient.country_code !== "US"))
      throw new PrintFailure("vendor_attention");
    const unit = quote.items?.[0]?.unitCost;
    const summary = quote.costSummary;
    const total = usdCents(summary.items.amount);
    const shippingCostCents = usdCents(summary.shipping.amount);
    if ((unit && BigInt(usdCents(unit.amount)) * BigInt(copies) !== BigInt(total)) ||
        (summary.branding && usdCents(summary.branding.amount)) ||
        (summary.totalTax && usdCents(summary.totalTax.amount)) ||
        (summary.totalCost && usdCents(summary.totalCost.amount) !== total + shippingCostCents))
      throw new PrintFailure("vendor_attention");
    const unitCostCents = unit ? usdCents(unit.amount) : Number((BigInt(total) + BigInt(copies) / 2n) / BigInt(copies));
    if (!unitCostCents) throw new PrintFailure("invalid_response");
    return { vendor: this.vendor, sku, unitCostCents, shippingCostCents, currency: "USD", estimatedDispatchDays: 2 };
  }

  async submit(job: PrintJob, idempotencyKey: string, context?: PrintRequest): Promise<PrintOrderResult> {
    validId(idempotencyKey);
    const { sku, recipient: r, client_order_id: ref, artwork_url, copies } = prepareProdigi(job);
    validId(ref);
    const asset = URL.parse(artwork_url);
    if (!asset || !permittedAsset(asset)) throw new PrintFailure("validation");
    const data = await this.request("/orders", {
      merchantReference: ref, idempotencyKey, callbackUrl: this.callbackUrl(ref, context?.generation), shippingMethod: "Standard",
      recipient: { name: r.name, email: r.email, phoneNumber: r.phone, address: {
        line1: r.line1, line2: r.line2, postalOrZipCode: r.postal_code, countryCode: r.country_code,
        townOrCity: r.city, stateOrCounty: r.state,
      } },
      items: [{ merchantReference: ref + "-item-1", sku, copies, sizing: "fillPrintArea",
        assets: [{ printArea: "default", url: asset.href }] }],
    }, context, idempotencyKey);
    const reply = z.object({ order: identity }).safeParse(data);
    if (!reply.success) throw new PrintFailure("uncertain_create");
    return recover(reply.data.order, ref, data);
  }

  async lookup(clientOrderId: string, context?: PrintRequest) {
    const ref = validId(clientOrderId);
    const data = await this.request("/orders?merchantReferences=" + encodeURIComponent(ref), undefined, context);
    const { orders, hasMore } = parse(z.object({ outcome: ok, orders: z.array(identity), hasMore: z.boolean().optional() }), data);
    if (hasMore || orders.length > 1) throw new PrintFailure("order_mismatch");
    return orders[0] ? recover(orders[0], ref) : null;
  }

  private async fetchOrder(id: string, context?: PrintRequest) {
    try {
      const data = await this.request("/orders/" + validId(id), undefined, context);
      const { order } = parse(z.object({ outcome: ok, order: orderSchema }), data);
      if (order.id !== id) throw new PrintFailure("order_mismatch");
      return order;
    } catch (error) {
      if (error instanceof PrintHttpError && error.status === 404 && error.missingEntity) return null;
      throw error;
    }
  }

  async lookupByVendorId(id: string, clientOrderId: string, context?: PrintRequest) {
    validId(clientOrderId);
    const order = await this.fetchOrder(id, context);
    return order ? result(order, clientOrderId) : null;
  }

  async cancel(id: string, context?: PrintRequest) {
    try {
      return await this.cancelAndConfirm(id, context);
    } catch (error) {
      if (unreadableReply(error)) throw new PrintFailure("uncertain_cancel");
      throw error;
    }
  }

  private async cancelAndConfirm(id: string, context?: PrintRequest) {
    const path = "/orders/" + validId(id) + "/actions";
    const actions = parse(z.object({ outcome: ok, cancel: z.object({ isAvailable: z.string().regex(/\S/) }) }),
      await this.request(path, undefined, context));
    let lostReply: unknown;
    if (actions.cancel.isAvailable !== "No") {
      try {
        parse(z.object({ outcome: z.string().trim().min(1) }), await this.request(path + "/cancel", {}, context));
      } catch (error) {
        if (unreadableReply(error)) lostReply = new PrintFailure("uncertain_cancel");
        else if (!(error instanceof PrintHttpError) || error.status === 429) throw error;
        else lostReply = error;
      }
    }
    const current = await this.fetchOrder(id, context).catch(error => {
      const ambiguous = lostReply instanceof PrintFailure ||
        (lostReply instanceof PrintHttpError && (lostReply.status === 0 || lostReply.status >= 500));
      // An unsuccessful read cannot settle the POST. Retain the original cooldown on 4xx.
      if (ambiguous && error instanceof PrintHttpError && error.status !== 429 &&
          (!error.retryAfterMs || (error.status >= 400 && error.status < 500))) throw new UncertainCancel(error);
      throw error;
    });
    if (current && prodigiStatus(current.status) === "cancelled") return { cancelled: true };
    if (lostReply) throw lostReply;
    if (!current) throw new PrintHttpError(404, undefined, false, true);
    return { cancelled: false, reason: "Cancellation not confirmed" };
  }

  async verifyWebhook(rawBody: string, callbackToken: string | null) {
    if (Buffer.byteLength(rawBody) > 64 * 1024) throw new PrintFailure("invalid_callback");
    if (!callbackToken || !/^[a-f0-9]{64}$/.test(callbackToken)) throw new PrintFailure("invalid_callback");
    let body: unknown;
    try { body = JSON.parse(rawBody); } catch { throw new PrintFailure("invalid_callback"); }
    const payload = z.object({ data: z.object({ order: z.object({
      id: orderId, merchantReference: orderId,
    }) }) }).safeParse(body);
    if (!payload.success) throw new PrintFailure("invalid_callback");
    const { id, merchantReference: ref } = payload.data.data.order;
    const secrets = [this.secret(), this.config.previousWebhookSecret || process.env.PRINT_CALLBACK_TOKEN_SECRET_PREVIOUS];
    const binding = await this.config.callbackBinding?.(ref);
    // Do the same HMAC work for unknown references, but never authenticate them.
    const matches = secrets.map(secret => secret &&
      timingSafeEqual(Buffer.from(token(secret, ref, binding ? binding.generation : 1)), Buffer.from(callbackToken)));
    if (!binding || !matches.some(Boolean)) throw new PrintFailure("invalid_callback");
    if (binding.vendorOrderId === null) throw new PrintFailure("callback_pending");
    if (binding.vendorOrderId !== id) throw new PrintFailure("invalid_callback");
    if (!this.config.claimCallback) throw new PrintFailure("callback_throttled");
    const order = await this.fetchOrder(id);
    if (!order) throw new PrintFailure("order_mismatch");
    const { status, shipments, attention, warning } = result(order, ref);
    const shipment = shipments?.[0];
    const timestamp = Date.parse(order.lastUpdated || order.created || "");
    if (!Number.isFinite(timestamp)) throw new PrintFailure("invalid_response");
    const occurred_at = new Date(timestamp).toISOString();
    const event = {
      vendor: this.vendor, vendor_order_id: id, client_order_id: ref, status,
      tracking_number: shipment?.trackingNumber,
      tracking_url: shipment?.trackingUrl?.startsWith("https:") ? shipment.trackingUrl : undefined,
      carrier: shipment?.carrier, occurred_at,
    };
    const fields = [event, shipments, attention, ...(warning ? [warning] : [])];
    const event_id = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
    const verified = parse(PrintEventSchema, { ...event, event_id });
    if (!await this.config.claimCallback(id)) throw new PrintFailure("callback_throttled");
    return { ...verified, shipments, attention, warning };
  }

  async requestDeletion(vendorOrderId: string): Promise<PrintVendorDeletionResult> {
    if (!this.config.deletionDispatcher) throw new PrintFailure("missing_dispatcher");
    const ticket = await this.config.deletionDispatcher.dispatchDeletionTicket(validId(vendorOrderId));
    if (!ticket.ticketId?.trim() || !Number.isSafeInteger(ticket.expectedCompletionDays) || ticket.expectedCompletionDays <= 0)
      throw new PrintFailure("invalid_response");
    return { vendor: this.vendor, vendorOrderId, status: "outstanding",
      ticketId: ticket.ticketId, expectedCompletionDays: ticket.expectedCompletionDays };
  }
}
