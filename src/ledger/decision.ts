import { generateKeyPairSync, sign, verify } from "node:crypto";
import { z } from "zod";
import { DecisionMutexSchema, type DecisionMutex } from "../contract/jan-v1-contract.js";
import type { CheckpointKeys } from "./checkpoint.js";
import { RecoveryFailClosedError } from "./errors.js";
import { checkIds } from "./protocol.js";
import { canonicalJson, decisionKey, sha256Hex } from "./wal.js";

const schema = z.object({
  record: DecisionMutexSchema,
  epoch: z.number().int().safe().nonnegative(),
  proposalHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  signature: z.string().length(88),
}).strict();

type Fields = { record: DecisionMutex; epoch: number; proposalHash?: string };
export type VerifiedDecision = Fields & { hash: string };

// Only for disposable local ledgers opened without checkpoint configuration.
// Reopening a persistent namespace requires explicitly provisioned keys.
let localKeys: CheckpointKeys | undefined;

export class DecisionSigningKeyError extends RecoveryFailClosedError {
  constructor(message: string, readonly epoch = 0) { super(message); }
}

export class DecisionProof {
  readonly #keys: CheckpointKeys;

  constructor(keys?: CheckpointKeys) {
    this.#keys = keys ? { ...keys } :
      (localKeys ??= { ledgerId: "local", ...generateKeyPairSync("ed25519") });
  }

  private bytes(fields: Fields) {
    return Buffer.from(canonicalJson(["rapt-decision-v1", this.#keys.ledgerId, fields]));
  }

  seal(fields: Fields) {
    const { privateKey, publicKey } = this.#keys;
    if (!privateKey) throw new DecisionSigningKeyError("Decision signing key required");
    const bytes = this.bytes(fields);
    const signature = sign(null, bytes, privateKey);
    if (!verify(null, bytes, publicKey, signature)) throw new RecoveryFailClosedError("Decision key mismatch");
    return canonicalJson({ ...fields, signature: signature.toString("base64") });
  }

  read(key: string, body: string): VerifiedDecision | null {
    let parsed: z.infer<typeof schema>;
    try {
      parsed = schema.parse(JSON.parse(body));
      checkIds(parsed.record);
    } catch {
      return null;
    }
    const { signature, ...fields } = parsed;
    const raw = Buffer.from(signature, "base64");
    if (key !== decisionKey(fields.record.op_id) || canonicalJson(parsed) !== body ||
        Boolean(fields.record.ref_seq) !== Boolean(fields.proposalHash) ||
        raw.length !== 64 || raw.toString("base64") !== signature ||
        !verify(null, this.bytes(fields), this.#keys.publicKey, raw)) return null;
    return { ...fields, hash: sha256Hex(body) };
  }
}
