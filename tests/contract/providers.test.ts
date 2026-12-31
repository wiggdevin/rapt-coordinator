import { describe, expect, it } from "vitest";
import {
  VercelProjectSchema, VercelSettlementRequestSchema, VercelInvalidTokenSchema, prodigiMinorUnits,
  ProdigiOrderResponseSchema, ProdigiOrdersListSchema, ProdigiCancelResponseSchema,
  ProdigiActionsSchema, ProdigiErrorSchema, ProdigiQuoteResponseSchema, ProdigiMoneySchema,
} from "../../src/contract/provisional.js";
import {
  CONTRACT_VERSION, VercelAliasRequestSchema, WitnessRecordSchema, WitnessHeadSchema,
} from "../../src/contract/jan-v1-contract.js";
import pkg from "../../package.json" with { type: "json" };
import readOnly from "../../docs/probes/vercel-prodigi-stripe-readonly.json" with { type: "json" };
import lifecycle from "../../docs/probes/prodigi-sandbox-order-lifecycle.json" with { type: "json" };
import conditional from "../../docs/probes/s3-conditional-writes.json" with { type: "json" };
import versions from "../../docs/probes/b2-version-semantics.json" with { type: "json" };
import deletion from "../../docs/probes/r2-conditional-delete.json" with { type: "json" };
import prodigi from "./fixtures/prodigi.json" with { type: "json" };
import witness from "./fixtures/witness.json" with { type: "json" };

it("publishes the locked version", () => {
  expect(CONTRACT_VERSION).toBe("1.1.0");
  expect(pkg.version).toBe(CONTRACT_VERSION);
});

describe("Vercel rollbackInfo projection", () => {
  const capture = readOnly.vercel_with_rollbackInfo;
  const production = {
    id: "<target>", readyState: capture["targets.production.readyState"],
    readySubstate: capture["targets.production.readySubstate"], target: capture["targets.production.target"],
  };
  const project = {
    lastAliasRequest: capture.lastAliasRequest, lastRollbackTarget: capture.lastRollbackTarget, targets: { production },
  };
  const request = {
    type: "promote", requestedAt: 1, fromDeploymentId: "<previous>",
    toDeploymentId: production.id, jobStatus: "succeeded",
  };

  it("requires both nullable keys and validates production when present", () => {
    expect(capture["targets.production.id_present"]).toBe(true);
    expect(VercelProjectSchema.parse({ ...project, extra: true })).toEqual(project);
    const parse = (fields: object) => VercelProjectSchema.safeParse({
      ...project, targets: { production: { ...production, ...fields } },
    }).success;
    expect(parse({ id: undefined })).toBe(false);
    expect(parse({ aliasAssigned: -1.5 })).toBe(false);
    expect(parse({ alias: Array(10000).fill("alias") })).toBe(false);
    expect(VercelProjectSchema.safeParse({ ...project, targets: { production: null } }).success).toBe(true);
    expect(VercelProjectSchema.safeParse({ ...project, lastRollbackTarget: { jobStatus: "unknown" } }).success).toBe(true);
    for (const key of ["lastAliasRequest", "lastRollbackTarget"]) {
      expect(VercelProjectSchema.safeParse({ ...project, [key]: undefined }).success).toBe(false);
    }
  });

  it("discards the legacy rollback value even with an own __proto__ key", () => {
    const mirror = JSON.parse('{"__proto__":{"untrusted":true}}');
    expect(Object.hasOwn(mirror, "__proto__")).toBe(true);
    const parsed = VercelProjectSchema.parse({ ...project, lastRollbackTarget: mirror });
    expect(parsed.lastRollbackTarget).toBeNull();
    const { lastRollbackTarget: omitted, ...missing } = project;
    expect(VercelProjectSchema.safeParse(missing).success).toBe(false);
  });

  it("accepts extra fields but requires every correlation and status field on wire requests", () => {
    const parse = (fields: object) => VercelProjectSchema.safeParse({ ...project, lastAliasRequest: fields });
    expect(parse({ ...request, extra: true }).success).toBe(true);
    for (const key of Object.keys(request)) {
      expect(parse({ ...request, [key]: undefined }).success).toBe(false);
    }
    expect(parse({ ...request, jobStatus: "unknown" }).success).toBe(false);
    expect(parse({ ...request, fromDeploymentId: null }).success).toBe(true);
    expect(VercelSettlementRequestSchema.safeParse({ ...request, type: "rollback", fromDeploymentId: null }).success).toBe(false);
    expect(VercelAliasRequestSchema.safeParse({ ...request, requestedAt: -1 }).success).toBe(false);
    expect(parse({ ...request, requestedAt: "1" }).success).toBe(false);
    expect(VercelAliasRequestSchema.safeParse({ type: "rollback", requestedAt: 0 }).success).toBe(true);
  });

  it("distinguishes invalid credentials from other forbidden responses", () => {
    expect(VercelInvalidTokenSchema.safeParse({ status: 401, error: { code: "unauthorized" } }).success).toBe(true);
    const probe = readOnly.vercel_invalid_token;
    const error = { code: probe["error.code"], invalidToken: probe["error.invalidToken"] };
    expect(VercelInvalidTokenSchema.parse({ status: probe.status, error }).error?.invalidToken).toBe(true);
    expect(VercelInvalidTokenSchema.safeParse({ status: 403, error: { code: "forbidden" } }).success).toBe(false);
  });
});

