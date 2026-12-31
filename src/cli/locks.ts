/** The shell lease and the reconcile lock. Holder and token names are never printed. */
import { z } from "zod";
import { ExternalShellLeaseSchema, type ExternalShellLease } from "../contract/jan-v1-contract.js";
import { SHELL_LEASE_KEY } from "../coordinator/vercel.js";
import { releasedGeneration } from "../ledger/lease.js";
import type { ConditionalObjectStore } from "../ledger/wal.js";
import { isEncodingError, record } from "./classify.js";
import type { Collector } from "./report.js";

export const RECONCILE_LOCK_KEY = "locks/wal-reconcile.json";

export type ShellLock =
  | { state: "absent" | "unread"; body: null }
  | { state: "released"; generation: number; body: string }
  | { state: "held"; lease: ExternalShellLease; body: string }
  | { state: "malformed"; body: string };

export type ReconcileLock =
  | { state: "absent" | "unread" }
  | { state: "released"; generation: number }
  | { state: "held"; generation: number; expiresAt: string }
  | { state: "malformed" };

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
    return { state: "held", lease: ExternalShellLeaseSchema.parse(JSON.parse(body)), body };
  } catch {
    return { state: "malformed", body };
  }
}

async function readReconcileLock(logA: ConditionalObjectStore, out: Collector): Promise<ReconcileLock> {
  const stored = await readLock(logA, RECONCILE_LOCK_KEY, out);
  if (stored === "unread") return { state: "unread" };
  if (stored === "garbled") return { state: "malformed" };
  if (!stored) return { state: "absent" };
  try {
    const generation = releasedGeneration(stored.body);
    if (generation !== null) return { state: "released", generation };
    const held = heldReconcileLock.parse(JSON.parse(stored.body));
    return { state: "held", generation: held.generation, expiresAt: held.expires_at };
  } catch {
    return { state: "malformed" };
  }
}

export async function readLocks(logA: ConditionalObjectStore, out: Collector): Promise<Locks> {
  return { shell: await readShellLock(logA, out), reconcile: await readReconcileLock(logA, out) };
}

export function deploymentId(id: string | null | undefined) {
  if (id === null || id === undefined) return null;
  return /^dpl_[A-Za-z0-9]{1,64}$/.test(id) ? id : "withheld";
}

function describeShell(lock: ShellLock, now: Date) {
  if (lock.state === "released") return { state: lock.state, generation: lock.generation };
  if (lock.state !== "held") return { state: lock.state };
  const { lease_generation, acquired_at, expires_at, intent } = lock.lease;
  const previous = intent.prev_last_alias_request;
  return {
    state: lock.state,
    generation: lease_generation,
    acquired_at,
    age_seconds: Math.floor((now.getTime() - Date.parse(acquired_at)) / 1000),
    expires_at,
    action: intent.action,
    takeover: intent.op_id.startsWith("rb-op-"),
    expected_epoch: intent.expected_epoch,
    started_at: intent.started_at,
    prev_deployment_id: deploymentId(intent.prev_deployment_id),
    target_deployment_id: deploymentId(intent.target_deployment_id),
    previous_request: previous && {
      type: previous.type,
      from: deploymentId(previous.fromDeploymentId),
      to: deploymentId(previous.toDeploymentId),
      requested_at: previous.requestedAt,
      job_status: previous.jobStatus ?? null,
    },
  };
}

export function reportLocks({ shell, reconcile }: Locks, now: Date, out: Collector) {
  out.data.shell_lease = describeShell(shell, now);
  if (shell.state === "held") {
    out.finding("shell_lease_held");
    const { intent, acquired_at, lease_generation } = shell.lease;
    out.say(`shell lease: held since ${acquired_at} (${intent.action}, generation ${lease_generation}).`);
    out.say("Its expiry is not enforced. Waiting does not free it.");
  } else {
    if (shell.state === "malformed") out.finding("shell_lease_malformed");
    out.say(`shell lease: ${shell.state}`);
  }

  if (reconcile.state !== "held") {
    out.data.reconcile_lock = reconcile;
    if (reconcile.state === "malformed") out.finding("reconcile_lock_malformed");
    out.say(`reconcile lock: ${reconcile.state}`);
    return;
  }
  const expired = Date.parse(reconcile.expiresAt) <= now.getTime();
  out.data.reconcile_lock = {
    state: reconcile.state, generation: reconcile.generation, expires_at: reconcile.expiresAt, expired,
  };
  if (!expired) out.finding("reconcile_lock_held");
  out.say(`reconcile lock: held, ${expired ? "expired, so the next reconcile takes it over" : "not expired"}`);
}
