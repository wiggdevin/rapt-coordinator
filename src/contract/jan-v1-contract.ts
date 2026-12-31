import { z } from "zod";
import { Payload } from "./validation.js";

/**
 * Locked January v1 shared contract (jan-v1-contract).
 * Consumed by rapt-coordinator, rapt-private, site/ (raptcards.com), and chaos tests.
 */

/**
 * 1.1.0 — provisional Prodigi quote items, nested warnings, shipment data, dates and pagination.
 * 1.0.0 — stable core contracts and a separate provisional provider subpath.
 */
export const CONTRACT_VERSION = "1.1.0";
const HttpsUrl = z.string().max(8192).url().regex(/^https:\/\/[^\s\p{Cc}]+$/iu);
const Timestamp = z.string().max(40).datetime();
const ExternalTimestamp = z.string().max(40).datetime({ offset: true });

export const NonEmptyString = z.string().max(512).regex(/\S/);
export const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/i, "Must be 64-char hex sha256");

export const BundleEnvelopeSchema = z.object({
  envelope_version: z.literal(1),
  schema: NonEmptyString,
  entitlement_protocol: NonEmptyString,
  min_shell_version: NonEmptyString,
});
export type BundleEnvelope = z.infer<typeof BundleEnvelopeSchema>;

export const PlayEntitlementResponseSchema = z.object({
  allowed: z.boolean(),
  reason: z.enum(["active", "withdrawn_edition", "withdrawn_copy", "expired_personalization", "unavailable"]),
  edition_id: NonEmptyString.optional(),
  bundle_url: HttpsUrl.optional(),
  personalized_media_token: z.string().max(8192).regex(/\S/).optional(),
  lease_expires_at: Timestamp.optional(),
}).refine(value => value.allowed === (value.reason === "active"), "Inconsistent entitlement")
  .refine(value => value.allowed || (value.bundle_url === undefined && value.personalized_media_token === undefined),
    "Denied playback cannot include access credentials");
export type PlayEntitlementResponse = z.infer<typeof PlayEntitlementResponseSchema>;

/** Asymmetric Two-Phase WAL (Log A + Witness B + Atomic Decision Mutex). */
export const RestrictingOpTypeSchema = z.enum([
  "WITHDRAW_EDITION",
  "WITHDRAW_COPY",
  "DELETE_ORDER",
  "EPOCH_INCREMENT",
]);
export type RestrictingOpType = z.infer<typeof RestrictingOpTypeSchema>;

export const GrantingOpTypeSchema = z.enum([
  "EDITION_POINTER_SET",
  "BATCH_MINTED",
  "CREDENTIAL_MAPPED",
  "REINSTATE_EDITION",
  "REINSTATE_COPY",
  "BASELINE_CHECKPOINT",
]);
export type GrantingOpType = z.infer<typeof GrantingOpTypeSchema>;

export const LogEntryKindSchema = z.enum(["RESTRICT", "PROPOSE", "COMMIT", "ABORT"]);
export type LogEntryKind = z.infer<typeof LogEntryKindSchema>;

export const DecisionValueSchema = z.enum(["COMMIT", "ABORT"]);
export type DecisionValue = z.infer<typeof DecisionValueSchema>;

function validReference(decision: DecisionValue, seq?: number, intent?: string) {
  return seq !== undefined ? intent === undefined : decision === "ABORT" && intent !== undefined;
}

export const DecisionMutexSchema = z.object({
  op_id: NonEmptyString,
  decision: DecisionValueSchema,
  ref_seq: z.number().int().safe().positive().optional(),
  ref_intent_id: NonEmptyString.optional(),
  decided_at: Timestamp,
}).refine(d => validReference(d.decision, d.ref_seq, d.ref_intent_id), "Invalid decision reference");
export type DecisionMutex = z.infer<typeof DecisionMutexSchema>;

const restrictionPayloads = {
  WITHDRAW_EDITION: z.object({ edition_id: NonEmptyString }),
  WITHDRAW_COPY: z.object({ copy_id: NonEmptyString }),
  DELETE_ORDER: z.object({ order_id: NonEmptyString }),
  EPOCH_INCREMENT: z.object({ new_epoch: z.number().int().safe().positive() }),
} satisfies Record<RestrictingOpType, z.ZodTypeAny>;

