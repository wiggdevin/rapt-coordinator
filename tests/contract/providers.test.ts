import { describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION, VercelAliasRequestSchema, VercelProjectSchema, VercelInvalidTokenSchema,
  ProdigiOrderResponseSchema, ProdigiOrdersListSchema, ProdigiCancelResponseSchema,
  ProdigiActionsSchema, ProdigiErrorSchema, ProdigiQuoteResponseSchema, ProdigiMoneySchema,
  WitnessRecordSchema, WitnessHeadSchema,
} from "../../src/contract/jan-v1-contract.js";
import pkg from "../../package.json";
import readOnly from "../../docs/probes/vercel-prodigi-stripe-readonly.json";
import lifecycle from "../../docs/probes/prodigi-sandbox-order-lifecycle.json";
import conditional from "../../docs/probes/s3-conditional-writes.json";
import versions from "../../docs/probes/b2-version-semantics.json";
import vercel from "./fixtures/vercel.json";
import prodigi from "./fixtures/prodigi.json";
import witness from "./fixtures/witness.json";

it("publishes the locked version", () => {
  expect(CONTRACT_VERSION).toBe("1.0.0");
  expect(pkg.version).toBe(CONTRACT_VERSION);
});

describe("Vercel rollbackInfo projection", () => {
  const production = { ...vercel.targets.production, id: "<target>" };
  const project = { ...vercel, targets: { production } };
  const request = {
    type: "promote", requestedAt: 1, fromDeploymentId: "<previous>",
    toDeploymentId: production.id, jobStatus: "succeeded",
  };

  it("requires both nullable keys and a production deployment even before the first promote", () => {
    const capture = readOnly.vercel_with_rollbackInfo;
    expect(capture["targets.production.id_present"]).toBe(true);
    expect(VercelProjectSchema.parse({ ...project, extra: true })).toEqual(project);
    expect(production.readySubstate).toBe(capture["targets.production.readySubstate"]);
    expect(VercelProjectSchema.safeParse(vercel).success).toBe(false);
    for (const key of ["lastAliasRequest", "lastRollbackTarget"]) {
      expect(VercelProjectSchema.safeParse({ ...project, [key]: undefined }).success).toBe(false);
    }
  });

  it("accepts extra fields but requires every correlation and status field on wire requests", () => {
    const parse = (fields: object) => VercelProjectSchema.safeParse({ ...project, lastAliasRequest: fields });
    expect(parse({ ...request, extra: true }).success).toBe(true);
    for (const key of Object.keys(request)) {
      expect(parse({ ...request, [key]: undefined }).success).toBe(false);
    }
    expect(parse({ ...request, jobStatus: "unknown" }).success).toBe(false);
    expect(parse({ ...request, fromDeploymentId: null }).success).toBe(false);
    expect(parse({ ...request, requestedAt: "1" }).success).toBe(false);
    expect(VercelAliasRequestSchema.safeParse({ type: "rollback", requestedAt: 0 }).success).toBe(true);
  });

  it("distinguishes invalid credentials from other forbidden responses", () => {
    const probe = readOnly.vercel_invalid_token;
    const error = { code: probe["error.code"], invalidToken: probe["error.invalidToken"] };
    expect(VercelInvalidTokenSchema.parse({ status: probe.status, error }).error.invalidToken).toBe(true);
    expect(VercelInvalidTokenSchema.safeParse({ status: 403, error: { code: "forbidden" } }).success).toBe(false);
  });
});

describe("Prodigi v4.0", () => {
  function withOrder(body: { outcome: string; order: object }) {
    return { ...body, order: { ...body.order, id: "<same-order>" } };
  }

  it("accepts the same order on replay and requires a cancelled stage on cancellation", () => {
    const orders = [prodigi.create, prodigi.replay, prodigi.get].map(body =>
      ProdigiOrderResponseSchema.parse(withOrder(body)));
    expect(orders.map(o => o.outcome)).toEqual([
      lifecycle.create.outcome, lifecycle.idempotent_replay.outcome, lifecycle.get.outcome,
    ]);
    expect(orders[0]?.order.id === orders[1]?.order.id).toBe(lifecycle.idempotent_replay.same_order_id);
    expect(ProdigiOrderResponseSchema.safeParse(prodigi.create).success).toBe(false);
    expect(ProdigiOrdersListSchema.parse(prodigi.list).orders).toHaveLength(readOnly.prodigi_orders_list.count);
    expect(ProdigiCancelResponseSchema.parse(withOrder(prodigi.cancel)).outcome).toBe(lifecycle.cancel.outcome);
    expect(ProdigiCancelResponseSchema.safeParse(withOrder({ ...prodigi.cancel, order: prodigi.get.order })).success).toBe(false);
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
    for (const amount of [2.25, "2.25x", "1e2", ""]) {
      expect(ProdigiMoneySchema.safeParse({ amount, currency: "USD" }).success).toBe(false);
    }
  });
});

describe("storage evidence", () => {
  it("reserves conditional decisions for R2 and checks B2 versions instead", () => {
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
