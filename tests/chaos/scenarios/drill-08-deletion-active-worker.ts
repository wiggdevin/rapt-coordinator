import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { DeletionReceiptSchema, type DeletionReceipt } from "../../../src/contract/jan-v1-contract.js";
import { LedgerIntegrityError, PrimaryHookError, StorageUnavailableError } from "../../../src/ledger/errors.js";
import { readStorageConfig } from "../../../src/config/index.js";
import { R2ObjectStore } from "../../../src/storage/r2.js";
import { FakeS3, fakeStores, runtime, testEnv } from "../../storage/fakes.js";
import { PreconditionFailedError, TwoPhaseLedger, sha256Hex } from "../../../src/ledger/wal.js";
import {
  AcceptancePending, PrintRouter, ProdigiFulfillmentAdapter, printHandler,
  type PrintStore, type StoredOrder,
} from "../../../src/print/index.js";
import { MemoryPrintQueue, printKey, type PrintTask } from "../../../src/queue/index.js";
import {
  auditLedger, auditViolations, drillEvidence, grant, makePrintJob, makeWorld, pointerPayload,
  readLog, resolvePlay, seededRandom, SimulatedCrash, stateDigest, unresolved, type ChaosWorld, type StoreFactory,
} from "../support/index.js";

const orderId = "order-fixture-8";
const editionId = "edition-fixture-8";
const copyId = "copy-fixture-8";
const scan = { editionId, copyId, orderId };
const pending = "DELETE_ORDER:" + orderId;
const deletion = {
  epoch: 1, op_id: "delete-fixture-8", op_type: "DELETE_ORDER" as const, payload: { order_id: orderId },
};

async function publish(stores: StoreFactory) {
  const world = makeWorld({ stores });
  await grant(world.ledger, "publish", "EDITION_POINTER_SET", pointerPayload(editionId));
  await grant(world.ledger, "map", "CREDENTIAL_MAPPED", {
    credential_hash: sha256Hex("credential"), order_id: orderId, edition_id: editionId, copy_id: copyId,
  });
  expect(resolvePlay(await world.newLedger().reconstruct(), scan)).toEqual({ allowed: true, reason: "active" });
  return world;
}

async function witnessed(world: ChaosWorld) {
  const head = await world.witness.peekHead();
  const log = await readLog(world.logA);
  const deletes = log.filter(e => e.op_type === "DELETE_ORDER");
  expect(deletes).toHaveLength(1);
  expect(deletes[0]).toMatchObject({ ...deletion, kind: "RESTRICT" });
  expect(head).toMatchObject({ seq: deletes[0]!.seq, head_hash: deletes[0]!.entry_hash });
  expect(auditViolations(await auditLedger(world.logA, head))).toEqual([]);
  expect(world.primary.pendingDurable).toEqual(new Set());
  expect(world.primary.deletedOrders).toEqual(new Set([orderId]));
  const state = await world.newLedger().reconstruct();
  expect(state.witnessedSeq).toEqual(state.logASeq);
  expect(state.deletedOrders).toEqual(new Set([orderId]));
  expect(resolvePlay(state, scan)).toEqual({ allowed: false, reason: "deleted_order" });
}

const submit: PrintTask = { orderId, generation: 1, type: "print.submit", vendor: "prodigi" };
const cancel: PrintTask = { ...submit, type: "print.cancel" };
const remove: PrintTask = { ...submit, type: "print.vendor-deletion" };
const vendorOrderId = "vendor-fixture-8";
const order = { id: vendorOrderId, merchantReference: orderId, status: { stage: "InProgress" } };
const accepted = () => Response.json({ outcome: "Created", order });
const ticket = { ticketId: "ticket-fixture-8", expectedCompletionDays: 30 };

