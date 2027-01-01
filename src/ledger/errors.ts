export class RecoveryFailClosedError extends Error {
  override name = "RecoveryFailClosedError";
}
/** Positive evidence of invalid durable records, distinct from a failed observation. */
export class LedgerIntegrityError extends RecoveryFailClosedError {}
export class WitnessRegressionError extends LedgerIntegrityError {}
export class WitnessForkError extends LedgerIntegrityError {}
/** Another writer is between two of its records. Trying again soon is enough. */
export class UnwitnessedPrefixError extends RecoveryFailClosedError {}
/** Records were added to Witness B all the time while it was read. Nothing is wrong with it. */
export class WitnessBusyError extends RecoveryFailClosedError {}
export class WitnessReadError extends RecoveryFailClosedError {}

export class StorageUnavailableError extends RecoveryFailClosedError {
  override name = "StorageUnavailableError";
  constructor(message?: string, readonly retryAfterMs = 0) { super(message); }
}
export class PayloadDecryptionError extends RecoveryFailClosedError {
  override name = "PayloadDecryptionError";
  constructor() { super("Payload authentication failed"); }
}
export class PrimaryHookError extends RecoveryFailClosedError {
  override name = "PrimaryHookError";
}
export class ReconcileBusyError extends RecoveryFailClosedError {
  override name = "ReconcileBusyError";
}

export const MAX_OBJECT_BYTES = 16 * 1024 * 1024;

export class StorageSizeError extends RecoveryFailClosedError {
  override name = "StorageSizeError";
}

export function checkSize(body: string) {
  if (Buffer.byteLength(body) > MAX_OBJECT_BYTES) throw new StorageSizeError("Storage request exceeds size limit");
}

export class StorageAuthError extends RecoveryFailClosedError {
  override name = "StorageAuthError";
}

export class ConditionalRequestConflictError extends RecoveryFailClosedError {
  override name = "ConditionalRequestConflictError";
  readonly status = 409;
  readonly retryable = true;
}

export class StorageResponseError extends RecoveryFailClosedError {
  override name = "StorageResponseError";
}
export class UnsupportedConditionalError extends RecoveryFailClosedError {
  override name = "UnsupportedConditionalError";
}
