import { expect, it } from "vitest";
import * as core from "../../src/contract/jan-v1-contract.js";
import * as provisional from "../../src/contract/provisional.js";

const now = "2026-12-30T00:00:00Z";
const later = "2026-12-30T04:00:00Z";
const offset = "2026-12-29T16:00:00-08:00";
const hash = "a".repeat(64);
const unsafe = Number.MAX_SAFE_INTEGER + 1;

it("separates provisional exports and rejects null on every exported schema", () => {
  for (const name in provisional) expect(core).not.toHaveProperty(name);
  for (const [name, schema] of Object.entries({ ...core, ...provisional })) {
    if (typeof schema === "object" && "safeParse" in schema) {
      expect(schema.safeParse(null).success, name).toBe(false);
    }
  }
});

it("requires exactly the reference appropriate for each decision", () => {
  for (const decision of ["COMMIT", "ABORT"]) {
    const base = { op_id: "operation", decision, decided_at: now };
    const accepts = (fields: object) => core.DecisionMutexSchema.safeParse({ ...base, ...fields }).success;
    expect(accepts({ ref_seq: 1 })).toBe(true);
    expect(accepts({ ref_intent_id: "intent" })).toBe(decision === "ABORT");
    expect(accepts({})).toBe(false);
    expect(accepts({ ref_seq: 1, ref_intent_id: "intent" })).toBe(false);
    expect(accepts({ ref_seq: unsafe })).toBe(false);
  }
});

const base = { epoch: 0, seq: 2, prev_hash: hash, entry_hash: hash, op_id: "operation", ts: now };
const restriction = { ...base, kind: "RESTRICT", op_type: "WITHDRAW_COPY", payload: { copy_id: "copy" } };
it("binds operation classes, encrypted blobs, decision hashes and earlier sequence references", () => {
  const proposal = { ...base, kind: "PROPOSE", op_type: "BATCH_MINTED", payload_blob_key: "blob", payload_sha256: hash };
  const commit = { ...base, kind: "COMMIT", decision_hash: hash, ref_seq: 1 };
  const abort = { ...base, kind: "ABORT", decision_hash: hash, ref_intent_id: "intent" };
  for (const value of [restriction, proposal, commit, abort]) {
    expect(core.LogAEntrySchema.parse(value)).toEqual(value);
  }
  for (const value of [restriction, proposal]) {
    for (const fields of [{ ref_seq: 1 }, { ref_intent_id: "intent" }, { decision_hash: hash }]) {
      expect(core.LogAEntrySchema.safeParse({ ...value, ...fields }).success).toBe(false);
    }
  }
  for (const value of [restriction, commit, abort]) {
    for (const fields of [{ payload_sha256: hash }, { payload_blob_key: "blob" }]) {
      expect(core.LogAEntrySchema.safeParse({ ...value, ...fields }).success).toBe(false);
    }
  }
  for (const value of [commit, abort]) {
    expect(core.LogAEntrySchema.safeParse({ ...value, op_type: "BATCH_MINTED" }).success).toBe(false);
    expect(core.LogAEntrySchema.safeParse({ ...value, payload: {} }).success).toBe(false);
  }
  for (const value of [
    { ...proposal, payload_sha256: undefined },
    { ...restriction, seq: unsafe }, { ...restriction, epoch: unsafe }, { ...restriction, prev_hash: "bad" },
    { ...restriction, op_type: proposal.op_type }, { ...restriction, payload: undefined }, { ...restriction, payload: {} },
    { ...proposal, op_type: restriction.op_type }, { ...proposal, payload_blob_key: undefined },
    { ...proposal, payload: {} }, { ...commit, ref_seq: 2 }, { ...commit, decision_hash: undefined },
    { ...commit, ref_seq: undefined }, { ...abort, ref_seq: 1 }, { ...abort, ref_intent_id: undefined },
  ]) expect(core.LogAEntrySchema.safeParse(value).success).toBe(false);
});

const manifest = {
  manifest_version: 1, ledger_seq: 1, release_epoch: 1, generated_at: now, editions: {},
  tombstoned_editions: [], tombstoned_bundles: [], signature_kid: "key", signature_hex: hash,
};
it.each(["__proto__", "prototype", "constructor"])("rejects %s before key stripping and inside arrays", key => {
  const bad = { [key]: "value" };
  for (const payload of [{ ...restriction.payload, ...bad }, { ...restriction.payload, nested: [bad] }]) {
    expect(core.LogAEntrySchema.safeParse({ ...restriction, payload }).success).toBe(false);
  }
  expect(core.SignedEdgeManifestSchema.safeParse({ ...manifest, editions: bad }).success).toBe(false);
});