describe("Prodigi v4.0", () => {
  function withOrder(body: { outcome: string; order: object }) {
    return { ...body, order: { ...body.order, id: "<same-order>" } };
  }

  it("accepts the same order on replay and requires a cancelled stage on cancellation", () => {
    const create = { outcome: lifecycle.create.outcome, order: { status: lifecycle.create["order.status"], merchantReference: "<reference>" } };
    const get = { outcome: lifecycle.get.outcome, order: { status: lifecycle.get["order.status"] } };
    const orders = [create, prodigi.replay, get].map(body =>
      ProdigiOrderResponseSchema.parse(withOrder(body)));
    expect(orders[0]?.order.status).toEqual(lifecycle.create["order.status"]);
    expect(orders.map(o => o.outcome)).toEqual([
      lifecycle.create.outcome, lifecycle.idempotent_replay.outcome, lifecycle.get.outcome,
    ]);
    expect(orders[0]?.order.id === orders[1]?.order.id).toBe(lifecycle.idempotent_replay.same_order_id);
    expect(ProdigiOrderResponseSchema.safeParse(prodigi.create).success).toBe(false);
    expect(ProdigiOrdersListSchema.parse(prodigi.list).orders).toHaveLength(readOnly.prodigi_orders_list.count);
    expect(ProdigiCancelResponseSchema.parse(withOrder(prodigi.cancel)).outcome).toBe(lifecycle.cancel.outcome);
    expect(ProdigiCancelResponseSchema.safeParse(withOrder({ ...prodigi.cancel, order: prodigi.get.order })).success).toBe(false);
  });

  it("distinguishes warnings, unavailable cancellation and classified errors", () => {
    const order = withOrder(prodigi.create).order;
    for (const issues of [null, [{ errorCode: "warning" }]]) {
      expect(ProdigiOrderResponseSchema.safeParse({
        outcome: "CreatedWithIssues", order: { ...order, status: { stage: "InProgress", issues } },
      }).success).toBe(true);
    }
    for (const outcome of ["NotCancellable", "FailedToCancel", "ActionNotAvailable"]) {
      expect(ProdigiCancelResponseSchema.parse({ outcome, order }).outcome).toBe(outcome);
    }
    for (const status of [401, 403, 429, 500, 503]) {
      expect(ProdigiErrorSchema.parse({ status, body: { outcome: "error", diagnostic: "ignored" } }))
        .toEqual({ status, body: { outcome: "error" } });
    }
    for (const [status, outcome] of [
      [400, "ValidationFailed"], [400, "validationFailed"], [405, "methodNotAllowed"],
      [409, "InProgress"], [415, "invalidContentType"],
    ]) {
      const error = { status, body: { outcome } };
      expect(ProdigiErrorSchema.parse(error)).toEqual(error);
      expect(ProdigiErrorSchema.safeParse({ ...error, nonJson: true }).success).toBe(false);
    }
    expect(ProdigiErrorSchema.safeParse({ status: 200 }).success).toBe(false);
    expect(ProdigiOrdersListSchema.safeParse({ outcome: "Ok", orders: [{}] }).success).toBe(false);
    const status = { stage: "InProgress", details: { constructor: "bad" } };
    expect(ProdigiOrderResponseSchema.safeParse({ outcome: "Ok", order: { ...order, status } }).success).toBe(false);
  });

  it("bounds status detail record counts and key lengths", () => {
    const accepts = (details: object) => ProdigiOrderResponseSchema.safeParse(withOrder({
      outcome: "Ok", order: { status: { stage: "InProgress", details } },
    })).success;
    expect(accepts({ shipping: "NotStarted" })).toBe(true);
    expect(accepts(Object.fromEntries(Array.from({ length: 129 }, (_, i) => [i, "value"])))).toBe(false);
    expect(accepts({ ["x".repeat(513)]: "value" })).toBe(false);
  });

  it("rejects empty successful quotes, missing warnings and conflicting error bodies", () => {
    expect(ProdigiQuoteResponseSchema.safeParse({ outcome: "Created", quotes: [] }).success).toBe(false);
    expect(ProdigiQuoteResponseSchema.safeParse({ ...readOnly.prodigi_quote.shape, issues: [] }).success).toBe(false);
    expect(ProdigiErrorSchema.safeParse({ status: 500, body: { outcome: "timedOut" }, nonJson: true }).success).toBe(false);
  });

  it("accepts paused orders with only an ID while requiring status otherwise", () => {
    for (const outcome of ["onHold", "OnHold"]) {
      expect(ProdigiOrderResponseSchema.parse(withOrder({ outcome, order: {} })).outcome).toBe(outcome);
      expect(ProdigiOrderResponseSchema.safeParse(withOrder({ ...prodigi.create, outcome })).success).toBe(true);
      expect(ProdigiOrderResponseSchema.safeParse({ outcome, order: {} }).success).toBe(false);
    }
    expect(ProdigiOrderResponseSchema.safeParse(withOrder({ outcome: "Created", order: {} })).success).toBe(false);
  });

  it("accepts the documented short quote and keeps every supplied cost in one currency", () => {
    const { items, shipping } = readOnly.prodigi_quote.shape.quotes[0]!.costSummary;
    const costSummary = { items, shipping };
    for (const outcome of ["Created", "created", "Ok", "ok"]) {
      const quote = { outcome, quotes: [{ shipmentMethod: "Budget", costSummary }] };
      expect(ProdigiQuoteResponseSchema.parse(quote)).toEqual(quote);
    }
    const warnings = { ...readOnly.prodigi_quote.shape, quotes: [{ costSummary }] };
    expect(ProdigiQuoteResponseSchema.safeParse(warnings).success).toBe(true);
    expect(ProdigiQuoteResponseSchema.safeParse({ ...warnings, outcome: "createdWithIssues" }).success).toBe(true);
  });

  it("accepts both documented and captured cancellation casing without confirming failures", () => {
    for (const outcome of ["cancelled", "Cancelled"]) {
      const order = { status: { stage: outcome } };
      expect(ProdigiCancelResponseSchema.parse(withOrder({ outcome, order })).outcome).toBe(outcome);
    }
    for (const outcome of ["failedToCancel", "actionNotAvailable", "FailedToCancel", "ActionNotAvailable"]) {
      expect(ProdigiCancelResponseSchema.parse({ outcome, order: null }).outcome).toBe(outcome);
    }
  });

  it("distinguishes missing entities from missing endpoints in both casings", () => {
    for (const outcome of ["entityNotFound", "EntityNotFound", "endpointDoesNotExist", "EndpointDoesNotExist"]) {
      const error = { status: 404, body: { outcome } };
      expect(ProdigiErrorSchema.parse(error)).toEqual(error);
    }
    expect(ProdigiErrorSchema.safeParse({ status: 404, body: { outcome: "unknown" } }).success).toBe(false);
  });

  it("reads action flags as strings and distinguishes the two observed failure forms", () => {
    const actions = lifecycle.actions.body;
    expect(ProdigiActionsSchema.parse(actions).cancel.isAvailable).toBe("Yes");
    expect(ProdigiActionsSchema.safeParse({ ...actions, cancel: { isAvailable: true } }).success).toBe(false);
    expect(ProdigiErrorSchema.parse(prodigi.notFound).status).toBe(readOnly.prodigi_order_not_found.status);
    expect(ProdigiErrorSchema.parse(prodigi.malformed).status).toBe(readOnly.prodigi_order_validation_error.status);
  });

  it("retains the tax warning and decimal strings in the captured quote", () => {
    const quote = ProdigiQuoteResponseSchema.parse(readOnly.prodigi_quote.shape);
    expect(quote).toMatchObject({ outcome: "CreatedWithIssues", issues: [
      { errorCode: "destinationCountryCode.UsSalesTaxWarning" },
    ] });
    expect(quote.quotes[0]?.costSummary.shipping.amount).toBe("5.00");
    expect(quote.quotes[0]?.items?.[0]?.unitCost).toEqual({ amount: "2.25", currency: "USD" });
    expect(prodigiMinorUnits("0", 0)).toBe(0n);
    expect(prodigiMinorUnits("9007199254740993.1000", 2)).toBe(900719925474099310n);
    expect(() => prodigiMinorUnits("0.001", 2)).toThrow();
    const summary = quote.quotes[0]!.costSummary;
    summary.branding = null;
    expect(ProdigiQuoteResponseSchema.safeParse(quote).success).toBe(true);
    summary.shipping.currency = "GBP";
    expect(ProdigiQuoteResponseSchema.safeParse(quote).success).toBe(false);
    expect(ProdigiQuoteResponseSchema.safeParse({ ...quote, quotes: [] }).success).toBe(true);
    for (const amount of [2.25, "2.25x", "1e2", "", "1".repeat(200000)]) {
      expect(ProdigiMoneySchema.safeParse({ amount, currency: "USD" }).success).toBe(false);
    }
  });
});

