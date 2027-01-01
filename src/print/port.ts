import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeRecipient } from "./address.js";
import { failure, parse, PrintFailure, PrintHttpError, requestJson, retryDelay, type Transport } from "./http.js";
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

/** No other time limits: the private service waits 100 seconds for a call, and the usual ones add up to less. */
export interface ProdigiPrinterConfig extends Omit<Transport, "timeoutMs"> {
  /** Our product codes, each with the code of the printer's product. An order with any other is never sent. */
  products: Readonly<Record<string, string>>;
  /** The private service knows a rejection by its class, so it has to be the class of the copy that is running. */
  Rejected: new () => Error;
  apiKey?: string;
  sandbox?: boolean;
  baseUrl?: string;
  /** Hears of every failed call, by a code that quotes nothing. The private service only says that a call failed. */
  onFailure?(failure: { call: PrinterCall; code: string }): unknown;
  now?(): number;
}

/** Raise it whenever the same order gives another request. A stored order whose request changed is not sent a second time. */
const REQUEST_VERSION = 1;
const MAX_ITEMS = 100;
/** When the printer says "too many" and not for how long. */
const PAUSE_MS = 60_000;

const ok = z.string().toLowerCase().pipe(z.literal("ok"));
const unread = { status: "unreadable" } as const;
const shipment = z.object({
  id: z.string().nullish().catch(null), status: z.string(), cancelled: z.boolean().nullish(),
  carrier: z.object({ name: z.string().nullish() }).nullish().catch(null),
  tracking: z.object({ number: z.string().nullish().catch(null), url: z.string().nullish().catch(null) }).nullish().catch(null),
}).catch({ ...unread, id: null, carrier: null, tracking: null });
const issues = z.array(z.object({ errorCode: z.string() }).catch({ errorCode: "unclear" })).nullish();
/** Lenient part by part, so that one that changed hides nothing of the others. `unclear` marks what could not be read. */
const problems = issues.catch([{ errorCode: "unclear" }]);
const shipments = z.array(shipment).nullish().catch([{ ...unread, id: null, carrier: null, tracking: null }]);
/** An id that the private service could not store would be of no use later. */
const vendorId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/);
const identity = z.object({ id: vendorId, merchantReference: z.string().nullish(), status: z.unknown(), shipments });
const progress = z.object({
  issues: problems,
  status: z.object({
    stage: z.string(), details: z.record(z.unknown()).nullish().catch({ unclear: "unclear" }),
    issues: problems,
  }),
  shipments,
});

const text = (value: string | null | undefined) => value?.trim() || null;
const PARCEL_ID = /^[^\p{Cc}]{1,255}$/u;

const STEPS = ["NotStarted", "InProgress", "Complete", "Error"];

const stayed = ({ status }: { status: string }) => status === "Processing" || status === "Cancelled";

/** Final for the private service. So not while the same answer has a parcel that left, or one that cannot be read. */
const isCancelled = (order: { status?: unknown; shipments?: z.infer<typeof shipments> }) =>
  z.object({ stage: z.literal("Cancelled"), details: z.object({ shipping: z.string() }).partial().nullish() })
    .refine(({ details }) => details?.shipping !== "Complete").safeParse(order.status).success &&
  !!order.shipments?.every(stayed);

