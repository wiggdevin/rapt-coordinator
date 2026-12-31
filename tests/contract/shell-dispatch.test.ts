import { expect, it } from "vitest";
import { ExternalShellLeaseSchema } from "../../src/contract/jan-v1-contract.js";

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
  const valid = { ...prepared, phase: "REJECTED", refusals: Array(16).fill(422) };
  expect(ExternalShellLeaseSchema.safeParse({ ...lease, dispatch: valid }).success).toBe(true);
  for (const change of [
    { ...valid, refusals: Array(17).fill(422) }, { epoch_seq: 1 },
    { settlement: { outcome: "failed", productionDeploymentId: "old" } },
    { phase: "UNKNOWN" }, { phase: "REJECTED" }, { phase: "REJECTED", refusals: [500] },
    { phase: "EPOCH_PENDING" }, { phase: "EPOCH_WITNESSED" }, { phase: "SETTLED" },
    { phase: "SETTLED", settlement: { outcome: "succeeded", productionDeploymentId: "other" } },
    { context: { kind: "reversion", source_op_id: "other" } }, { response: "unexpected" },
  ]) {
    expect(ExternalShellLeaseSchema.safeParse({ ...lease, dispatch: { ...prepared, ...change } }).success).toBe(false);
  }
  const rollback = { ...lease, intent: { ...intent, action: "ROLLBACK" } };
  const reversion = { ...prepared, context: { kind: "reversion", source_op_id: "op" } };
  for (const dispatch of [prepared, { ...reversion, phase: "CANCELLING" }]) {
    expect(ExternalShellLeaseSchema.safeParse({ ...rollback, dispatch }).success).toBe(false);
  }
});

it.each(["PREPARED", "EPOCH_PENDING", "EPOCH_WITNESSED"])("rejects refusal evidence in %s", phase => {
  const rollback = { ...lease, intent: { ...intent, action: "ROLLBACK" } };
  const dispatch = {
    ...prepared, phase, epoch_seq: phase === "EPOCH_WITNESSED" ? 1 : undefined,
    context: { kind: "takeover", source_op_id: "op", epoch_op_id: "epoch", shell_version: "1.0.0" },
  };
  expect(ExternalShellLeaseSchema.safeParse({ ...rollback, dispatch }).success).toBe(true);
  expect(ExternalShellLeaseSchema.safeParse({ ...rollback, dispatch: { ...dispatch, refusals: [409] } }).success).toBe(false);
});
