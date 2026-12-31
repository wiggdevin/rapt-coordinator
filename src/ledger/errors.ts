export class RecoveryFailClosedError extends Error {
  override name = "RecoveryFailClosedError";
}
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