/** `envelope` are the problems that came beside the order. */
function readProgress({ order, envelope }: { order: z.infer<typeof identity>; envelope: z.infer<typeof issues> }): PrinterProgress {
  const read = parse(progress, order);
  // The order as it came: in `read`, details that make no sense have been replaced.
  if (isCancelled(order)) return { stage: "cancelled", attention: null, parcels: [] };
  const { status } = read;
  const details = Object.entries(status.details ?? {});
  const stopped = (read.shipments ?? []).filter(item => item.cancelled || item.status === "Cancelled");
  const live = (read.shipments ?? []).filter(item => !stopped.includes(item));
  const parcels = new Map<string, PrinterProgress["parcels"][number]>();
  for (const { id, status: at, carrier, tracking } of live) {
    const known = at === "Shipped" && id && PARCEL_ID.test(id) && text(id);
    if (known && !parcels.has(known))
      parcels.set(known, { id: known, carrier: text(carrier?.name), trackingNumber: text(tracking?.number), trackingUrl: text(tracking?.url) });
  }
  const complete = status.stage === "Complete";
  const unsure = details.some(([, value]) => typeof value !== "string" || !STEPS.includes(value)) || !stopped.every(stayed);
  const failedStep = details.some(([, value]) => value === "Error");
  // Nobody asks again after this. So the printer has to say that everything left, and nothing in the same answer may say otherwise.
  const shipped = complete && parcels.size > 0 && parcels.size === live.length && !failedStep && !unsure &&
    details.every(([step, value]) => step !== "shipping" || value === "Complete");
  const begun = complete || parcels.size > 0 || details.some(([step, value]) =>
    (step === "inProduction" || step === "shipping") && (value === "InProgress" || value === "Complete"));

  const codes = [envelope, read.issues, status.issues].flatMap(list => list ?? []).map(issue => issue.errorCode);
  const notFetched = (code: string) => /(?:^|\.)NotDownloaded$/.test(code);
  const unclear = codes.includes("unclear") || (complete ? !shipped : status.stage !== "InProgress") ||
    live.filter(item => item.status !== "Processing").length !== parcels.size || unsure;
  // The printer's own text stays here: the private service keeps what it gets, also once the address is gone.
  const attention = codes.some(code => code !== "unclear" && !notFetched(code)) || failedStep
    ? "vendor_issues" : codes.some(notFetched) ? "asset_download" : unclear ? "unknown_status" : null;
  return { stage: shipped ? "shipped" : begun ? "in_production" : "accepted", attention, parcels: [...parcels.values()] };
}

export class ProdigiPrinter {
  readonly version: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly products: ReadonlyMap<string, string>;
  /** For all calls of this object, so make one in a process. Another process and a restart learn it from their own 429. */
  private pausedUntil = 0;

  constructor(private readonly config: ProdigiPrinterConfig) {
    this.baseUrl = prodigiBaseUrl(config);
    const products = Object.entries(config.products).sort(([a], [b]) => (a < b ? -1 : 1));
    if (products.some(([ours, theirs]) => !ours.trim() || !/^[A-Za-z0-9-]{1,100}$/.test(theirs))) throw new PrintFailure("configuration");
    this.products = new Map(products);
    this.apiKey = config.apiKey?.trim() || process.env.PRODIGI_API_KEY?.trim() || "";
    if (!this.apiKey) throw new PrintFailure("configuration");
    // The printer knows an idempotency key within one account only. With another account the same order would be printed again,
    // and the key is all that tells the accounts apart. Nobody can guess a key from this.
    const account = createHash("sha256").update("rapt-prodigi-account:" + this.apiKey).digest("hex").slice(0, 16);
    this.version = JSON.stringify(["prodigi", REQUEST_VERSION, this.baseUrl, account, products]);
  }

  submit(order: PrinterOrder): Promise<{ vendorOrderId: string; canceled: boolean }> {
    return this.call("submit", async () => {
      const reference = validId(order.reference);
      const idempotencyKey = validId(order.idempotencyKey);
      const request = { merchantReference: reference, idempotencyKey, shippingMethod: "Standard",
        recipient: this.recipientOf(order), items: this.itemsOf(order) };
      // No callbackUrl, whatever the environment says: the private service asks by itself, and a changed address would
      // change a request that it may have to repeat.
      const reply = z.discriminatedUnion("outcome", [
        z.object({ outcome: z.enum(["created", "createdwithissues", "alreadyexists", "ok"]), order: identity.extend({ merchantReference: z.string() }) }),
        // An order on hold can come back with its id only.
        z.object({ outcome: z.literal("onhold"), order: identity }),
      ]).safeParse(lowerOutcome(await this.request("/orders", request, idempotencyKey)));
      if (!reply.success) throw new PrintFailure("uncertain_create");
      const { id, merchantReference } = reply.data.order;
      if (merchantReference != null && merchantReference !== reference) throw new PrintFailure("order_mismatch");
      return { vendorOrderId: id, canceled: isCancelled(reply.data.order) };
    });
  }

  lookup(reference: string): Promise<{ vendorOrderId: string; canceled: boolean } | null> {
    return this.call("lookup", async () => {
      // Only a list that says it is whole can show that there is no order, or no second one.
      const { orders } = parse(z.object({ outcome: ok, orders: z.array(identity), hasMore: z.literal(false) }),
        await this.request("/orders?merchantReferences=" + encodeURIComponent(validId(reference))));
      if (orders.length > 1 || orders.some(order => order.merchantReference !== reference)) throw new PrintFailure("order_mismatch");
      return orders[0] ? { vendorOrderId: orders[0].id, canceled: isCancelled(orders[0]) } : null;
    });
  }

