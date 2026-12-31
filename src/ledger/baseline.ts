import { z } from "zod";
import { RecoveryFailClosedError } from "./errors.js";

const id = z.string().regex(/\S/);
const integer = z.number().int().safe().nonnegative();
const records = z.array(z.tuple([id, z.record(z.unknown())]));
const snapshot = z.object({
  checkpoint_seq: integer,
  epoch: integer,
  withdrawnEditions: z.array(id),
  withdrawnCopies: z.array(id),
  deletedOrders: z.array(id),
  consumedApprovals: z.array(id),
  editions: z.array(z.object({
    edition_id: id,
    bundle_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    min_shell_version: id,
    publication_rev: integer,
    release_epoch: integer,
    approval_id: id.optional(),
  }).strict()),
  batches: records,
  credentialMappings: records,
}).strict();

export type SerializedBaselineSnapshot = z.infer<typeof snapshot>;

export function parseBaseline(payload: unknown, proposalSeq: number, witnessedSeq: number) {
  const result = snapshot.safeParse(payload);
  if (!result.success || result.data.checkpoint_seq >= proposalSeq || result.data.checkpoint_seq > witnessedSeq) {
    throw new RecoveryFailClosedError("Invalid baseline checkpoint");
  }
  return result.data;
}
