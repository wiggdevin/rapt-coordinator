export class RecoveryFailClosedError extends Error {
  override name = "RecoveryFailClosedError";
}
export class StorageUnavailableError extends RecoveryFailClosedError {
  override name = "StorageUnavailableError";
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
