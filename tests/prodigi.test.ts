import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/ledger/wal.js";
import { PRODIGI_SKU_US_BLANK_ENVELOPE, ProdigiFulfillmentAdapter } from "../src/print/prodigi.js";

describe("ProdigiFulfillmentAdapter (PrintFulfillmentAdapter)", () => {
  it("submits US ship-to-buyer blank-envelope orders with Idempotency-Key and verifies HMAC webhooks", async () => {
    let seenIdempotencyKey: string | null = null;
    const adapter = new ProdigiFulfillmentAdapter({
      apiKey: "test-sandbox-key",
      webhookSecret: "whsec-test",
      sandbox: true,
      fetchImpl: (async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        seenIdempotencyKey = headers["Idempotency-Key"] ?? null;
        return new Response(JSON.stringify({ order: { id: "ord_prodigi_123" } }), { status: 200 });
      }) as typeof fetch,
    });

    const result = await adapter.submit(
      {
        client_order_id: "rapt-ord-001",
        edition_id: "date-book-v1",
        sku: PRODIGI_SKU_US_BLANK_ENVELOPE,
        fulfillment_mode: "ship_to_buyer_blank_envelope",
        copies: 1,
        artwork_url: "https://cdn.raptcards.com/print/rapt-ord-001.pdf",
        artwork_sha256: sha256Hex("pdf-bytes"),
        recipient: {
          name: "Alex Roth",
          line1: "5100 Wilshire Blvd",
          city: "Los Angeles",
          state: "CA",
          postal_code: "90036",
          country_code: "US",
        },
      },
      "idem-rapt-ord-001",
    );

    expect(seenIdempotencyKey).toBe("idem-rapt-ord-001");
    expect(result.vendorOrderId).toBe("ord_prodigi_123");

    const rawWebhook = JSON.stringify({
      id: "evt_1",
      time: "2027-01-12T10:00:00.000Z",
      data: {
        order: {
          id: "ord_prodigi_123",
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
    const evt = await adapter.verifyWebhook(rawWebhook, sig);
    expect(evt.status).toBe("shipped");
    expect(evt.tracking_number).toBe("9400111899223");

    await expect(adapter.verifyWebhook(rawWebhook, "bad-sig")).rejects.toThrow(/Invalid Prodigi webhook/);
  });

  it("rejects US direct gift mail on Prodigi (UK-only SKU guard)", async () => {
    const adapter = new ProdigiFulfillmentAdapter({ apiKey: "test", sandbox: true });
    await expect(
      adapter.submit(
        {
          client_order_id: "rapt-ord-002",
          edition_id: "date-book-v1",
          sku: "GLOBAL-GRE-MOH-7X5-DIR",
          fulfillment_mode: "direct_gift_mail",
          copies: 1,
          artwork_url: "https://cdn.raptcards.com/print/rapt-ord-002.pdf",
          artwork_sha256: sha256Hex("pdf-bytes-2"),
          recipient: {
            name: "Buyer",
            line1: "5100 Wilshire Blvd",
            city: "Los Angeles",
            state: "CA",
            postal_code: "90036",
            country_code: "US",
          },
        },
        "idem-002",
      ),
    ).rejects.toThrow(/UK-only/);
  });
});
