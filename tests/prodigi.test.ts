import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/ledger/wal.js";
import { PRODIGI_SKU_US_BLANK_ENVELOPE, ProdigiFulfillmentAdapter } from "../src/print/prodigi.js";

describe("ProdigiFulfillmentAdapter v4.0", () => {
  let savedProdigiBaseUrl: string | undefined;

  beforeEach(() => {
    savedProdigiBaseUrl = process.env.PRODIGI_BASE_URL;
    delete process.env.PRODIGI_BASE_URL;
  });

  afterEach(() => {
    if (savedProdigiBaseUrl === undefined) delete process.env.PRODIGI_BASE_URL;
    else process.env.PRODIGI_BASE_URL = savedProdigiBaseUrl;
  });
  it("uses v4.0 endpoints by default, includes required assets on quote, divides unit cost by copies, checks cancel outcome, and dispatches deletion", async () => {
    const seenUrls: string[] = [];
    const dispatchedTickets: string[] = [];

    const adapter = new ProdigiFulfillmentAdapter({
      apiKey: "test-sandbox-key",
      webhookSecret: "whsec-test",
      sandbox: true,
      deletionDispatcher: {
        async dispatchDeletionTicket(orderId) {
          dispatchedTickets.push(orderId);
          return { ticketId: `del-${orderId}`, expectedCompletionDays: 7 };
        },
      },
      fetchImpl: (async (url, init) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.endsWith("/quotes")) {
          const body = JSON.parse(String(init?.body)) as { items: Array<{ assets?: unknown[] }> };
          expect(body.items[0]?.assets?.length).toBeGreaterThan(0);
          return new Response(
            JSON.stringify({ quotes: [{ costSummary: { items: { amount: "6.00" }, shipping: { amount: "4.00" } } }] }),
            { status: 200 },
          );
        }
        if (u.endsWith("/actions/cancel")) {
          return new Response(JSON.stringify({ outcome: "NotCancellable" }), { status: 200 });
        }
        return new Response(JSON.stringify({ order: { id: "ord_prodigi_v5" } }), { status: 200 });
      }) as typeof fetch,
    });

    const q = await adapter.quote({
      client_order_id: "rapt-ord-q",
      edition_id: "date-book-v1",
      sku: PRODIGI_SKU_US_BLANK_ENVELOPE,
      fulfillment_mode: "ship_to_buyer_blank_envelope",
      copies: 3,
      artwork_url: "https://cdn.raptcards.com/print/q.pdf",
      artwork_sha256: sha256Hex("q"),
      recipient: {
        name: "Alex Roth",
        line1: "5100 Wilshire Blvd",
        city: "Los Angeles",
        state: "CA",
        postal_code: "90036",
        country_code: "US",
      },
    });
    expect(q.unitCostCents).toBe(200); // $6.00 / 3 copies = $2.00 unit!
    expect(seenUrls[0]).toBe("https://api.sandbox.prodigi.com/v4.0/quotes");

    const cancelRes = await adapter.cancel("ord_prodigi_v5");
    expect(cancelRes.cancelled).toBe(false); // HTTP 200 NotCancellable MUST NOT return cancelled: true!

    const delRes = await adapter.requestDeletion("ord_prodigi_v5");
    expect(delRes.status).toBe("outstanding");
    expect(dispatchedTickets).toEqual(["ord_prodigi_v5"]);

    const rawWebhook = JSON.stringify({
      id: "evt_1",
      time: "2027-01-12T10:00:00.000Z",
      data: {
        order: {
          id: "ord_prodigi_v5",
          merchantReference: "rapt-ord-001",
          status: { stage: "Complete" },
          shipments: [
            {
              carrier: { name: "USPS" },
              tracking: { number: "9400111899223", url: "https://tools.usps.com/go/TrackConfirmAction" },
            },
          ],
        },
      },
    });
    const sig = createHmac("sha256", "whsec-test").update(rawWebhook, "utf8").digest("hex");
    expect((await adapter.verifyWebhook(rawWebhook, sig)).status).toBe("shipped");
  });

  it("throws on requestDeletion if no live deletionDispatcher is configured (no silent stub)", async () => {
    const adapter = new ProdigiFulfillmentAdapter({ apiKey: "test", sandbox: true });
    await expect(adapter.requestDeletion("ord_1")).rejects.toThrow(/deletionDispatcher/);
  });

  it("honors explicit baseUrl and PRODIGI_BASE_URL env override and defaults live to api.prodigi.com/v4.0", async () => {
    const seen: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ orders: [] }), { status: 200 });
    }) as typeof fetch;

    const prevEnv = process.env.PRODIGI_BASE_URL;
    try {
      delete process.env.PRODIGI_BASE_URL;
      const liveDefault = new ProdigiFulfillmentAdapter({ apiKey: "live-k", fetchImpl: fakeFetch });
      await liveDefault.lookup("ord-1");
      expect(seen.at(-1)).toBe("https://api.prodigi.com/v4.0/orders?merchantReferences=ord-1");

      process.env.PRODIGI_BASE_URL = "https://custom.prodigi.example/v4.0/";
      const fromEnv = new ProdigiFulfillmentAdapter({ apiKey: "env-k", sandbox: true, fetchImpl: fakeFetch });
      await fromEnv.lookup("ord-2");
      expect(seen.at(-1)).toBe("https://custom.prodigi.example/v4.0/orders?merchantReferences=ord-2");

      const explicit = new ProdigiFulfillmentAdapter({
        apiKey: "exp-k",
        baseUrl: "https://override.prodigi.example/v4.0///",
        fetchImpl: fakeFetch,
      });
      await explicit.lookup("ord-3");
      expect(seen.at(-1)).toBe("https://override.prodigi.example/v4.0/orders?merchantReferences=ord-3");
    } finally {
      if (prevEnv === undefined) delete process.env.PRODIGI_BASE_URL;
      else process.env.PRODIGI_BASE_URL = prevEnv;
    }
  });
});
