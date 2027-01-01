import { z } from "zod";
import { normalizeRecipient } from "./address.js";
import { failure, parse, PrintFailure, PrintHttpError, requestJson, type Transport } from "./http.js";
import { permittedAsset, prodigiBaseUrl, PRODIGI_SKU_DIRECT, validId } from "./prodigi-rules.js";

/**
 * Prodigi behind the printer port of the private service (`PrintVendorPort` in its src/print/vendor.ts). The types are written
 * out here, because that package is not a dependency of this one.
 *
 * Whatever a method throws means "not known", with one exception: `Rejected`, for an address that no card can be sent to.
 */
export interface PrinterOrder {
  reference: string;
  idempotencyKey: string;
  generation: number;
  fulfillmentMode: string;
  recipient: {
    name: string; line1: string; line2: string | null; city: string; state: string | null;
    postalCode: string; countryCode: string; email: string | null; phone: string | null;
  };
  items: { copyId: string; sku: string; artworkUrl: string; artworkSha256: string }[];
}
export interface PrinterProgress {
  stage: "accepted" | "in_production" | "shipped" | "cancelled";
  attention: "asset_download" | "vendor_issues" | "unknown_status" | null;
  parcels: { id: string; carrier: string | null; trackingNumber: string | null; trackingUrl: string | null }[];
}
export type PrinterCall = "submit" | "lookup" | "cancel" | "follow";

export interface ProdigiPrinterConfig extends Transport {
  /** Our product codes, each with the code of the printer's product. An order with any other is never sent. */
  products: Readonly<Record<string, string>>;
  /** The private service knows a rejection by its class, so it has to be the class of the copy that is running. */
  Rejected: new () => Error;
  apiKey?: string;
  sandbox?: boolean;
  baseUrl?: string;
  /** Hears of every failed call, by a code that quotes nothing. The private service only says that a call failed. */
  onFailure?(failure: { call: PrinterCall; code: string }): void;
  now?(): number;
}

/** Raise it whenever the same order gives another request. A stored order whose request changed is not sent a second time. */
const REQUEST_VERSION = 1;
const MAX_ITEMS = 100;
/** When the printer says "too many" and not for how long. */
const PAUSE_MS = 60_000;

const ok = z.string().toLowerCase().pipe(z.literal("ok"));
const identity = z.object({ id: z.string().min(1), merchantReference: z.string().nullish(), status: z.unknown() });
const unread = { status: "unreadable" } as const;
const shipment = z.object({
  id: z.string().nullish().catch(null), status: z.string(), cancelled: z.boolean().nullish(),
  carrier: z.object({ name: z.string().nullish() }).nullish().catch(null),
  tracking: z.object({ number: z.string().nullish().catch(null), url: z.string().nullish().catch(null) }).nullish().catch(null),
}).catch({ ...unread, id: null, carrier: null, tracking: null });
const issues = z.array(z.object({ errorCode: z.string() })).nullish();
/** Lenient part by part, so that one that changed hides nothing of the others. `unclear` marks what could not be read. */
const progress = z.object({
  issues: issues.catch([{ errorCode: "unclear" }]),
  status: z.object({
    stage: z.string(), details: z.record(z.string()).nullish().catch({ unclear: "unclear" }),
    issues: issues.catch([{ errorCode: "unclear" }]),
  }),
  shipments: z.array(shipment).nullish().catch([{ ...unread, id: null, carrier: null, tracking: null }]),
});

const text = (value: string | null | undefined) => value?.trim() || null;
const cancelled = (status: unknown) => z.object({ stage: z.literal("Cancelled") }).safeParse(status).success;

