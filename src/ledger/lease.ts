import { randomUUID } from "node:crypto";
import { type ConditionalObjectStore, PreconditionFailedError } from "./wal.js";
import { ReconcileBusyError, RecoveryFailClosedError, StorageUnavailableError } from "./errors.js";

export function releasedGeneration(body: string): number | null {
  const value = JSON.parse(body);
  if (value.state !== "released") return null;
  if (!Number.isSafeInteger(value.generation) || value.generation < 1 || !value.nonce) {
    throw new RecoveryFailClosedError("Invalid lease marker");
  }
  return value.generation;
}

export async function writeLease(store: ConditionalObjectStore, key: string, value: object, etag?: string) {
  const body = JSON.stringify({ ...value, nonce: randomUUID() });
  try {
    return etag ? await store.putIfMatch(key, body, etag) : await store.putIfAbsent(key, body);
  } catch (error) {
    if (!(error instanceof StorageUnavailableError)) throw error;
    const observed = await store.get(key);
    if (observed?.body !== body) throw error;
    return observed;
  }
}

export async function releaseLease(store: ConditionalObjectStore, key: string, generation: number, etag: string) {
  await writeLease(store, key, { state: "released", generation }, etag);
}

export async function acquireReconcileLock(store: ConditionalObjectStore, now: () => Date) {
  const key = "locks/wal-reconcile.json";
  const current = await store.get(key);
  const time = now().getTime();
  const prior = current && JSON.parse(current.body);
  const generation = (prior?.generation ?? 0) + 1;
  if (current && releasedGeneration(current.body) === null) {
    if (!prior.holder_id || !Number.isFinite(Date.parse(prior.expires_at))) {
      throw new RecoveryFailClosedError("Malformed reconciliation lock");
    }
    if (Date.parse(prior.expires_at) > time) throw new ReconcileBusyError("Reconciliation in progress");
  }
  const expires = time + 300_000;
  const lease = { generation, holder_id: randomUUID(), expires_at: new Date(expires).toISOString() };
  try {
    const { etag } = await writeLease(store, key, lease, current?.etag);
    return {
      check() {
        if (now().getTime() >= expires) throw new ReconcileBusyError("Reconciliation lease expired");
      },
      release: () => releaseLease(store, key, generation, etag),
    };
  } catch (error) {
    if (error instanceof PreconditionFailedError) throw new ReconcileBusyError("Reconciliation in progress");
    throw error;
  }
}
