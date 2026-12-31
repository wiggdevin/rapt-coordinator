import { expect, it } from "vitest";
import { ExternalShellLeaseSchema, EmergencyRollbackAuthorizationSchema } from "../../src/contract/jan-v1-contract.js";

const intent = {
  intent_id: "intent", op_id: "op", action: "PROMOTE", publication_rev: 1, expected_epoch: 1,
  prev_deployment_id: "old", target_deployment_id: "next", prev_last_alias_request: null,
  started_at: "2026-12-30T00:00:00Z",
};
const lease = {
  intent, lease_generation: 1, holder_id: "holder", token_id: "label",
  acquired_at: intent.started_at, expires_at: "2026-12-30T01:00:00Z",
};
const prepared = {
  project_id: "project", context: { kind: "publication", approval_hash: "a".repeat(64) },
  phase: "PREPARED", refusals: [],
};

it("preserves legacy leases without inventing proof of non-dispatch", () => {
  expect(ExternalShellLeaseSchema.parse(lease)).toEqual(lease);
  expect(ExternalShellLeaseSchema.parse({ ...lease, dispatch: prepared }).dispatch).toEqual(prepared);
});

it("rejects inconsistent phases and unsanitized dispatch records", () => {
  for (const change of [
    { phase: "UNKNOWN" }, { phase: "REJECTED" }, { phase: "REJECTED", refusals: [500] },
    { phase: "EPOCH_PENDING" }, { phase: "EPOCH_WITNESSED" }, { phase: "SETTLED" },
    { phase: "SETTLED", settlement: { outcome: "succeeded", productionDeploymentId: "other" } },
    { context: { kind: "reversion", source_op_id: "other" } }, { response: "unexpected" },
  ]) {
    expect(ExternalShellLeaseSchema.safeParse({ ...lease, dispatch: { ...prepared, ...change } }).success).toBe(false);
  }
});

it("requires a single-generation emergency authorization and distinct deployments", () => {
  const authorization = {
    project_id: "project", source_deployment_id: "old", target_deployment_id: "next",
    target_shell_version: "1.2.0", expected_epoch: 0, lease_generation: 1,
    expires_at: lease.expires_at, nonce: "once", signature: "fixture",
  };
  expect(EmergencyRollbackAuthorizationSchema.parse(authorization)).toEqual(authorization);
  for (const key of Object.keys(authorization)) {
    expect(EmergencyRollbackAuthorizationSchema.safeParse({ ...authorization, [key]: undefined }).success).toBe(false);
  }
  expect(EmergencyRollbackAuthorizationSchema.safeParse({ ...authorization, target_deployment_id: "old" }).success).toBe(false);
});