function readProgress(order: unknown): PrinterProgress {
  const { status, shipments, issues: above } = parse(progress, order);
  if (status.stage === "Cancelled") return { stage: "cancelled", attention: null, parcels: [] };
  const details = Object.entries(status.details ?? {});
  const live = (shipments ?? []).filter(item => item.status !== "Cancelled" && !item.cancelled);
  const parcels = live.flatMap(({ id, status: at, carrier, tracking }) => {
    const known = at === "Shipped" && text(id);
    return known ? [{ id: known, carrier: text(carrier?.name), trackingNumber: text(tracking?.number), trackingUrl: text(tracking?.url) }] : [];
  });
  const complete = status.stage === "Complete";
  // Everything left only if the printer says so, and nothing in the same answer says otherwise.
  const shipped = complete && parcels.length > 0 && parcels.length === live.length;
  const begun = complete || details.some(([step, value]) =>
    (step === "inProduction" || step === "shipping") && (value === "InProgress" || value === "Complete"));

  const codes = [...above ?? [], ...status.issues ?? []].map(issue => issue.errorCode);
  const notFetched = (code: string) => /(?:^|\.)NotDownloaded$/.test(code);
  const unclear = codes.includes("unclear") || (complete ? !shipped : status.stage !== "InProgress") ||
    live.some(item => item.status !== "Processing" && (item.status !== "Shipped" || !text(item.id))) ||
    details.some(([, value]) => !["NotStarted", "InProgress", "Complete", "Error"].includes(value));
  // The printer's own text stays here: the private service keeps what it gets, also once the address is gone.
  const attention = codes.some(code => code !== "unclear" && !notFetched(code)) || details.some(([, value]) => value === "Error")
    ? "vendor_issues" : codes.some(notFetched) ? "asset_download" : unclear ? "unknown_status" : null;
  return { stage: shipped ? "shipped" : begun ? "in_production" : "accepted", attention, parcels };
}

export class ProdigiPrinter {
  readonly version: string;
  private readonly baseUrl: string;
  private readonly products: ReadonlyMap<string, string>;
  /** One for all calls of this process. A second process and a restart do not know of it, and learn it from their own 429. */
  private pausedUntil = 0;

  constructor(private readonly config: ProdigiPrinterConfig) {
    this.baseUrl = prodigiBaseUrl(config);
    const products = Object.entries(config.products).sort(([a], [b]) => (a < b ? -1 : 1));
    if (products.some(([ours, theirs]) => !ours.trim() || !/^[A-Za-z0-9-]{1,100}$/.test(theirs))) throw new PrintFailure("configuration");
    this.products = new Map(products);
    this.version = JSON.stringify(["prodigi", REQUEST_VERSION, this.baseUrl, products]);
  }

  submit(order: PrinterOrder): Promise<{ vendorOrderId: string; canceled: boolean }> {
    return this.call("submit", async () => {
      const reference = validId(order.reference);
      const idempotencyKey = validId(order.idempotencyKey);
      const request = { merchantReference: reference, idempotencyKey, shippingMethod: "Standard",
        recipient: this.recipientOf(order), items: this.itemsOf(order) };
      // No callbackUrl, whatever the environment says: the private service asks by itself, and a changed address would
      // change a request that it may have to repeat.
      const reply = z.object({ order: identity }).safeParse(await this.request("/orders", request, idempotencyKey));
      if (!reply.success) throw new PrintFailure("uncertain_create");
      const { id, merchantReference, status } = reply.data.order;
      // An order on hold can come back with its id only.
      if (merchantReference && merchantReference !== reference) throw new PrintFailure("order_mismatch");
      return { vendorOrderId: id, canceled: cancelled(status) };
    });
  }

  lookup(reference: string): Promise<{ vendorOrderId: string; canceled: boolean } | null> {
    return this.call("lookup", async () => {
      const { orders, hasMore } = parse(z.object({ outcome: ok, orders: z.array(identity), hasMore: z.boolean().optional() }),
        await this.request("/orders?merchantReferences=" + encodeURIComponent(validId(reference))));
      if (hasMore || orders.length > 1 || orders.some(order => order.merchantReference !== reference)) throw new PrintFailure("order_mismatch");
      return orders[0] ? { vendorOrderId: orders[0].id, canceled: cancelled(orders[0].status) } : null;
    });
  }

  /** `refused` is final for the private service. So only the printer's own "no longer available" gives it. */
  cancel(order: { reference: string; vendorOrderId: string }): Promise<"cancelled" | "refused"> {
    return this.call("cancel", async () => {
      const path = "/orders/" + validId(order.vendorOrderId) + "/actions";
      const actions = parse(z.object({ outcome: ok, cancel: z.object({ isAvailable: z.enum(["Yes", "No"]) }) }), await this.request(path));
      const available = actions.cancel.isAvailable === "Yes";
      // Whatever becomes of the request, the order itself says whether it is cancelled.
      const failed = available ? await this.request(path + "/cancel", {}).then(() => null, (error: unknown) => error) : null;
      const { status } = await this.fetchOrder(order);
      if (cancelled(status)) return "cancelled";
      if (!available) {
        // An answer that says neither must not end the matter.
        parse(z.object({ stage: z.enum(["InProgress", "Complete"]) }), status);
        return "refused";
      }
      throw failed ?? new PrintFailure("uncertain_cancel");
    });
  }

