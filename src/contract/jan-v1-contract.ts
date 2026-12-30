import { z } from "zod";

/**
 * Locked January v1 shared contract (jan-v1-contract).
 * Consumed by rapt-coordinator, rapt-private, site/ (raptcards.com), and chaos tests.
 */

/** 1.0.0 (2026-12-30) — first stable provider, witness and shared application contracts. */
export const CONTRACT_VERSION = "1.0.0";
export * from "./prodigi.js";
export * from "./stripe.js";

export const NonEmptyString = z.string().min(1);
export const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/i, "Must be 64-char hex sha256");

export const BundleEnvelopeSchema = z.object({
  envelope_version: z.literal(1),
  schema: z.string().min(1),
  entitlement_protocol: z.string().min(1),
  min_shell_version: z.string().min(1),
});
export type BundleEnvelope = z.infer<typeof BundleEnvelopeSchema>;

export const EditionStatusSchema = z.enum(["active", "withdrawn"]);

export const EditionPointerSchema = z.object({
  edition_id: NonEmptyString,
  design_id: NonEmptyString,
  bundle_sha256: Sha256Hex,
  bundle_url: z.string().url(),
  min_shell_version: NonEmptyString,
  generic_public: z.boolean(),
  status: EditionStatusSchema,
  publication_rev: z.number().int().nonnegative(),
  release_epoch: z.number().int().nonnegative(),
  updated_at: z.string().datetime(),
});
export type EditionPointer = z.infer<typeof EditionPointerSchema>;

/** Edge-published signed entitlement & tombstone manifest (keeps Plane C off public scan hot path). */
export const SignedEdgeManifestSchema = z.object({
  manifest_version: z.literal(1),
  ledger_seq: z.number().int().nonnegative(),
  release_epoch: z.number().int().nonnegative(),
  generated_at: z.string().datetime(),
  editions: z.record(z.string(), EditionPointerSchema),
  tombstoned_editions: z.array(NonEmptyString),
  tombstoned_bundles: z.array(Sha256Hex),
  signature_kid: NonEmptyString,
  signature_hex: z.string().min(32),
});
export type SignedEdgeManifest = z.infer<typeof SignedEdgeManifestSchema>;

export const PlayEntitlementResponseSchema = z.object({
  allowed: z.boolean(),
  reason: z.enum(["active", "withdrawn_edition", "withdrawn_copy", "expired_personalization", "unavailable"]),
  edition_id: NonEmptyString.optional(),
  bundle_url: z.string().url().optional(),
  personalized_media_token: z.string().optional(),
  lease_expires_at: z.string().datetime().optional(),
});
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

export const DecisionMutexSchema = z.object({
  op_id: NonEmptyString,
  decision: DecisionValueSchema,
  ref_seq: z.number().int().positive().optional(),
  ref_intent_id: NonEmptyString.optional(),
  decided_at: z.string().datetime(),
});
export type DecisionMutex = z.infer<typeof DecisionMutexSchema>;

export const LogAEntrySchema = z.object({
  epoch: z.number().int().nonnegative(),
  seq: z.number().int().positive(),
  prev_hash: z.string().min(1),
  entry_hash: Sha256Hex,
  kind: LogEntryKindSchema,
  op_id: NonEmptyString,
  op_type: z.union([RestrictingOpTypeSchema, GrantingOpTypeSchema]).optional(),
  ref_seq: z.number().int().positive().optional(),
  ref_intent_id: NonEmptyString.optional(),
  decision_hash: Sha256Hex.optional(),
  payload_sha256: Sha256Hex.optional(),
  payload_blob_key: NonEmptyString.optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  ts: z.string().datetime(),
});
export type LogAEntry = z.infer<typeof LogAEntrySchema>;

/** Derived from a contiguous, fork-free prefix. Retain the legacy empty/genesis representation. */
export const WitnessHeadSchema = z.object({
  epoch: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  head_hash: z.string().min(1),
  updated_at: z.string().datetime(),
});
export type WitnessHead = z.infer<typeof WitnessHeadSchema>;

/** Each positive sequence has its own B2 key. Compare epoch/seq/hash across ALL versions. */
export const WitnessRecordSchema = WitnessHeadSchema.extend({
  seq: z.number().int().safe().positive(),
  head_hash: Sha256Hex, // Log A entry_hash at this sequence
});
export type WitnessRecord = z.infer<typeof WitnessRecordSchema>;

/** Serialized Vercel Promotion Coordinator contracts. */
export const VercelAliasRequestSchema = z.object({
  fromDeploymentId: z.string().nullable().optional(),
  toDeploymentId: z.string().nullable().optional(),
  jobStatus: z.enum(["succeeded", "failed", "skipped", "pending", "in-progress"]).optional(),
  requestedAt: z.number().int().nonnegative(),
  type: z.enum(["promote", "rollback"]),
});
export type VercelAliasRequest = z.infer<typeof VercelAliasRequestSchema>;

/** Strict wire projection for GET /v9/projects/{id}?rollbackInfo=true.
 * Keep the historical lease schema above readable even for incomplete baselines.
 * Non-null requests are unverified-live. Unknown provider fields are stripped.
 */
export const VercelSettlementRequestSchema = VercelAliasRequestSchema.extend({
  fromDeploymentId: NonEmptyString,
  toDeploymentId: NonEmptyString,
  jobStatus: VercelAliasRequestSchema.shape.jobStatus.unwrap(),
  requestedAt: z.number().int().safe().nonnegative(),
});