export const LogAEntrySchema = z.object({
  epoch: z.number().int().safe().nonnegative(),
  seq: z.number().int().safe().positive(),
  prev_hash: Sha256Hex,
  entry_hash: Sha256Hex,
  kind: LogEntryKindSchema,
  op_id: NonEmptyString,
  op_type: z.union([RestrictingOpTypeSchema, GrantingOpTypeSchema]).optional(),
  ref_seq: z.number().int().safe().positive().optional(),
  ref_intent_id: NonEmptyString.optional(),
  decision_hash: Sha256Hex.optional(),
  payload_sha256: Sha256Hex.optional(),
  payload_blob_key: z.string().max(1024).regex(/\S/).optional(),
  payload: Payload.optional(),
  ts: Timestamp,
}).refine(entry => {
  const { kind, op_type, ref_seq, ref_intent_id, decision_hash, payload, payload_blob_key, payload_sha256 } = entry;
  const noDecision = !ref_seq && !ref_intent_id && !decision_hash;
  const noBlob = !payload_blob_key && !payload_sha256;
  switch (kind) {
    case "RESTRICT": {
      const op = RestrictingOpTypeSchema.safeParse(op_type);
      return noDecision && noBlob && op.success && restrictionPayloads[op.data].safeParse(payload).success;
    }
    case "PROPOSE":
      return noDecision && !payload && !!payload_blob_key && !!payload_sha256 &&
        GrantingOpTypeSchema.safeParse(op_type).success;
    case "COMMIT":
    case "ABORT":
      return !op_type && !payload && noBlob && !!decision_hash &&
        validReference(kind, ref_seq, ref_intent_id) && (ref_seq === undefined || ref_seq < entry.seq);
  }
}, "Inconsistent Log A entry");
export type LogAEntry = z.infer<typeof LogAEntrySchema>;

/** Derived from a contiguous, fork-free prefix. Retain the legacy empty/genesis representation. */
const Witness = z.object({
  epoch: z.number().int().safe().nonnegative(),
  seq: z.number().int().safe().nonnegative(),
  head_hash: NonEmptyString,
  updated_at: Timestamp,
});
export const WitnessHeadSchema = Witness.refine(
  head => head.seq === 0 || Sha256Hex.safeParse(head.head_hash).success, "Invalid head hash",
);
export type WitnessHead = z.infer<typeof WitnessHeadSchema>;

/** Each positive sequence has its own B2 key. Compare epoch/seq/hash across ALL versions. */
export const WitnessRecordSchema = Witness.extend({
  seq: z.number().int().safe().positive(),
  head_hash: Sha256Hex, // Log A entry_hash at this sequence
});
export type WitnessRecord = z.infer<typeof WitnessRecordSchema>;

/** Serialized Vercel Promotion Coordinator contracts. */
export const VercelAliasRequestSchema = z.object({
  fromDeploymentId: NonEmptyString.nullable().optional(),
  toDeploymentId: NonEmptyString.nullable().optional(),
  jobStatus: z.enum(["succeeded", "failed", "skipped", "pending", "in-progress"]).optional(),
  requestedAt: z.number().int().safe().nonnegative(),
  type: z.enum(["promote", "rollback"]),
});
export type VercelAliasRequest = z.infer<typeof VercelAliasRequestSchema>;

export const ShellMutationIntentSchema = z.object({
  intent_id: NonEmptyString,
  op_id: NonEmptyString, // Persisted BEFORE promotion for pre-PROPOSE ABORT(op_id, ref_intent_id)
  publication_rev: z.number().int().safe().nonnegative(),
  expected_epoch: z.number().int().safe().nonnegative(),
  action: z.enum(["PROMOTE", "ROLLBACK"]),
  prev_deployment_id: NonEmptyString,
  target_deployment_id: NonEmptyString,
  prev_last_alias_request: VercelAliasRequestSchema.nullable(),
  started_at: Timestamp,
});
export type ShellMutationIntent = z.infer<typeof ShellMutationIntentSchema>;

