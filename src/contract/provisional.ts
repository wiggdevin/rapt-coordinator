import { z } from "zod";
import { boundedRecord } from "./validation.js";
import {
  NonEmptyString, PrintJobSchema, Sha256Hex, VercelAliasRequestSchema, WitnessRecordSchema,
} from "./jan-v1-contract.js";

export * from "./stripe.js";
export * from "./prodigi.js";

/** @provisional unverified-live — first promote may lack a previous deployment. */
export const VercelSettlementRequestSchema = VercelAliasRequestSchema.extend({
  fromDeploymentId: NonEmptyString.nullable(),
  toDeploymentId: NonEmptyString,
  jobStatus: VercelAliasRequestSchema.shape.jobStatus.unwrap(),
}).refine(r => r.type === "promote" || r.fromDeploymentId !== null, "Rollback needs a source");
export type VercelSettlementRequest = z.infer<typeof VercelSettlementRequestSchema>;

/** @provisional unverified-live — require the legacy key without trusting its value. */
export const VercelProjectSchema = z.object({
  lastAliasRequest: VercelSettlementRequestSchema.nullable(),
  lastRollbackTarget: z.unknown().refine(value => value !== undefined, "Missing legacy key").transform(() => null),
  targets: z.object({
    production: z.object({
      id: NonEmptyString,
      readyState: NonEmptyString,
      readySubstate: NonEmptyString.nullish(),
      target: z.literal("production"),
      alias: z.array(NonEmptyString).max(1024).nullish(),
      aliasAssigned: z.union([z.number().int().safe().nonnegative(), z.boolean()]).nullish(),
      aliasError: z.object({ code: NonEmptyString.optional() }).nullish(),
    }).nullable(),
  }),
});
export type VercelProject = z.infer<typeof VercelProjectSchema>;

/** @provisional unverified-live — a generic 403 is insufficient evidence of revocation. */
export const VercelInvalidTokenSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal(401), error: z.object({
    code: NonEmptyString, invalidToken: z.boolean().optional(),
  }).optional() }),
  z.object({ status: z.literal(403), error: z.object({
    code: z.literal("forbidden"), invalidToken: z.literal(true),
  }) }),
]);
export type VercelInvalidToken = z.infer<typeof VercelInvalidTokenSchema>;

const HttpsUrl = PrintJobSchema.shape.artwork_url;
const Timestamp = WitnessRecordSchema.shape.updated_at;

/** @provisional Superseded flat shape. */
export const EditionStatusSchema = z.enum(["active", "withdrawn"]);
export type EditionStatus = z.infer<typeof EditionStatusSchema>;

/** @provisional Superseded flat shape. */
export const EditionPointerSchema = z.object({
  edition_id: NonEmptyString,
  design_id: NonEmptyString,
  bundle_sha256: Sha256Hex,
  bundle_url: HttpsUrl,
  min_shell_version: NonEmptyString,
  generic_public: z.boolean(),
  status: EditionStatusSchema,
  publication_rev: z.number().int().safe().nonnegative(),
  release_epoch: z.number().int().safe().nonnegative(),
  updated_at: Timestamp,
});
export type EditionPointer = z.infer<typeof EditionPointerSchema>;

/** @provisional Superseded flat entitlement and tombstone manifest. */
export const SignedEdgeManifestSchema = z.object({
  manifest_version: z.literal(1),
  ledger_seq: z.number().int().safe().nonnegative(),
  release_epoch: z.number().int().safe().nonnegative(),
  generated_at: Timestamp,
  editions: boundedRecord(EditionPointerSchema, 100000),
  tombstoned_editions: z.array(NonEmptyString).max(100000),
  tombstoned_bundles: z.array(Sha256Hex).max(100000),
  signature_kid: NonEmptyString,
  signature_hex: z.string().max(1024).regex(/^(?:[a-f0-9]{2}){16,}$/i),
}).refine(manifest => Object.entries(manifest.editions).every(([key, entry]) => key === entry.edition_id),
  "Edition key must match edition_id");
export type SignedEdgeManifest = z.infer<typeof SignedEdgeManifestSchema>;