// The store supplies the disposition at the persistence boundary. The real
// queue, handler and Prodigi adapter decide which requests to make and retry.
function printer() {
  const fetchImpl = vi.fn<typeof fetch>();
  const dispatchDeletionTicket = vi.fn(async (_id: string) => ticket);
  const config = {
    apiKey: randomUUID(), baseUrl: "https://api.sandbox.prodigi.com/v4.0", fetchImpl,
    callbackBaseUrl: "https://callbacks.example.test/", webhookSecret: randomUUID(),
  };
  const adapter = new ProdigiFulfillmentAdapter({ ...config, deletionDispatcher: { dispatchDeletionTicket } });
  const queue = new MemoryPrintQueue();
  let saved: StoredOrder | null = null;
  const store = {
    clientOrderId: async () => orderId,
    canSubmit: vi.fn(async () => true),
    loadForSubmission: vi.fn(async () => ({
      job: makePrintJob({ client_order_id: orderId, edition_id: editionId }),
      artworkExpiresAt: new Date(Date.now() + 48 * 3600_000),
    })),
    order: async () => saved,
    recordOrder: vi.fn<PrintStore["recordOrder"]>(async (_, value) => {
      saved = { order: value, acceptedAt: new Date(), disposition: "cleanup" };
      return saved;
    }),
    recordCancellation: vi.fn<PrintStore["recordCancellation"]>(),
    recordDeletion: vi.fn<PrintStore["recordDeletion"]>(),
  } satisfies PrintStore;
  const handle = printHandler(new PrintRouter(adapter, undefined, ""), store, queue);
  return { queue, handle, store, adapter, config, fetchImpl, dispatchDeletionTicket };
}

const verified = "2027-01-05T12:00:00.000Z";
const issued = "2027-01-05T12:01:00.000Z";
const finalized = "2027-01-06T12:00:00.000Z";
const provisional: DeletionReceipt = {
  receipt_id: "receipt-fixture-8", order_id: orderId, order_generation: 2,
  internal_prefix_empty_verified_at: verified, issued_at: issued, status: "PROVISIONAL",
  external_copies: { ai_vendor: "not_applicable", downloaded_print_composite: "confirmed", print_vendor: "outstanding" },
};
const final: DeletionReceipt = {
  ...provisional, status: "FINAL", finalized_at: finalized,
  external_copies: { ...provisional.external_copies, print_vendor: "confirmed" },
};