export const VercelProjectSchema = z.object({
  lastAliasRequest: VercelSettlementRequestSchema.nullable(),
  lastRollbackTarget: VercelSettlementRequestSchema.omit({ type: true }).partial().nullable(),
  targets: z.object({
    production: z.object({
      id: NonEmptyString,
      readyState: NonEmptyString,
      readySubstate: NonEmptyString.nullable(),
      target: z.literal("production"),
      alias: z.array(NonEmptyString),
      aliasAssigned: z.union([z.number(), z.boolean()]).nullable(),
      aliasError: z.object({ code: NonEmptyString.optional() }).nullable(),
    }),
  }),
});
export type VercelProject = z.infer<typeof VercelProjectSchema>;

export const VercelInvalidTokenSchema = z.object({
  status: z.literal(403),
  error: z.object({ code: z.literal("forbidden"), invalidToken: z.literal(true) }),
});

export const ShellMutationIntentSchema = z.object({
  intent_id: NonEmptyString,
  op_id: NonEmptyString, // Persisted BEFORE promotion for pre-PROPOSE ABORT(op_id, ref_intent_id)
  publication_rev: z.number().int().nonnegative(),
  expected_epoch: z.number().int().nonnegative(),
  action: z.enum(["PROMOTE", "ROLLBACK"]),
  prev_deployment_id: NonEmptyString,
  target_deployment_id: NonEmptyString,
  prev_last_alias_request: VercelAliasRequestSchema.nullable(),
  started_at: z.string().datetime(),
});
export type ShellMutationIntent = z.infer<typeof ShellMutationIntentSchema>;

export const ExternalShellLeaseSchema = z.object({
  lease_generation: z.number().int().positive(),
  holder_id: NonEmptyString,
  token_id: NonEmptyString,
  acquired_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  intent: ShellMutationIntentSchema,
});
export type ExternalShellLease = z.infer<typeof ExternalShellLeaseSchema>;

export const ApprovalEnvelopeSchema = z.object({
  approval_id: NonEmptyString,
  edition_id: NonEmptyString,
  release_epoch: z.number().int().nonnegative(),
  git_sha: z.string().min(7),
  deployment_id: NonEmptyString,
  env_config_digest: Sha256Hex,
  bundle_sha256: Sha256Hex,
  release_rev: z.number().int().nonnegative(),
  rights_rev: z.number().int().nonnegative(),
  receipt_id: NonEmptyString,
  proposer_id: NonEmptyString,
  approver_id: NonEmptyString,
  pre_signed_rollback_targets: z.array(NonEmptyString),
  nonce: NonEmptyString,
  expires_at: z.string().datetime(),
  signature: NonEmptyString,
});
export type ApprovalEnvelope = z.infer<typeof ApprovalEnvelopeSchema>;

/** Print & Fulfillment contracts (Prodigi v4.0 primary + TrueSense/Cardly fallback). */
export const PrintFulfillmentModeSchema = z.enum(["ship_to_buyer_blank_envelope", "direct_gift_mail"]);

export const PrintAddressSchema = z.object({
  name: NonEmptyString,
  line1: NonEmptyString,
  line2: z.string().optional(),
  city: NonEmptyString,
  state: z.string().optional(),
  postal_code: NonEmptyString,
  country_code: z.string().length(2),
  email: z.string().email().optional(),
  phone: z.string().optional(),
});
export type PrintAddress = z.infer<typeof PrintAddressSchema>;

export const PrintJobSchema = z.object({
  client_order_id: NonEmptyString,
  edition_id: NonEmptyString,
  sku: NonEmptyString,
  fulfillment_mode: PrintFulfillmentModeSchema,
  copies: z.number().int().positive().max(100),
  artwork_url: z.string().url(),
  artwork_sha256: Sha256Hex,
  recipient: PrintAddressSchema,
  delivery_deadline: z.string().datetime().optional(),
});
export type PrintJob = z.infer<typeof PrintJobSchema>;

export const PrintEventSchema = z.object({
  event_id: NonEmptyString,
  vendor: z.enum(["prodigi", "truesense", "cardly"]),
  vendor_order_id: NonEmptyString,
  client_order_id: NonEmptyString,
  status: z.enum(["accepted", "in_production", "shipped", "delivered", "cancelled", "failed"]),
  tracking_number: z.string().optional(),
  tracking_url: z.string().url().optional(),
  carrier: z.string().optional(),
  occurred_at: z.string().datetime(),
});
export type PrintEvent = z.infer<typeof PrintEventSchema>;

export const ExternalCopyStatusSchema = z.enum(["not_applicable", "outstanding", "confirmed"]);

export const DeletionReceiptSchema = z.object({
  receipt_id: NonEmptyString,
  order_id: NonEmptyString,
  order_generation: z.number().int().positive(),
  status: z.enum(["PROVISIONAL", "FINAL"]),
  internal_prefix_empty_verified_at: z.string().datetime(),
  external_copies: z.object({
    ai_vendor: ExternalCopyStatusSchema,
    downloaded_print_composite: ExternalCopyStatusSchema,
    print_vendor: ExternalCopyStatusSchema,
  }),
  issued_at: z.string().datetime(),
  finalized_at: z.string().datetime().optional(),
});
export type DeletionReceipt = z.infer<typeof DeletionReceiptSchema>;