/** The signed generation is consumed by the conditional lease acquisition itself. */
export const EmergencyRollbackAuthorizationSchema = z.object({
  project_id: NonEmptyString,
  source_deployment_id: NonEmptyString,
  target_deployment_id: NonEmptyString,
  target_shell_version: NonEmptyString,
  expected_epoch: z.number().int().safe().nonnegative(),
  lease_generation: z.number().int().safe().positive(),
  expires_at: Timestamp,
  nonce: NonEmptyString,
  signature: z.string().max(8192).regex(/\S/),
}).strict().refine(a => a.source_deployment_id !== a.target_deployment_id, "Rollback must change deployment");
export type EmergencyRollbackAuthorization = z.infer<typeof EmergencyRollbackAuthorizationSchema>;

const rollbackEpoch = {
  epoch_op_id: NonEmptyString,
  shell_version: NonEmptyString,
  source_op_id: NonEmptyString,
};
const DispatchSchema = z.object({
  project_id: NonEmptyString,
  context: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("publication"), approval_hash: Sha256Hex }).strict(),
    z.object({ kind: z.literal("reversion"), source_op_id: NonEmptyString }).strict(),
    z.object({ kind: z.literal("takeover"), ...rollbackEpoch }).strict(),
    z.object({
      kind: z.literal("emergency"), ...rollbackEpoch, authorization_hash: Sha256Hex, expires_at: Timestamp,
    }).strict(),
  ]),
  phase: z.enum(["PREPARED", "EPOCH_PENDING", "EPOCH_WITNESSED", "DISPATCHING",
    "REJECTED", "ACCEPTED", "SETTLED", "CANCELLING"]),
  epoch_seq: z.number().int().safe().positive().optional(),
  refusals: z.array(z.union([z.literal(409), z.literal(401), z.literal(403)])),
  settlement: z.object({
    outcome: z.enum(["succeeded", "failed", "skipped"]),
    productionDeploymentId: NonEmptyString.nullable(),
  }).strict().optional(),
}).strict();

export const ExternalShellLeaseSchema = z.object({
  lease_generation: z.number().int().safe().positive(),
  holder_id: NonEmptyString,
  token_id: NonEmptyString,
  acquired_at: Timestamp,
  expires_at: Timestamp,
  intent: ShellMutationIntentSchema,
  // Missing on legacy leases. Only a correlated settlement can resolve those.
  dispatch: DispatchSchema.optional(),
}).refine(({ dispatch: d, intent }) => {
  if (!d) return true;
  const publication = d.context.kind === "publication";
  if (publication !== (intent.action === "PROMOTE")) return false;
  if (d.phase === "CANCELLING" && !publication) return false;
  if ((d.phase === "EPOCH_PENDING" || d.phase === "EPOCH_WITNESSED") && !("epoch_op_id" in d.context)) return false;
  const witnessed = "epoch_op_id" in d.context && d.phase !== "PREPARED" && d.phase !== "EPOCH_PENDING";
  if (witnessed !== !!d.epoch_seq) return false;
  if (d.phase === "REJECTED" && !d.refusals.length) return false;
  if ((d.phase === "SETTLED") !== !!d.settlement) return false;
  return d.settlement?.outcome !== "succeeded" || d.settlement.productionDeploymentId === intent.target_deployment_id;
}, "Inconsistent dispatch evidence").refine(lease => Date.parse(lease.expires_at) > Date.parse(lease.acquired_at), "Invalid lease interval");
export type ExternalShellLease = z.infer<typeof ExternalShellLeaseSchema>;

