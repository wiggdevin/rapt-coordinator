import {
  PayloadDecryptionError, RecoveryFailClosedError, StorageAuthError, StorageSizeError, StorageUnavailableError,
} from "../ledger/errors.js";
import { ReadBudgetError } from "./budget.js";
import type { Collector } from "./report.js";

export interface Classified {
  /** True only when bytes that were read prove the ledger is damaged. */
  damage: boolean;
  code: string;
  seq?: number;
}

// Outages, refused keys and damage all share RecoveryFailClosedError, so the
// message decides. Messages can carry operation IDs, which a caller chose: only
// the code and a sequence number the library wrote leave this module.
const DAMAGE: Array<[RegExp, string]> = [
  [/^Witness B fork/, "witness_fork"],
  [/^Witness B gap/, "witness_gap"],
  [/^Witness B delete marker/, "witness_delete_marker"],
  [/^Witness B version disappeared/, "witness_version_disappeared"],
  [/^Missing or hidden Witness B version/, "witness_version_missing"],
  [/^Invalid Witness B/, "witness_invalid_record"],
  [/^Witness B head_hash mismatch/, "witness_mismatch"],
  [/^Log A truncated behind Witness B/, "log_truncated"],
  [/^Log A tail truncated/, "log_truncated"],
  [/^(Sequence gap in Log A|Missing Log A prefix)/, "log_gap"],
  [/^Hash-chain fork/, "log_chain_break"],
  [/^Epoch regression/, "log_epoch_regression"],
  [/^Corrupt entry_hash/, "log_bad_hash"],
  [/^(Invalid Log A entry or digest|Invalid ledger identifier|Invalid epoch increment)/, "log_invalid_entry"],
  [/^(Missing payload metadata|Missing replayable payload blob)/, "payload_missing"],
  [/^Corrupt payload blob digest/, "payload_corrupt"],
  [/^Invalid proposal payload/, "payload_invalid"],
  [/^Invalid baseline checkpoint/, "checkpoint_invalid"],
  [/^Invalid cache anchor/, "checkpoint_bundle_mismatch"],
  [/^Duplicate PROPOSE/, "duplicate_proposal"],
  [/^Duplicate sequenced decision/, "duplicate_decision"],
  [/^(ABORT [\s\S]* ref_seq mismatch|COMMIT [\s\S]* invalid proposal association)/, "decision_bad_proposal"],
  [/^Atomic decision mutex mismatch/, "decision_mismatch"],
  [/^(Decision key mismatch|Invalid decision record)/, "decision_invalid"],
];

/** The S3 client read an object whose bytes are not UTF-8. */
export function isEncodingError(error: unknown) {
  return error instanceof RecoveryFailClosedError && error.message === "Invalid S3 object encoding";
}

export function classify(error: unknown): Classified {
  // Subclasses first: each of these also extends RecoveryFailClosedError.
  if (error instanceof StorageAuthError) return { damage: false, code: "storage_auth_refused" };
  if (error instanceof StorageUnavailableError) return { damage: false, code: "storage_unavailable" };
  if (error instanceof PayloadDecryptionError) return { damage: false, code: "payload_decryption_failed" };
  if (error instanceof StorageSizeError) return { damage: false, code: "storage_object_too_large" };
  if (error instanceof ReadBudgetError) return { damage: false, code: "read_budget" };
  if (!(error instanceof RecoveryFailClosedError)) return { damage: false, code: "internal_error" };
  if (error.message === "S3 response exceeds size limit") return { damage: false, code: "storage_object_too_large" };
  const found = DAMAGE.find(([pattern]) => pattern.test(error.message));
  if (!found) return { damage: false, code: "unreadable" };
  // The mutex message ends with the operation ID, so no number in it is a sequence.
  const seq = found[1] === "decision_mismatch" ? undefined : /seq (\d+)$/.exec(error.message)?.[1];
  return { damage: true, code: found[1], ...(Number.isSafeInteger(Number(seq)) && { seq: Number(seq) }) };
}

/** `at` is the sequence being read, used when the error does not name one. */
export function record(out: Collector, error: unknown, prefix = "", at?: number) {
  const { damage, code, seq = at } = classify(error);
  if (damage) out.finding(prefix + code, seq);
  else out.unknown(prefix + code, seq);
}