it("enforces the four-hour approval window and distinct signers", () => {
  const approval = {
    approval_id: "approval", edition_id: "edition", release_epoch: 1, git_sha: "a".repeat(40),
    deployment_id: "deployment", env_config_digest: hash, bundle_sha256: hash, release_rev: 1,
    rights_rev: 1, receipt_id: "receipt", proposer_id: "proposer", approver_id: "approver",
    pre_signed_rollback_targets: [], nonce: "nonce", issued_at: now, expires_at: later, signature: "signature",
  };
  // Exactly four hours, regardless of the host clock.
  expect(core.ApprovalEnvelopeSchema.parse(approval)).toEqual(approval);
  const { issued_at: omitted, ...missing } = approval;
  expect(core.ApprovalEnvelopeSchema.safeParse(missing).success).toBe(false);
  for (const fields of [
    { approver_id: "proposer" }, { git_sha: "invalid" }, { signature: " " }, { nonce: "\t" },
    { approver_id: " proposer " }, { proposer_id: " approver " },
    { pre_signed_rollback_targets: Array(257).fill("target") },
    { expires_at: now }, { expires_at: "2026-12-29T23:59:59.999Z" },
    { expires_at: "2026-12-30T04:00:00.001Z" },
    { issued_at: undefined, expires_at: "2020-01-01T00:00:00Z" },
  ]) expect(core.ApprovalEnvelopeSchema.safeParse({ ...approval, ...fields }).success).toBe(false);
});

it("ties deletion finalization to every external copy", () => {
  const receipt = {
    receipt_id: "receipt", order_id: "order", order_generation: 1, issued_at: now,
    internal_prefix_empty_verified_at: now, status: "FINAL", finalized_at: later,
    external_copies: { print_vendor: "confirmed", ai_vendor: "confirmed", downloaded_print_composite: "not_applicable" },
  };
  expect(core.DeletionReceiptSchema.parse(receipt)).toEqual(receipt);
  expect(core.DeletionReceiptSchema.safeParse({ ...receipt, finalized_at: undefined }).success).toBe(false);
  for (const fields of [
    { internal_prefix_empty_verified_at: later },
    { issued_at: later, finalized_at: now },
    { status: "PROVISIONAL", finalized_at: undefined },
  ]) expect(core.DeletionReceiptSchema.safeParse({ ...receipt, ...fields }).success).toBe(false);
  for (const key of Object.keys(receipt.external_copies)) {
    const pending = { ...receipt, external_copies: { ...receipt.external_copies, [key]: "outstanding" } };
    expect(core.DeletionReceiptSchema.safeParse(pending).success).toBe(false);
    const provisional = { ...pending, status: "PROVISIONAL" };
    expect(core.DeletionReceiptSchema.safeParse(provisional).success).toBe(false);
    expect(core.DeletionReceiptSchema.safeParse({ ...provisional, finalized_at: undefined }).success).toBe(true);
  }
});

it("validates lease intervals, manifest signatures, grants and witness bounds", () => {
  const intent = { intent_id: "intent", op_id: "op", action: "PROMOTE", publication_rev: 1, expected_epoch: 1,
    prev_deployment_id: "old", target_deployment_id: "next", prev_last_alias_request: null, started_at: now };
  const lease = { intent, lease_generation: 1, holder_id: "holder", token_id: "token", acquired_at: now, expires_at: later };
  expect(core.ExternalShellLeaseSchema.parse(lease)).toEqual(lease);
  expect(core.ExternalShellLeaseSchema.safeParse({ ...lease, expires_at: now }).success).toBe(false);
  expect(core.SignedEdgeManifestSchema.parse(manifest)).toEqual(manifest);
  expect(core.SignedEdgeManifestSchema.safeParse({ ...manifest, signature_hex: "g".repeat(64) }).success).toBe(false);
  expect(core.PlayEntitlementResponseSchema.safeParse({ allowed: true, reason: "withdrawn_copy" }).success).toBe(false);
  const head = { epoch: 1, seq: 1, head_hash: hash, updated_at: now };
  for (const fields of [{ epoch: unsafe }, { seq: unsafe }, { head_hash: "GENESIS" }, { updated_at: offset }]) {
    expect(core.WitnessHeadSchema.safeParse({ ...head, ...fields }).success).toBe(false);
    expect(core.WitnessRecordSchema.safeParse({ ...head, ...fields }).success).toBe(false);
  }
});

