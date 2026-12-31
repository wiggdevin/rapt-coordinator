import { randomUUID } from "node:crypto";
import { ProdigiFulfillmentAdapter, PrintRouter, printHandler, type PrintStore, type StoredOrder } from "../../src/print/index.js";
import type { PostgresPrintQueue } from "../../src/queue/index.js";
import { job, submission } from "../print/fixtures.js";

export function worker(queue: PostgresPrintQueue, port: number, orders: Map<string, StoredOrder>, crash = false) {
  process.env.PRINT_ASSET_ALLOWED_HOSTS = "example.invalid/print/";
  delete process.env.PRINT_CALLBACK_BASE_URL;
  const vendor = new ProdigiFulfillmentAdapter({
    apiKey: randomUUID(), sandbox: true,
    fetchImpl: (input, init) => {
      const url = new URL(String(input));
      return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { ...init, headers: {} });
    },
  });
  const store: PrintStore = {
    order: async t => orders.get(t.orderId) ?? null,
    clientOrderId: async t => t.orderId,
    canSubmit: async () => true,
    loadForSubmission: async t => submission({ ...job, client_order_id: t.orderId }),
    recordOrder: async (t, order) => {
      if (crash) {
        process.send!({ accepted: true });
        await new Promise(() => {});
      }
      const saved = { order, acceptedAt: new Date(), disposition: "active" as const };
      orders.set(t.orderId, saved);
      return saved;
    },
    recordCancellation: async () => {},
    recordDeletion: async () => {},
  };
  return queue.work(printHandler(new PrintRouter(vendor), store, queue));
}