export function defineDrill08(stores: StoreFactory) {
  drillEvidence("drill-08-deletion-active-worker", () => ({ store: stores.name }), [
    "Race the private Mode B worker against the durable deletion fence and database store",
    "Verify grant expiry, promotion drain and two sweeps of objects, versions, multipart uploads and temporaries",
    "Verify receipt history and independent confirmation for all external digital copies",
  ]);

  describe("DELETE_ORDER in Log A and Witness B", () => {
    it("retains the deleted order across later mapping, publication and reinstatement grants", async () => {
      const world = await publish(stores);
      const { ledger } = world;
      expect((await ledger.recordRestriction(deletion)).witnessed).toBe(true);
      await witnessed(world);
      await grant(ledger, "late-map", "CREDENTIAL_MAPPED", {
        credential_hash: sha256Hex("late"), order_id: orderId, edition_id: editionId, copy_id: copyId,
      });
      await grant(ledger, "late-publish", "EDITION_POINTER_SET", pointerPayload(editionId, { publication_rev: 2 }));
      await grant(ledger, "late-edition", "REINSTATE_EDITION", { edition_id: editionId });
      await grant(ledger, "late-copy", "REINSTATE_COPY", { copy_id: copyId });
      const state = await world.newLedger().reconstruct();
      expect(state.editions.get(editionId)?.publication_rev).toBe(2);
      expect(state.credentialMappings.has(sha256Hex("late"))).toBe(true);
      expect(state.deletedOrders).toEqual(new Set([orderId]));
      expect(resolvePlay(state, scan)).toEqual({ allowed: false, reason: "deleted_order" });
      expect(resolvePlay(state, { editionId, orderId: "other" })).toEqual({ allowed: true, reason: "active" });
      expect(auditViolations(await auditLedger(world.logA, await world.witness.peekHead()))).toEqual([]);
    });

    it("recovers deletion from a cold replica after primary loss and a baseline checkpoint", async () => {
      const world = await publish(stores);
      await world.ledger.recordRestriction(deletion);
      const truth = stateDigest(await world.ledger.reconstruct());
      world.primary.destroy();
      const recovery = new TwoPhaseLedger(world.logA, world.witness, { cipher: world.cipher, now: world.clock.now });
      const cold = await recovery.reconstruct();
      expect(stateDigest(cold)).toEqual(truth);
      world.primary.restoreFrom(cold);
      expect(world.primary.deletedOrders).toEqual(new Set([orderId]));
      const checkpoint = await recovery.writeBaselineCheckpoint(1, "checkpoint-after-delete");
      expect(checkpoint.snapshot.deletedOrders).toEqual([orderId]);
      const replica = new TwoPhaseLedger(stores.restore(await world.logA.snapshot()), await world.witness.clone(),
        { cipher: world.cipher, now: world.clock.now });
      const restored = await replica.reconstruct();
      expect(stateDigest(restored)).toEqual(truth);
      expect(restored.witnessedSeq).toBe(checkpoint.seq);
      expect(resolvePlay(restored, scan)).toEqual({ allowed: false, reason: "deleted_order" });
    });

    it("rejects malformed deletions before the primary hook or any durable write", async () => {
      const world = await publish(stores);
      const log = await world.logA.snapshot();
      const head = await world.witness.peekHead();
      const trace = [...world.primary.trace];
      await expect(world.ledger.recordRestriction({ ...deletion, payload: {} })).rejects.toBeInstanceOf(ZodError);
      for (const id of ["", " ", "order\n"]) {
        await expect(world.ledger.recordRestriction({ ...deletion, payload: { order_id: id } }))
          .rejects.toBeInstanceOf(LedgerIntegrityError);
      }
      expect(world.primary.trace).toEqual(trace);
      expect(await world.logA.snapshot()).toEqual(log);
      expect(await world.witness.peekHead()).toEqual(head);
    });

    it("blocks the order before Log A accepts the restriction and retries a crashed write", async () => {
      const world = await publish(stores);
      const before = await world.logA.snapshot();
      const fault = world.logA.inject({ op: "putIfAbsent", keyPrefix: "log/seq-" });
      await expect(world.ledger.recordRestriction(deletion)).rejects.toBeInstanceOf(SimulatedCrash);
      expect(fault.fired()).toBe(1);
      expect(world.primary.pendingDurable.has(pending)).toBe(true);
      expect(world.primary.deletedOrders.has(orderId)).toBe(true);
      expect(await world.logA.snapshot()).toEqual(before);
      await world.newLedger().recordRestriction(deletion);
      await witnessed(world);
    });

    it("retries a missed primary finalization without appending the restriction twice", async () => {
      const world = await publish(stores);
      vi.spyOn(world.primary, "finalizeRestriction").mockRejectedValueOnce(new Error("primary offline"));
      await expect(world.ledger.recordRestriction(deletion)).rejects.toBeInstanceOf(PrimaryHookError);
      expect(world.primary.pendingDurable.has(pending)).toBe(true);
      const head = await world.witness.peekHead();
      expect((await world.newLedger().reconstruct()).deletedOrders.has(orderId)).toBe(true);
      await world.newLedger().recordRestriction(deletion);
      expect(await world.witness.peekHead()).toEqual(head);
      await witnessed(world);
    });

    it("reuses the original restriction after a lost witness acknowledgement", async () => {
      const world = await publish(stores);
      world.witness.failNextCommitsAfterApply(1);
      const first = await world.ledger.recordRestriction(deletion);
      expect(first.witnessed).toBe(false);
      expect(world.primary.pendingDurable.has(pending)).toBe(true);
      expect((await world.witness.peekHead())?.head_hash).toBe(first.entry.entry_hash);
      const retry = await world.newLedger().recordRestriction(deletion);
      expect(retry.entry).toEqual(first.entry);
      expect(retry.witnessed).toBe(true);
      await witnessed(world);
    });
  });

  describe("Deletion during print submission", () => {
    it("rechecks submission eligibility after the request wait and sends no POST on refusal", async () => {
      const world = await publish(stores);
      const { handle, store, fetchImpl, queue } = printer();
      const beforeRequest = async () => {
        expect(store.canSubmit).toHaveBeenCalledTimes(1);
        await world.ledger.recordRestriction(deletion);
        store.canSubmit.mockResolvedValue(false);
      };
      await handle(submit, printKey(submit), new AbortController().signal, { replay: false, beforeRequest });
      expect(store.canSubmit).toHaveBeenCalledTimes(2);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(store.recordOrder).not.toHaveBeenCalled();
      expect(await queue.stats()).toMatchObject({ pending: 0 });
      await witnessed(world);
    });

    it("journals a late acceptance and runs both cleanup jobs on the submitted generation without reloading artwork", async () => {
      const world = await publish(stores);
      const { queue, handle, fetchImpl, store, dispatchDeletionTicket } = printer();
      // Pause inside the actual POST. No wall-clock race and no simulated Mode B fence.
      fetchImpl.mockImplementationOnce(async (url, init) => {
        expect(new URL(String(url)).pathname).toBe("/v4.0/orders");
        expect(init?.method).toBe("POST");
        expect((await queue.stats()).active).toBe(1);
        expect(await queue.cancel(submit)).toBe(false);
        await world.ledger.recordRestriction(deletion);
        await witnessed(world);
        expect(store.recordOrder).not.toHaveBeenCalled();
        return accepted();
      });
      await queue.enqueue(submit);
      await queue.runDue(handle);
      expect(store.recordOrder).toHaveBeenCalledWith(submit, expect.objectContaining({ vendorOrderId, clientOrderId: orderId }));
      expect(await queue.stats()).toMatchObject({ pending: 2, active: 0 });
      expect(await queue.enqueue(cancel)).toBe(false);
      expect(await queue.enqueue(remove)).toBe(false);
      fetchImpl.mockResolvedValueOnce(Response.json({ outcome: "Ok", cancel: { isAvailable: "Yes" } }))
        .mockResolvedValueOnce(Response.json({ outcome: "Cancelled" }))
        .mockResolvedValueOnce(Response.json({ outcome: "Ok", order: { ...order, status: { stage: "Cancelled" } } }));
      await queue.runDue(handle);
      expect(store.recordCancellation).toHaveBeenCalledWith(cancel, { cancelled: true });
      expect(dispatchDeletionTicket).toHaveBeenCalledExactlyOnceWith(vendorOrderId);
      expect(store.recordDeletion).toHaveBeenCalledWith(remove, expect.objectContaining({
        ...ticket, vendor: "prodigi", vendorOrderId, status: "outstanding", nextAction: "await_vendor_proof",
      }));
      expect(store.loadForSubmission).toHaveBeenCalledTimes(1);
      expect(await queue.stats()).toMatchObject({ pending: 0, active: 0, retrying: 0 });
      expect(fetchImpl.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
        ["POST", "/v4.0/orders"], ["GET", "/v4.0/orders/" + vendorOrderId + "/actions"],
        ["POST", "/v4.0/orders/" + vendorOrderId + "/actions/cancel"], ["GET", "/v4.0/orders/" + vendorOrderId],
      ]);
    });

    it("recovers a lost create response by reference and sends the accepted order to cleanup once", async () => {
      const world = await publish(stores);
      const { queue, handle, fetchImpl, store } = printer();
      fetchImpl.mockRejectedValueOnce(new Error("lost response"))
        .mockResolvedValueOnce(Response.json({ outcome: "Ok", orders: [order] }));
      await queue.enqueue(submit);
      await expect(queue.runDue(handle)).rejects.toMatchObject({ status: 0 });
      expect(await queue.stats()).toMatchObject({ retrying: 1 });
      await world.ledger.recordRestriction(deletion);
      await queue.runDue(handle);
      expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET"]);
      expect(new URL(String(fetchImpl.mock.calls[1]![0])).searchParams.get("merchantReferences")).toBe(orderId);
      expect(store.recordOrder).toHaveBeenCalledExactlyOnceWith(submit, expect.objectContaining({ vendorOrderId }));
      expect(store.loadForSubmission).toHaveBeenCalledTimes(1);
      expect(await queue.stats()).toMatchObject({ pending: 2, retrying: 0 });
      expect(await queue.enqueue(cancel)).toBe(false);
      expect(await queue.enqueue(remove)).toBe(false);
      await witnessed(world);
    });

    it("keeps deletion pending when a create has no ID and the order is not yet visible", async () => {
      const { queue, handle, fetchImpl, store, dispatchDeletionTicket } = printer();
      fetchImpl.mockResolvedValueOnce(Response.json({ outcome: "Created", order: {} }))
        .mockResolvedValueOnce(Response.json({ outcome: "Ok", orders: [] }))
        .mockResolvedValueOnce(Response.json({ outcome: "Ok", orders: [order] }));
      await queue.enqueue(submit);
      await expect(queue.runDue(handle)).rejects.toThrow("uncertain_create");
      await queue.enqueue(remove);
      await expect(queue.runDue(handle)).rejects.toBeInstanceOf(AcceptancePending);
      expect(store.recordDeletion).not.toHaveBeenCalled();
      expect(dispatchDeletionTicket).not.toHaveBeenCalled();
      await queue.runDue(handle);
      expect(dispatchDeletionTicket).toHaveBeenCalledExactlyOnceWith(vendorOrderId);
      expect(store.recordDeletion).toHaveBeenCalledTimes(1);
      expect(store.loadForSubmission).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "GET"]);
    });

    it("reuses the same key when a lost POST is invisible on lookup and the job is retried", async () => {
      const { queue, handle, fetchImpl, store } = printer();
      fetchImpl.mockRejectedValueOnce(new Error("lost POST"))
        .mockResolvedValueOnce(Response.json({ outcome: "Ok", orders: [] }))
        .mockResolvedValueOnce(accepted());
      await queue.enqueue(submit);
      await expect(queue.runDue(handle)).rejects.toMatchObject({ status: 0 });
      await queue.runDue(handle);
      expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "GET", "POST"]);
      for (const [, init] of fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST")) {
        expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(printKey(submit));
        expect(JSON.parse(String(init?.body))).toMatchObject({ idempotencyKey: printKey(submit), merchantReference: orderId });
      }
      expect(store.recordOrder).toHaveBeenCalledTimes(1);
    });

    it("keeps HTTP 429 and server failures distinct from acceptance or an empty lookup", async () => {
      const { adapter, fetchImpl } = printer();
      const job = makePrintJob({ client_order_id: orderId });
      for (const status of [429, 500, 503]) {
        fetchImpl.mockImplementation(async () => Response.json({}, { status }));
        await expect(adapter.submit(job, printKey(submit), { generation: 1 })).rejects.toMatchObject({ status });
        await expect(adapter.quote(job)).rejects.toMatchObject({ status });
        await expect(adapter.lookup(orderId)).rejects.toMatchObject({ status });
      }
    });

    it("accepts cancellation only after a matching order read confirms it", async () => {
      const { adapter, fetchImpl } = printer();
      const actions = (available: string) => Response.json({ outcome: "Ok", cancel: { isAvailable: available } });
      const current = () => Response.json({ outcome: "Ok", order });
      const refused = { cancelled: false, reason: "Cancellation not confirmed" };
      fetchImpl.mockResolvedValueOnce(actions("No")).mockResolvedValueOnce(current());
      await expect(adapter.cancel(vendorOrderId)).resolves.toEqual(refused);
      fetchImpl.mockResolvedValueOnce(actions("Yes")).mockResolvedValueOnce(Response.json({ outcome: "Cancelled" }))
        .mockResolvedValueOnce(current());
      await expect(adapter.cancel(vendorOrderId)).resolves.toEqual(refused);
      for (const status of [404, 429, 500, 503]) {
        fetchImpl.mockResolvedValueOnce(Response.json({}, { status }));
        await expect(adapter.cancel(vendorOrderId)).rejects.toMatchObject({ status });
      }
    });

    it("refuses absent, failed and invalid ticket dispatch without recording deletion", async () => {
      const { adapter, config, dispatchDeletionTicket, queue, handle, fetchImpl, store } = printer();
      await expect(new ProdigiFulfillmentAdapter(config).requestDeletion(vendorOrderId)).rejects.toThrow("missing_dispatcher");
      dispatchDeletionTicket.mockRejectedValueOnce(new Error("dispatcher offline"))
        .mockResolvedValueOnce({ ...ticket, ticketId: " " });
      fetchImpl.mockResolvedValueOnce(Response.json({ outcome: "Ok", orders: [order] }));
      await queue.enqueue(remove);
      await expect(queue.runDue(handle)).rejects.toThrow("dispatcher offline");
      expect(store.recordDeletion).not.toHaveBeenCalled();
      await expect(adapter.requestDeletion(vendorOrderId)).rejects.toThrow("invalid_response");
      expect(dispatchDeletionTicket).toHaveBeenCalledTimes(2);
      expect(await queue.stats()).toMatchObject({ retrying: 1 });
    });

    it("rejects vendor confirmation without a proof reference", async () => {
      const { adapter, queue, handle, fetchImpl, store } = printer();
      fetchImpl.mockResolvedValueOnce(Response.json({ outcome: "Ok", orders: [order] }));
      vi.spyOn(adapter, "requestDeletion").mockResolvedValue({ vendor: "prodigi", vendorOrderId, status: "confirmed" });
      await queue.enqueue(remove);
      await expect(queue.runDue(handle)).rejects.toThrow("invalid_response");
      expect(store.recordDeletion).not.toHaveBeenCalled();
      expect(store.loadForSubmission).not.toHaveBeenCalled();
    });
  });

  describe("Receipt contract", () => {
    it("requires a verified prefix, positive generation and known status values", () => {
      expect(DeletionReceiptSchema.parse(provisional)).toEqual(provisional);
      for (const patch of [
        { internal_prefix_empty_verified_at: undefined }, { order_generation: 0 }, { status: "DONE" },
        { external_copies: { ...provisional.external_copies, print_vendor: "done" } },
      ]) expect(DeletionReceiptSchema.safeParse({ ...provisional, ...patch }).success).toBe(false);
    });

    it("rejects FINAL if any one of the three external copies is outstanding", () => {
      expect(DeletionReceiptSchema.parse(final)).toEqual(final);
      for (const slot of Object.keys(final.external_copies)) {
        const external_copies = { ...final.external_copies, [slot]: "outstanding" };
        expect(DeletionReceiptSchema.safeParse({ ...final, external_copies }).success).toBe(false);
        expect(DeletionReceiptSchema.safeParse({ ...provisional, external_copies }).success).toBe(true);
      }
    });

    it("enforces verification, issuance and finalization order and refuses inconsistent provisional status", () => {
      for (const receipt of [
        { ...final, finalized_at: undefined }, { ...final, finalized_at: verified },
        { ...final, internal_prefix_empty_verified_at: finalized }, { ...provisional, finalized_at: finalized },
        { ...provisional, external_copies: final.external_copies },
      ]) expect(DeletionReceiptSchema.safeParse(receipt).success).toBe(false);
    });
  });

  // These observations exercise the coordinator boundary only. The ledger has
  // no media or receipt port. Never let a schema parse or a successful print
  // cleanup count as proof from the private Mode B worker and deletion store.
  function needsPrivateRace(guarantee: string, today: string, observed: () => Promise<void>) {
    unresolved({
      guarantee, today, observed,
      async holds() {
        await observed();
        // Replace with the real private race when its simulator is available.
        // A green deployment must require positive proof, even if the ledger
        // and the print worker already satisfy all of their own checks.
        expect.fail("Missing private worker and deletion store evidence for " + guarantee);
      },
    });
  }

  describe("Private deletion guarantees still awaiting integration", () => {
    needsPrivateRace(
      "DELETING is terminal and increments order_generation: nothing succeeds afterwards",
      "concurrent duplicate requests converge on one ledger restriction, without a Mode B generation fence",
      async () => {
        for (const seed of [1, 8, 31]) {
          const world = makeWorld({ stores, store: { interleave: { random: seededRandom(seed) } } });
          const results = await Promise.all([world.ledger, world.newLedger(), world.newLedger()]
            .map(ledger => ledger.recordRestriction(deletion)));
          for (const result of results) {
            expect(result.witnessed).toBe(true);
            expect(result.entry).toEqual(results[0]!.entry);
          }
          const retry = await world.newLedger().recordRestriction(deletion);
          expect(retry.entry).toEqual(results[0]!.entry);
          await witnessed(world);
        }
      },
    );

    needsPrivateRace(
      "an upload that outlives its grant but lands within max_upload_duration is still swept",
      "a witnessed restriction alone cannot stop a previously authorized staging write",
      async () => {
        const world = await publish(stores);
        const fake = new FakeS3();
        const media = new R2ObjectStore(readStorageConfig(testEnv()).r2, {
          ...runtime,
          fetch: async request => {
            if (request.method === "PUT") {
              // The adapter has dispatched the request. Commit the restriction
              // before the simulated provider receives the body.
              await world.ledger.recordRestriction(deletion);
              await witnessed(world);
            }
            return fake.fetch(request);
          },
        });
        const key = "staging/" + orderId + "/1/1";
        await media.putIfAbsent(key, "late arrival");
        expect((await media.get(key))?.body).toBe("late arrival");
        expect(resolvePlay(await world.newLedger().reconstruct(), scan).reason).toBe("deleted_order");
      },
    );

    needsPrivateRace(
      "waits for a registered copy to drain, even past the horizon",
      "the print queue cannot withdraw a started job, and ledger finalization does not wait for its acceptance",
      async () => {
        const world = await publish(stores);
        const { queue, handle, fetchImpl, store } = printer();
        fetchImpl.mockImplementationOnce(async () => {
          await world.ledger.recordRestriction(deletion);
          expect(world.primary.pendingDurable.has(pending)).toBe(false);
          await queue.enqueue(remove);
          await expect(queue.runDue(handle)).rejects.toBeInstanceOf(AcceptancePending);
          expect(await queue.stats()).toMatchObject({ active: 1, retrying: 1 });
          expect(store.recordOrder).not.toHaveBeenCalled();
          return accepted();
        }).mockResolvedValueOnce(Response.json({ outcome: "Ok", orders: [] }));
        await queue.enqueue(submit);
        await queue.runDue(handle);
        expect(store.recordOrder).toHaveBeenCalledTimes(1);
        expect(store.recordDeletion).not.toHaveBeenCalled();
        expect(await queue.stats()).toMatchObject({ active: 0, pending: 1, retrying: 1 });
        await witnessed(world);
      },
    );

    needsPrivateRace(
      "two sweeps verify that objects, versions, multipart uploads and temporaries are absent",
      "ledger recovery preserves DELETE_ORDER independently of residual media under each order prefix",
      async () => {
        const world = await publish(stores);
        const { logA: media } = fakeStores();
        const keys = ["orders", "staging", "tmp"].map(prefix => prefix + "/" + orderId + "/1/1");
        for (const key of keys) await media.putIfAbsent(key, "fixture");
        await world.ledger.recordRestriction(deletion);
        await world.ledger.writeBaselineCheckpoint(1, "delete-before-sweep");
        expect((await world.newLedger().reconstruct()).deletedOrders.has(orderId)).toBe(true);
        expect(await media.list("")).toEqual(keys);
        // A changed object survives an attempt to delete the version seen
        // during the first listing. No fabricated version or multipart keys.
        const [first] = await media.listObjects("orders/" + orderId + "/");
        expect(first?.key).toBe(keys[0]);
        await media.putIfMatch(first!.key, "new copy", first!.etag!);
        await expect(media.deleteIfMatch(first!.key, first!.etag!)).rejects.toBeInstanceOf(PreconditionFailedError);
        expect((await media.get(first!.key))?.body).toBe("new copy");
      },
    );

    needsPrivateRace(
      "a lost witness commit is retried and finalized before any receipt exists",
      "the primary hook finalizes only on the witnessed retry and does not issue a receipt",
      async () => {
        const world = await publish(stores);
        const head = await world.witness.peekHead();
        world.witness.failNextCommits(1);
        const first = await world.ledger.recordRestriction(deletion);
        expect(first.witnessed).toBe(false);
        expect(await world.witness.peekHead()).toEqual(head);
        expect(world.primary.pendingDurable.has(pending)).toBe(true);
        expect(world.primary.trace).not.toContain("finalizeRestriction:DELETE_ORDER");
        const retry = await world.newLedger().recordRestriction(deletion);
        expect(retry.entry).toEqual(first.entry);
        expect(retry.witnessed).toBe(true);
        expect(world.primary.trace.filter(event => event === "finalizeRestriction:DELETE_ORDER")).toHaveLength(1);
        await witnessed(world);
      },
    );

    needsPrivateRace(
      "while Witness B stays down there is no receipt and no FINAL; both follow recovery",
      "a pending delete blocks the primary and cold recovery fails closed until Witness B returns",
      async () => {
        const world = await publish(stores);
        world.witness.unavailable = true;
        const first = await world.ledger.recordRestriction(deletion);
        expect(first.witnessed).toBe(false);
        expect(first.entry.kind).toBe("RESTRICT");
        expect(world.primary.deletedOrders.has(orderId)).toBe(true);
        expect(world.primary.pendingDurable.has(pending)).toBe(true);
        await expect(world.newLedger().reconstruct()).rejects.toBeInstanceOf(StorageUnavailableError);
        world.witness.unavailable = false;
        const lagging = await world.newLedger().reconstruct();
        expect(lagging.logASeq).toBe(lagging.witnessedSeq + 1);
        expect(resolvePlay(lagging, scan)).toEqual({ allowed: false, reason: "deleted_order" });
        await world.newLedger().recordRestriction(deletion);
        await witnessed(world);
      },
    );

    needsPrivateRace(
      "stays PROVISIONAL while Prodigi deletion is outstanding and becomes FINAL only after confirmation",
      "Prodigi returns a tracked outstanding ticket and the contract checks individual receipt snapshots",
      async () => {
        const { adapter, dispatchDeletionTicket } = printer();
        const result = await adapter.requestDeletion(vendorOrderId);
        expect(result).toEqual({ vendor: "prodigi", vendorOrderId, status: "outstanding", ...ticket });
        expect(dispatchDeletionTicket).toHaveBeenCalledExactlyOnceWith(vendorOrderId);
        const external_copies = { ...provisional.external_copies, print_vendor: result.status };
        expect(DeletionReceiptSchema.parse({ ...provisional, external_copies })).toEqual(provisional);
        expect(DeletionReceiptSchema.safeParse({ ...final, external_copies }).success).toBe(false);
        // A separate valid example does not establish a persisted transition.
        expect(DeletionReceiptSchema.parse(final)).toEqual(final);
      },
    );
  });
}