  follow(order: { reference: string; vendorOrderId: string }): Promise<PrinterProgress> {
    return this.call("follow", async () => readProgress(await this.fetchOrder(order)));
  }

  private recipientOf({ recipient: r }: PrinterOrder) {
    let to;
    try {
      to = normalizeRecipient({ name: r.name, line1: r.line1, line2: r.line2 ?? undefined, city: r.city, state: r.state ?? undefined,
        postal_code: r.postalCode, country_code: r.countryCode, email: emailOf(r.email), phone: r.phone ?? undefined });
    } catch (error) {
      if (error instanceof PrintFailure && error.code === "validation") throw new this.config.Rejected();
      throw error;
    }
    return { name: to.name, email: to.email, phoneNumber: to.phone, address: {
      line1: to.line1, line2: to.line2, postalOrZipCode: to.postal_code, countryCode: to.country_code,
      townOrCity: to.city, stateOrCounty: to.state,
    } };
  }

  /** Anything wrong here is our mistake and says nothing about the order, so it is no rejection. */
  private itemsOf({ items, fulfillmentMode, recipient }: PrinterOrder) {
    const gift = fulfillmentMode === "direct_gift_mail";
    if ((!gift && fulfillmentMode !== "ship_to_buyer_blank_envelope") || items.length < 1 || items.length > MAX_ITEMS ||
        new Set(items.map(item => item.copyId)).size !== items.length ||
        (gift && recipient.countryCode.trim().toUpperCase() !== "GB")) throw new PrintFailure("validation");
    return items.map(({ copyId, sku: ours, artworkUrl }) => {
      const sku = this.products.get(ours);
      const asset = URL.parse(artworkUrl);
      if (!sku || (sku === PRODIGI_SKU_DIRECT) !== gift || !asset || !permittedAsset(asset)) throw new PrintFailure("configuration");
      return { merchantReference: validId(copyId), sku, copies: 1, sizing: "fillPrintArea", assets: [{ printArea: "default", url: asset.href }] };
    });
  }

  private async fetchOrder({ reference, vendorOrderId }: { reference: string; vendorOrderId: string }) {
    const { order } = parse(z.object({ outcome: ok, order: identity.passthrough() }), await this.request("/orders/" + validId(vendorOrderId)));
    if (order.id !== vendorOrderId || order.merchantReference !== reference) throw new PrintFailure("order_mismatch");
    return order;
  }

  /** Fails at once during a pause. The private service waits only 100 seconds, and a new order may need 95 of them. */
  private async request(path: string, body?: object, idempotencyKey?: string) {
    const now = this.config.now ?? Date.now;
    const apiKey = this.config.apiKey || process.env.PRODIGI_API_KEY;
    if (!apiKey) throw new PrintFailure("configuration");
    const left = this.pausedUntil - now();
    if (left > 0) throw new PrintHttpError(429, left);
    try {
      return await requestJson(this.config, this.baseUrl + path, {
        "X-API-Key": apiKey, "Content-Type": "application/json", ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      }, body, undefined, !!idempotencyKey);
    } catch (error) {
      if (error instanceof PrintHttpError && error.status === 429)
        this.pausedUntil = Math.max(this.pausedUntil, now() + (error.retryAfterMs ?? PAUSE_MS));
      throw error;
    }
  }

  private async call<T>(call: PrinterCall, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const code = error instanceof this.config.Rejected ? "rejected" : failure(error, 0).code;
      try { this.config.onFailure?.({ call, code }); } catch { /* A log that fails changes nothing about the call. */ }
      throw error;
    }
  }
}

/** The printer needs none, so a mistyped one is left out. It must not stop a card. */
function emailOf(email: string | null) {
  const given = email?.trim();
  return given && z.string().email().max(100).safeParse(given).success ? given : undefined;
}
