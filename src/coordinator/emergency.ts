import { z } from "zod";
import { NonEmptyString } from "../contract/jan-v1-contract.js";

/** The signed generation is consumed by the conditional lease acquisition itself. */
export const EmergencyRollbackAuthorizationSchema = z.object({
  project_id: NonEmptyString,
  source_deployment_id: NonEmptyString,
  target_deployment_id: NonEmptyString,
  target_shell_version: NonEmptyString,
  expected_epoch: z.number().int().safe().nonnegative(),
  lease_generation: z.number().int().safe().positive(),
  expires_at: z.string().max(40).datetime(),
  primary_available: z.boolean(),
  nonce: NonEmptyString,
  signature: z.string().max(8192).regex(/\S/),
}).strict().refine(a => a.source_deployment_id !== a.target_deployment_id, "Rollback must change deployment");
export type EmergencyRollbackAuthorization = z.infer<typeof EmergencyRollbackAuthorizationSchema>;
