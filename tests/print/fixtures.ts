import type { PrintJob } from "../../src/contract/jan-v1-contract.js";
import { PRODIGI_SKU_US_BLANK_ENVELOPE } from "../../src/print/prodigi.js";

export const job: PrintJob = {
  client_order_id: "sample", edition_id: "edition", copies: 1,
  fulfillment_mode: "ship_to_buyer_blank_envelope", sku: PRODIGI_SKU_US_BLANK_ENVELOPE,
  artwork_url: "https://example.invalid/print/art", artwork_sha256: "0".repeat(64),
  recipient: { name: "fixture", city: "fixture", line1: "fixture", state: "CA", postal_code: "00000", country_code: "US" },
};

export function json(data: unknown, status = 200) {
  return Response.json(data, { status });
}

export function submission(input = job) {
  return { job: input, artworkExpiresAt: new Date(Date.now() + 48 * 3600000) };
}
