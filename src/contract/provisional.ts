import { z } from "zod";
import { NonEmptyString, VercelAliasRequestSchema } from "./jan-v1-contract.js";

export * from "./stripe.js";
export * from "./prodigi.js";

/** unverified-live (provisional) — first promote may lack a previous deployment. */
export const VercelSettlementRequestSchema = VercelAliasRequestSchema.extend({
  fromDeploymentId: NonEmptyString.nullable(),
  toDeploymentId: NonEmptyString,
  jobStatus: VercelAliasRequestSchema.shape.jobStatus.unwrap(),
}).refine(r => r.type === "promote" || r.fromDeploymentId !== null, "Rollback needs a source");
export type VercelSettlementRequest = z.infer<typeof VercelSettlementRequestSchema>;

/** unverified-live (provisional) — require the legacy key without trusting its value. */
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

/** unverified-live (provisional) — a generic 403 is insufficient evidence of revocation. */
export const VercelInvalidTokenSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal(401), error: z.object({
    code: NonEmptyString, invalidToken: z.boolean().optional(),
  }).optional() }),
  z.object({ status: z.literal(403), error: z.object({
    code: z.literal("forbidden"), invalidToken: z.literal(true),
  }) }),
]);
export type VercelInvalidToken = z.infer<typeof VercelInvalidTokenSchema>;
