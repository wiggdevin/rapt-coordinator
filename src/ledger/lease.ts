import { z } from "zod";
import { randomUUID } from "node:crypto";
import { type ConditionalObjectStore, PreconditionFailedError } from "./wal.js";
import { ConditionalRequestConflictError, ReconcileBusyError, RecoveryFailClosedError, StorageUnavailableError } from "./errors.js";

const generationSchema = z.number().int().safe().positive();
const marker = z.object({ state: z.literal("released"), generation: generationSchema, nonce: z.string().regex(/\S/) }).strict();
const expiringLock = z.union([marker, z.object({
  holder_id: z.string().regex(/\S/), expires_at: z.string().datetime(),
  generation: generationSchema, nonce: z.string().regex(/\S/).optional(),
}).strict()]);

function readLeaseBody(body: string) {
  try {
    return z.record(z.unknown()).parse(JSON.parse(body));
  } catch {
    throw new RecoveryFailClosedError("Malformed lease");
  }
}

export function releasedGeneration(body: string): number | null {
  const value = readLeaseBody(body);
  if (value.state !== "released") return null;
  const result = marker.safeParse(value);
  if (!result.success) throw new RecoveryFailClosedError("Invalid lease marker");
  return result.data.generation;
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
  try {
    await writeLease(store, key, { state: "released", generation }, etag);
    return { status: "released" as const, generation };
  } catch (error) {
    // A definite stale If-Match still throws. Only an ambiguous receipt
    // may have been overtaken by acquisition of the next generation.
    if (!(error instanceof StorageUnavailableError)) throw error;
    const current = await store.get(key);
    if (current) {
      const body = readLeaseBody(current.body);
      const released = releasedGeneration(current.body);
      if (released !== null && released > generation) return { status: "superseded" as const, generation: released };
      const next = generationSchema.safeParse(body.lease_generation ?? body.generation);
      if (next.success && next.data > generation && typeof body.holder_id === "string" && body.holder_id.trim()) {
        return { status: "superseded" as const, generation: next.data };
      }
    }
    throw error;
  }
}

export const acquireReconcileLock = (store: ConditionalObjectStore, now: () => Date) =>
  acquireLock(store, now, { key: "locks/wal-reconcile.json", ms: 300_000, what: "Reconciliation", lock: "reconciliation" });

/** It saves work and protects nothing: two issuers leave a valid ledger, but each aborts what the other has not committed. */
export const acquireCheckpointLock = (store: ConditionalObjectStore, now: () => Date) =>
  acquireLock(store, now, { key: "locks/checkpoint-issuer.json", ms: 1_800_000, what: "Checkpoint issuance", lock: "checkpoint" });

async function acquireLock(
  store: ConditionalObjectStore, now: () => Date, { key, ms, what, lock }: { key: string; ms: number; what: string; lock: string },
) {
  const current = await store.get(key);
  const time = now().getTime();
  let generation = 1;
  if (current) {
    const parsed = expiringLock.safeParse(readLeaseBody(current.body));
    if (!parsed.success || parsed.data.generation === Number.MAX_SAFE_INTEGER) {
      throw new RecoveryFailClosedError(`Malformed ${lock} lock`);
    }
    const prior = parsed.data;
    if ("expires_at" in prior && Date.parse(prior.expires_at) > time) throw new ReconcileBusyError(`${what} in progress`);
    generation = prior.generation + 1;
  }
  const expires = time + ms;
  const lease = { generation, holder_id: randomUUID(), expires_at: new Date(expires).toISOString() };
  try {
    const { etag } = await writeLease(store, key, lease, current?.etag);
    return {
      check() {
        if (now().getTime() >= expires) throw new ReconcileBusyError(`${what} lease expired`);
      },
      release: () => releaseLease(store, key, generation, etag),
    };
  } catch (error) {
    if (error instanceof PreconditionFailedError || error instanceof ConditionalRequestConflictError) {
      throw new ReconcileBusyError(`${what} in progress`);
    }
    throw error;
  }
}