describe("storage evidence", () => {
  it("reserves conditional decisions for R2 and checks B2 versions instead", () => {
    expect(deletion.steps.slice(3, 7).map(s => s.status)).toEqual([412, 200, 204, 404]);
    const [r2, b2] = conditional.results;
    expect(r2?.steps.find(s => s.tally)?.tally).toEqual({ "200": 1, "412:PreconditionFailed": 11 });
    expect(b2?.steps.find(s => s.tally)?.tally).toEqual({ "501:NotImplemented": 12 });
    expect(versions.steps[0]?.list_order).toBe("newest-first");
    expect(versions.steps[2]?.body_is_second).toBe(true);
    expect(versions.steps[3]?.versions_listed_each_pass).toEqual([12, 12, 12, 12, 12]);
  });

  it("only positive, hash-bound records can contribute to a derived head", () => {
    const record = { ...witness, head_hash: "a".repeat(64) };
    expect(WitnessHeadSchema.parse(WitnessRecordSchema.parse(record))).toEqual(record);
    expect(WitnessRecordSchema.safeParse({ ...record, seq: 0 }).success).toBe(false);
    expect(WitnessRecordSchema.safeParse({ ...record, head_hash: "invalid" }).success).toBe(false);
    const genesis = { ...witness, seq: 0, head_hash: "GENESIS" };
    expect(WitnessHeadSchema.parse(genesis)).toEqual(genesis);
  });
});