it("accepts offsets only at print boundaries and requires HTTPS and uppercase countries", () => {
  const url = "https://example.invalid/";
  const recipient = { name: "name", line1: "line", city: "city", postal_code: "code", country_code: "US" };
  const job = { client_order_id: "order", edition_id: "edition", sku: "sku", copies: 1, recipient,
    fulfillment_mode: "direct_gift_mail", artwork_url: url, artwork_sha256: hash, delivery_deadline: offset };
  const event = { event_id: "event", vendor: "prodigi", vendor_order_id: "order", client_order_id: "order",
    status: "accepted", occurred_at: offset, tracking_url: url };
  expect(core.PrintEventSchema.parse(event)).toEqual(event);
  expect(core.PrintJobSchema.parse(job)).toEqual(job);
  expect(core.PrintAddressSchema.safeParse({ ...recipient, country_code: "us" }).success).toBe(false);
  for (const bad of ["http://example.invalid/", "javascript:void(0)"]) {
    expect(core.PrintJobSchema.safeParse({ ...job, artwork_url: bad }).success).toBe(false);
    expect(core.PrintEventSchema.safeParse({ ...event, tracking_url: bad }).success).toBe(false);
    expect(core.PlayEntitlementResponseSchema.safeParse({ allowed: true, reason: "active", bundle_url: bad }).success).toBe(false);
  }
});

it("rejects whitespace and controls in raw HTTPS URLs", () => {
  const url = "https://example.invalid/";
  const accepts = (suffix: string) => core.EditionPointerSchema.shape.bundle_url.safeParse(url + suffix).success;
  expect(accepts("a%20b")).toBe(true);
  for (const suffix of ["\r\nX-Injected: 1", "a\tb", "a b", "a\n", "\u00a0", "\0", "\x7f", "\u0085"]) {
    expect(accepts(suffix)).toBe(false);
  }
});

it("bounds URLs, identifiers and tombstone lists", () => {
  const url = "https://example.invalid/";
  expect(core.EditionPointerSchema.shape.bundle_url.safeParse(url.padEnd(8193, "a")).success).toBe(false);
  expect(core.NonEmptyString.safeParse("a".repeat(513)).success).toBe(false);
  for (const fields of [
    { tombstoned_editions: Array(100001).fill("edition") },
    { tombstoned_bundles: Array(100001).fill(hash) },
  ]) expect(core.SignedEdgeManifestSchema.safeParse({ ...manifest, ...fields }).success).toBe(false);
});

it("bounds nested payload depth, strings, numbers, arrays and objects", () => {
  const accepts = (extra: unknown) => core.LogAEntrySchema.safeParse({
    ...restriction, payload: { ...restriction.payload, extra },
  }).success;
  let nested: unknown = null;
  for (let i = 0; i < 31; i++) nested = [nested];
  expect(accepts(nested)).toBe(true);
  for (const value of [
    [nested], "x".repeat(65537), unsafe, -unsafe, Array(10001).fill(0),
    Object.fromEntries(Array.from({ length: 10001 }, (_, i) => [i, 0])),
    { ["x".repeat(513)]: 1 },
  ]) expect(accepts(value)).toBe(false);
});

it("rejects empty keys at every payload depth", () => {
  for (const extra of [{ "": true }, { nested: [{ "": true }] }]) {
    const payload = { ...restriction.payload, ...extra };
    expect(core.LogAEntrySchema.safeParse({ ...restriction, payload }).success).toBe(false);
  }
});

it("binds every manifest key to the edition it describes", () => {
  const pointer = {
    edition_id: "edition", design_id: "design", bundle_sha256: hash, bundle_url: "https://example.invalid/",
    min_shell_version: "1", generic_public: true, status: "active", publication_rev: 1, release_epoch: 1, updated_at: now,
  };
  const accepts = (key: string) => core.SignedEdgeManifestSchema.safeParse({
    ...manifest, editions: { [key]: pointer },
  }).success;
  expect(accepts(pointer.edition_id)).toBe(true);
  expect(accepts("other")).toBe(false);
});

it("withholds playback URLs and tokens on denial and rejects blank tokens", () => {
  const denied = { allowed: false, reason: "withdrawn_edition" };
  const active = { allowed: true, reason: "active" };
  const access = { bundle_url: "https://example.invalid/", personalized_media_token: "media" };
  const accepts = (value: object) => core.PlayEntitlementResponseSchema.safeParse(value).success;
  expect(accepts(denied)).toBe(true);
  expect(accepts({ ...active, ...access })).toBe(true);
  expect(accepts({ ...denied, bundle_url: access.bundle_url })).toBe(false);
  expect(accepts({ ...denied, personalized_media_token: access.personalized_media_token })).toBe(false);
  for (const token of ["", " "]) expect(accepts({ ...active, personalized_media_token: token })).toBe(false);
});