  /** `refused` is final for the private service. So only the printer's own "no longer available" gives it. */
  cancel(order: { reference: string; vendorOrderId: string }): Promise<"cancelled" | "refused"> {
    return this.call("cancel", async () => {
      const path = "/orders/" + validId(order.vendorOrderId) + "/actions";
      // First of all, that it is this order. Another customer's must not be stopped.
      if (isCancelled((await this.fetchOrder(order)).order)) return "cancelled";
      const actions = parse(z.object({ outcome: ok, cancel: z.object({ isAvailable: z.enum(["Yes", "No"]) }) }), await this.request(path));
      const available = actions.cancel.isAvailable === "Yes";
      // Whatever becomes of the request, the order itself says whether it is cancelled.
      const failed = available ? await this.request(path + "/cancel", {}).then(() => null, (error: unknown) => error) : null;
      const { order: now } = await this.fetchOrder(order);
      if (isCancelled(now)) return "cancelled";
      if (!available) {
        // An answer that says neither must not end the matter.
        parse(z.object({ stage: z.enum(["InProgress", "Complete"]) }), now.status);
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
        postal_code: r.postalCode, country_code: r.countryCode, email: emailOf(r.email), phone: phoneOf(r.phone) });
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
      if (!sku || (gift ? sku !== PRODIGI_SKU_DIRECT : /-DIR$/i.test(sku)) || !asset || !permittedAsset(asset)) throw new PrintFailure("configuration");
      return { merchantReference: validId(copyId), sku, copies: 1, sizing: "fillPrintArea", assets: [{ printArea: "default", url: asset.href }] };
    });
  }

  private async fetchOrder({ reference, vendorOrderId }: { reference: string; vendorOrderId: string }) {
    const { order, issues: envelope } = parse(z.object({ outcome: ok, issues: problems, order: identity.passthrough() }), await this.request("/orders/" + validId(vendorOrderId)));
    if (order.id !== vendorOrderId || order.merchantReference !== reference) throw new PrintFailure("order_mismatch");
    return { order, envelope };
  }

  /** Fails at once during a pause. The private service waits only 100 seconds, and a new order may need 95 of them. */
  private async request(path: string, body?: object, idempotencyKey?: string) {
    const now = this.config.now ?? Date.now;
    const left = this.pausedUntil - now();
    if (left > 0) throw new PrintHttpError(429, left);
    // The pause begins with the first line of the answer. The rest of it may never come.
    const fetchImpl: typeof fetch = async (...args) => {
      const response = await (this.config.fetchImpl ?? fetch)(...args);
      if (response.status === 429)
        this.pausedUntil = Math.max(this.pausedUntil, now() + (retryDelay(response.headers.get("Retry-After")) ?? PAUSE_MS));
      return response;
    };
    return requestJson({ fetchImpl }, this.baseUrl + path, {
      "X-API-Key": this.apiKey, "Content-Type": "application/json", ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
    }, body, undefined, !!idempotencyKey);
  }

  private async call<T>(call: PrinterCall, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const code = error instanceof this.config.Rejected ? "rejected" : failure(error, 0).code;
      // A log that fails, at once or later, changes nothing about the call.
      void (async () => this.config.onFailure?.({ call, code }))().catch(() => {});
      throw error;
    }
  }
}

/** The printer needs none, so a mistyped one is left out. It must not stop a card. */
function emailOf(email: string | null) {
  const given = email?.trim();
  return given && z.string().email().max(100).safeParse(given).success ? given : undefined;
}

/** Neither does it need this one. */
function phoneOf(phone: string | null) {
  const given = phone?.trim();
  return given && /^[\x20-\x7e]{1,100}$/.test(given) ? given : undefined;
}

/** The printer writes the same outcome in more than one way. */
function lowerOutcome(reply: unknown) {
  const outcome = z.object({ outcome: z.string() }).safeParse(reply);
  return outcome.success ? { ...(reply as object), outcome: outcome.data.outcome.toLowerCase() } : reply;
}
