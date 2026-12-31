/** The shell lease and the reconcile lock. No name, deployment ID or alias request is ever printed. */
import { z } from "zod";
import { ExternalShellLeaseSchema, type ExternalShellLease } from "../contract/jan-v1-contract.js";
import { SHELL_LEASE_KEY } from "../coordinator/vercel.js";
import { releasedGeneration } from "../ledger/lease.js";
import type { ConditionalObjectStore } from "../ledger/wal.js";
import { isEncodingError, record } from "./classify.js";
import type { Collector } from "./report.js";
import { bounded, timestamp } from "./safe.js";

export const RECONCILE_LOCK_KEY = "locks/wal-reconcile.json";

export type ShellLock =
  | { state: "absent" | "unread"; body: null }
  | { state: "released"; generation: number; body: string }
  | { state: "held"; lease: ExternalShellLease; body: string }
  | { state: "malformed"; body: string };

/** `body` is compared between two reads and never printed. */
export type ReconcileLock =
  | { state: "absent" | "unread"; body: null }
  | { state: "released"; generation: number; body: string }
  | { state: "held"; generation: number; expiresAt: string; body: string }
  | { state: "malformed"; body: string };

export interface Locks {
  shell: ShellLock;
  reconcile: ReconcileLock;
}

// The same shape acquireReconcileLock accepts.
const heldReconcileLock = z.object({
  holder_id: z.string().regex(/\S/), expires_at: z.string().datetime(),
  generation: z.number().int().safe().positive(), nonce: z.string().regex(/\S/).optional(),
}).strict();

/** The object, "garbled" when its bytes are not text, or "unread" with the reason recorded. */
async function readLock(logA: ConditionalObjectStore, key: string, out: Collector) {
  try {
    return await logA.get(key);
  } catch (error) {
    if (isEncodingError(error)) return "garbled" as const;
    record(out, error);
    return "unread" as const;
  }
}

export async function readShellLock(logA: ConditionalObjectStore, out: Collector): Promise<ShellLock> {
  const stored = await readLock(logA, SHELL_LEASE_KEY, out);
  if (stored === "unread") return { state: "unread", body: null };
  if (stored === "garbled") return { state: "malformed", body: "" };
  if (!stored) return { state: "absent", body: null };
  const { body } = stored;
  try {
    const generation = releasedGeneration(body);
    if (generation !== null) return { state: "released", generation, body };
    const lease = ExternalShellLeaseSchema.parse(JSON.parse(body));
    return { state: "held", lease, body };
  } catch {
    return { state: "malformed", body };
  }
}

async function readReconcileLock(logA: ConditionalObjectStore, out: Collector): Promise<ReconcileLock> {
  const stored = await readLock(logA, RECONCILE_LOCK_KEY, out);
  if (stored === "unread") return { state: "unread", body: null };
  if (stored === "garbled") return { state: "malformed", body: "" };
  if (!stored) return { state: "absent", body: null };
  const { body } = stored;
  try {
    const released = releasedGeneration(body);
    const held = released === null ? heldReconcileLock.parse(JSON.parse(body)) : null;
    // acquireReconcileLock refuses a lock that has no next generation.
    if ((released ?? held!.generation) === Number.MAX_SAFE_INTEGER) return { state: "malformed", body };
    return held ? { state: "held", generation: held.generation, expiresAt: held.expires_at, body }
      : { state: "released", generation: released!, body };
  } catch {
    return { state: "malformed", body };
  }
}

export async function readLocks(logA: ConditionalObjectStore, out: Collector): Promise<Locks> {
  return { shell: await readShellLock(logA, out), reconcile: await readReconcileLock(logA, out) };
}

function describeShell(lock: ShellLock, now: Date) {
  if (lock.state === "released") return { state: lock.state, generation: bounded(lock.generation) };
  if (lock.state !== "held") return { state: lock.state };
  const { lease_generation, acquired_at, expires_at, intent } = lock.lease;
  const acquired = timestamp(acquired_at);
  return {
    state: lock.state,
    generation: bounded(lease_generation),
    acquired_at: acquired,
    // Never worked out from a time that is not itself printed.
    age_seconds: acquired === null ? null : Math.floor((now.getTime() - Date.parse(acquired)) / 1000),
    expires_at: timestamp(expires_at),
    action: intent.action,
    takeover: intent.op_id.startsWith("rb-op-"),
    expected_epoch: bounded(intent.expected_epoch),
    started_at: timestamp(intent.started_at),
    previous_request_exists: Boolean(intent.prev_last_alias_request),
  };
}

export function reportLocks({ shell, reconcile }: Locks, now: Date, out: Collector) {
  out.data.shell_lease = describeShell(shell, now);
  if (shell.state === "held") {
    out.finding("shell_lease_held");
    const { intent, acquired_at, lease_generation } = shell.lease;
    out.say(`shell lease: held since ${timestamp(acquired_at) ?? "a time that cannot be read"} ` +
      `(${intent.action}, generation ${bounded(lease_generation) ?? "out of range"}).`);
    out.say("Its expiry is not enforced. Waiting does not free it.");
  } else {
    if (shell.state === "malformed") out.finding("shell_lease_malformed");
    out.say(`shell lease: ${shell.state}`);
  }

  if (reconcile.state !== "held") {
    out.data.reconcile_lock = reconcile.state === "released"
      ? { state: reconcile.state, generation: bounded(reconcile.generation) } : { state: reconcile.state };
    if (reconcile.state === "malformed") out.finding("reconcile_lock_malformed");
    out.say(`reconcile lock: ${reconcile.state}`);
    return;
  }
  const expired = Date.parse(reconcile.expiresAt) <= now.getTime();
  out.data.reconcile_lock = {
    state: reconcile.state, generation: bounded(reconcile.generation), expires_at: timestamp(reconcile.expiresAt),
    expired,
  };
  if (!expired) out.finding("reconcile_lock_held");
  out.say(`reconcile lock: held, ${expired ? "expired, so the next reconcile takes it over" : "not expired"}`);
}