export const ApprovalEnvelopeSchema = z.object({
  approval_id: NonEmptyString,
  edition_id: NonEmptyString,
  release_epoch: z.number().int().safe().nonnegative(),
  git_sha: z.string().regex(/^[a-f0-9]{7,64}$/i),
  deployment_id: NonEmptyString,
  env_config_digest: Sha256Hex,
  bundle_sha256: Sha256Hex,
  release_rev: z.number().int().safe().nonnegative(),
  rights_rev: z.number().int().safe().nonnegative(),
  receipt_id: NonEmptyString,
  proposer_id: NonEmptyString,
  approver_id: NonEmptyString,
  pre_signed_rollback_targets: z.array(NonEmptyString).max(256),
  nonce: NonEmptyString,
  issued_at: Timestamp,
  expires_at: Timestamp,
  signature: z.string().max(8192).regex(/\S/),
}).refine(a => a.proposer_id.trim() !== a.approver_id.trim(), "Self-approval forbidden")
  .refine(a => {
    const duration = Date.parse(a.expires_at) - Date.parse(a.issued_at);
    return duration > 0 && duration <= 4 * 60 * 60 * 1000;
  }, "Approval lifetime cannot exceed four hours");
export type ApprovalEnvelope = z.infer<typeof ApprovalEnvelopeSchema>;

/** Print & Fulfillment contracts (Prodigi v4.0 primary + TrueSense/Cardly fallback). */
export const PrintFulfillmentModeSchema = z.enum(["ship_to_buyer_blank_envelope", "direct_gift_mail"]);
export type PrintFulfillmentMode = z.infer<typeof PrintFulfillmentModeSchema>;

export const PrintAddressSchema = z.object({
  name: NonEmptyString,
  line1: NonEmptyString,
  line2: z.string().max(512).optional(),
  city: NonEmptyString,
  state: z.string().max(512).optional(),
  postal_code: NonEmptyString,
  country_code: z.string().regex(/^[A-Z]{2}$/),
  email: z.string().max(254).email().optional(),
  phone: z.string().max(512).optional(),
});
export type PrintAddress = z.infer<typeof PrintAddressSchema>;

export const PrintJobSchema = z.object({
  client_order_id: NonEmptyString,
  edition_id: NonEmptyString,
  sku: NonEmptyString,
  fulfillment_mode: PrintFulfillmentModeSchema,
  copies: z.number().int().safe().positive().max(100),
  artwork_url: HttpsUrl,
  artwork_sha256: Sha256Hex,
  recipient: PrintAddressSchema,
  delivery_deadline: ExternalTimestamp.optional(),
});
export type PrintJob = z.infer<typeof PrintJobSchema>;

export const PrintEventSchema = z.object({
  event_id: NonEmptyString,
  vendor: z.enum(["prodigi", "truesense", "cardly"]),
  vendor_order_id: NonEmptyString,
  client_order_id: NonEmptyString,
  status: z.enum(["accepted", "in_production", "shipped", "delivered", "cancelled", "failed"]),
  tracking_number: z.string().max(512).optional(),
  tracking_url: HttpsUrl.optional(),
  carrier: z.string().max(512).optional(),
  occurred_at: ExternalTimestamp,
});
export type PrintEvent = z.infer<typeof PrintEventSchema>;

export const ExternalCopyStatusSchema = z.enum(["not_applicable", "outstanding", "confirmed"]);
export type ExternalCopyStatus = z.infer<typeof ExternalCopyStatusSchema>;

export const DeletionReceiptSchema = z.object({
  receipt_id: NonEmptyString,
  order_id: NonEmptyString,
  order_generation: z.number().int().safe().positive(),
  status: z.enum(["PROVISIONAL", "FINAL"]),
  internal_prefix_empty_verified_at: Timestamp,
  external_copies: z.object({
    ai_vendor: ExternalCopyStatusSchema,
    downloaded_print_composite: ExternalCopyStatusSchema,
    print_vendor: ExternalCopyStatusSchema,
  }),
  issued_at: Timestamp,
  finalized_at: Timestamp.optional(),
}).refine(receipt => {
  if (Date.parse(receipt.issued_at) < Date.parse(receipt.internal_prefix_empty_verified_at)) return false;
  const outstanding = Object.values(receipt.external_copies).includes("outstanding");
  return receipt.status === "PROVISIONAL"
    ? outstanding && receipt.finalized_at === undefined
    : !outstanding && !!receipt.finalized_at && Date.parse(receipt.finalized_at) >= Date.parse(receipt.issued_at);
}, "Receipt status must match external copies and finalization");
export type DeletionReceipt = z.infer<typeof DeletionReceiptSchema>;
