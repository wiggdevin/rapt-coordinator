import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import {
  ApprovalEnvelopeSchema,
  NonEmptyString,
  type ApprovalEnvelope,
} from "../contract/jan-v1-contract.js";
import { createStoresFromEnv, type StorageEnvironment } from "../config/index.js";
import {
  TakeoverTargetAuthorizationSchema,
  type TakeoverTargetAuthorization,
} from "../coordinator/emergency.js";
import {
  compareSemver,
  HttpVercelApiClient,
  SerializedShellCoordinator,
  type PrimaryPublicationAdapter,
  type VercelApiClient,
} from "../coordinator/vercel.js";
import { RecoveryFailClosedError, TwoPhaseLedger, type ConditionalObjectStore, type WitnessStore } from "../ledger/wal.js";
import type { StorageRuntime } from "../storage/index.js";
import { guardTransport, readOnlyObjects, readOnlyWitness } from "./readonly.js";

const MAX_JSON_BYTES = 64 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_RETRY_BACKOFF_MS = 5_000;

export class ReleaseCliError extends Error {
  override readonly name = "ReleaseCliError";
  constructor(message: string) {
    super(message);
  }
}

/** Matches `dist/release/staged.json` written by `CardLaunchAR/tools/site/release-production.sh --staged`. */
export const StagedManifestSchema = z.object({
  commit: z.string().regex(/^[0-9a-f]{40}$/i, "Must be a 40-character git commit SHA"),
  deploymentId: NonEmptyString,
  url: z.string().max(2048).url().regex(/^https:\/\/[^\s\p{Cc}]+$/iu),
  orgId: NonEmptyString,
  projectId: NonEmptyString,
  prevUrl: NonEmptyString.optional(),
  recordDbPending: z.boolean().optional(),
}).strict();
export type StagedManifest = z.infer<typeof StagedManifestSchema>;

export interface VerifiedStagedRelease {
  staged: StagedManifest;
  approval: ApprovalEnvelope;
  minShellVersion: string;
  publicationRev: number;
}

function isStrictSemver(version: string): boolean {
  const match = /^([0-9]+[.][0-9]+[.][0-9]+)(?:-([0-9A-Za-z.-]+))?(?:[+]([0-9A-Za-z.-]+))?$/.exec(version);
  if (!match) return false;
  const [, core, pre, build] = match;
  const validNum = (id: string) => !/^0[0-9]+$/.test(id);
  return core!.split(".").every(validNum) &&
    (pre === undefined || pre.split(".").every((id) => id.length > 0 && validNum(id))) &&
    (build === undefined || build.split(".").every(Boolean));
}

function readJsonFile(path: string, label: string): unknown {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new ReleaseCliError(`Cannot read ${label} file`);
  }
  if (!stats.isFile() || stats.size > MAX_JSON_BYTES) {
    throw new ReleaseCliError(`${label} must be a regular file under ${MAX_JSON_BYTES} bytes`);
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ReleaseCliError(`${label} is not valid JSON`);
  }
}

/**
 * Verifies a `staged.json` manifest against a signed `ApprovalEnvelope` and publication metadata.
 * Fails closed on any mismatch, self-approval, expiry, or malformed version.
 */
export function verifyStagedApproval(params: {
  staged: unknown;
  approval: unknown;
  minShellVersion: string;
  publicationRev: number;
  now?: () => Date;
}): VerifiedStagedRelease {
  const stagedParsed = StagedManifestSchema.safeParse(params.staged);
  if (!stagedParsed.success) {
    throw new ReleaseCliError("Invalid staged manifest");
  }
  const approvalParsed = ApprovalEnvelopeSchema.safeParse(params.approval);
  if (!approvalParsed.success) {
    throw new ReleaseCliError("Invalid approval envelope");
  }
  const staged = stagedParsed.data;
  const approval = approvalParsed.data;

  if (staged.deploymentId !== approval.deployment_id) {
    throw new ReleaseCliError("Staged deploymentId does not match approval deployment_id");
  }
  const stagedSha = staged.commit.toLowerCase();
  const approvedSha = approval.git_sha.toLowerCase();
  if (approvedSha.length !== 40 || stagedSha !== approvedSha) {
    throw new ReleaseCliError("Staged commit SHA must exactly match 40-character approval git_sha");
  }
  if (!isStrictSemver(params.minShellVersion)) {
    throw new ReleaseCliError("Invalid min-shell-version (must be strict SemVer 2.0)");
  }
  if (!Number.isSafeInteger(params.publicationRev) || params.publicationRev < 1) {
    throw new ReleaseCliError("Invalid publication-rev (must be a positive integer)");
  }
  const now = params.now ?? (() => new Date());
  if (!(Date.parse(approval.expires_at) > now().getTime())) {
    throw new ReleaseCliError("Approval envelope is expired");
  }
  return {
    staged,
    approval,
    minShellVersion: params.minShellVersion,
    publicationRev: params.publicationRev,
  };
}

export type ReleaseCommand =
  | {
    command: "verify-staged";
    stagedPath: string;
    approvalPath: string;
    minShellVersion: string;
    publicationRev: number;
    authVerifierModule?: string;
  }
  | {
    command: "status";
    projectId: string;
  }
  | {
    command: "promote";
    stagedPath: string;
    approvalPath: string;
    minShellVersion: string;
    publicationRev: number;
    holderId: string;
    tokenId: string;
    opId?: string;
    intentId?: string;
    authVerifierModule?: string;
    primaryModule?: string;
    pollIntervalMs: number;
    retryBackoffMs: number;
    execute: boolean;
  }
  | {
    command: "rollback";
    projectId: string;
    targetDeploymentId: string;
    targetShellVersion: string;
    holderId: string;
    tokenId: string;
    primaryDbRecovered: boolean;
    activeEditionMinShellVersions: string[];
    noActivePrimaryEditions: boolean;
    approvalPath?: string;
    targetAuthPath?: string;
    authVerifierModule?: string;
    primaryModule?: string;
    pollIntervalMs: number;
    retryBackoffMs: number;
    execute: boolean;
  };

const ALLOWED_VALUE_FLAGS: Record<ReleaseCommand["command"], ReadonlySet<string>> = {
  "verify-staged": new Set(["staged", "approval", "min-shell-version", "publication-rev", "auth-verifier-module"]),
  status: new Set(["project", "staged"]),
  promote: new Set([
    "staged", "approval", "min-shell-version", "publication-rev", "holder", "token-id",
    "op-id", "intent-id", "auth-verifier-module", "primary-module", "poll-interval-ms", "retry-backoff-ms",
  ]),
  rollback: new Set([
    "project", "target-deployment", "target-shell-version", "holder", "token-id",
    "primary-recovered", "active-min-version", "approval", "target-auth",
    "auth-verifier-module", "primary-module", "poll-interval-ms", "retry-backoff-ms",
  ]),
};

const REPEATABLE_FLAGS = new Set(["active-min-version"]);

const ALLOWED_BOOL_FLAGS: Record<ReleaseCommand["command"], ReadonlySet<string>> = {
  "verify-staged": new Set(),
  status: new Set(),
  promote: new Set(["execute", "dry-run"]),
  rollback: new Set(["execute", "dry-run", "no-active-primary-editions"]),
};

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new ReleaseCliError(`Invalid ${flag}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new ReleaseCliError(`Invalid ${flag}`);
  return value;
}

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new ReleaseCliError(`Invalid ${flag}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new ReleaseCliError(`Invalid ${flag}`);
  return value;
}

function requireString(flags: Map<string, string[]>, name: string): string {
  const value = flags.get(name)?.[0]?.trim();
  if (!value) throw new ReleaseCliError(`Missing required --${name}`);
  return value;
}

function optionalString(flags: Map<string, string[]>, name: string): string | undefined {
  const values = flags.get(name);
  if (!values?.length) return undefined;
  const value = values[0]?.trim();
  if (!value) throw new ReleaseCliError(`Invalid --${name}`);
  return value;
}

export function parseReleaseArgs(argv: readonly string[]): ReleaseCommand {
  const [command, ...rest] = argv;
  if (!command || !Object.hasOwn(ALLOWED_VALUE_FLAGS, command)) {
    throw new ReleaseCliError("Usage: release <verify-staged|status|promote|rollback> [options]");
  }
  const cmd = command as ReleaseCommand["command"];
  const allowedValues = ALLOWED_VALUE_FLAGS[cmd];
  const allowedBools = ALLOWED_BOOL_FLAGS[cmd];

  const flags = new Map<string, string[]>();
  const bools = new Set<string>();

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--token" || arg.startsWith("--token=")) {
      throw new ReleaseCliError("Pass Vercel credentials via VERCEL_TOKEN env var, never on the command line");
    }
    if (!arg.startsWith("--") || arg.length <= 2) {
      throw new ReleaseCliError("Unexpected positional argument");
    }
    const eq = arg.indexOf("=");
    const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2);
    if (key === "token") {
      throw new ReleaseCliError("Pass Vercel credentials via VERCEL_TOKEN env var, never on the command line");
    }
    if (allowedBools.has(key)) {
      if (eq > 2) throw new ReleaseCliError(`Flag --${key} takes no value`);
      if (bools.has(key)) throw new ReleaseCliError(`Duplicate flag --${key}`);
      bools.add(key);
      continue;
    }
    if (!allowedValues.has(key)) {
      throw new ReleaseCliError("Unknown or unsupported flag");
    }
    let value: string;
    if (eq > 2) {
      value = arg.slice(eq + 1);
    } else {
      if (i + 1 >= rest.length) throw new ReleaseCliError(`Missing value for --${key}`);
      const next = rest[++i]!;
      if (next.startsWith("--")) throw new ReleaseCliError(`Missing value for --${key}`);
      value = next;
    }
    const list = flags.get(key) ?? [];
    if (list.length > 0 && !REPEATABLE_FLAGS.has(key)) {
      throw new ReleaseCliError(`Duplicate flag --${key}`);
    }
    list.push(value);
    flags.set(key, list);
  }

  if (bools.has("execute") && bools.has("dry-run")) {
    throw new ReleaseCliError("Cannot combine --execute and --dry-run");
  }
  const execute = bools.has("execute");

  switch (cmd) {
    case "verify-staged":
      return {
        command: cmd,
        stagedPath: requireString(flags, "staged"),
        approvalPath: requireString(flags, "approval"),
        minShellVersion: requireString(flags, "min-shell-version"),
        publicationRev: parsePositiveInt(requireString(flags, "publication-rev"), "--publication-rev"),
        authVerifierModule: optionalString(flags, "auth-verifier-module"),
      };
    case "status": {
      const stagedPath = optionalString(flags, "staged");
      const explicitProject = optionalString(flags, "project");
      if (stagedPath && explicitProject) {
        throw new ReleaseCliError("Pass either --project or --staged, not both");
      }
      let projectId = explicitProject;
      if (!projectId && stagedPath) {
        const parsed = StagedManifestSchema.safeParse(readJsonFile(stagedPath, "staged manifest"));
        if (!parsed.success) throw new ReleaseCliError("Invalid staged manifest");
        projectId = parsed.data.projectId;
      }
      if (!projectId) throw new ReleaseCliError("Missing required --project or --staged");
      return { command: cmd, projectId };
    }
    case "promote":
      return {
        command: cmd,
        stagedPath: requireString(flags, "staged"),
        approvalPath: requireString(flags, "approval"),
        minShellVersion: requireString(flags, "min-shell-version"),
        publicationRev: parsePositiveInt(requireString(flags, "publication-rev"), "--publication-rev"),
        holderId: requireString(flags, "holder"),
        tokenId: requireString(flags, "token-id"),
        opId: optionalString(flags, "op-id"),
        intentId: optionalString(flags, "intent-id"),
        authVerifierModule: optionalString(flags, "auth-verifier-module"),
        primaryModule: optionalString(flags, "primary-module"),
        pollIntervalMs: flags.has("poll-interval-ms")
          ? parseNonNegativeInt(requireString(flags, "poll-interval-ms"), "--poll-interval-ms")
          : DEFAULT_POLL_INTERVAL_MS,
        retryBackoffMs: flags.has("retry-backoff-ms")
          ? parseNonNegativeInt(requireString(flags, "retry-backoff-ms"), "--retry-backoff-ms")
          : DEFAULT_RETRY_BACKOFF_MS,
        execute,
      };
    case "rollback": {
      const recoveredRaw = requireString(flags, "primary-recovered");
      if (recoveredRaw !== "true" && recoveredRaw !== "false") {
        throw new ReleaseCliError("Invalid --primary-recovered (must be true or false)");
      }
      const targetShellVersion = requireString(flags, "target-shell-version");
      if (!isStrictSemver(targetShellVersion)) {
        throw new ReleaseCliError("Invalid --target-shell-version (must be strict SemVer 2.0)");
      }
      const rawMins = flags.get("active-min-version") ?? [];
      const noActivePrimaryEditions = bools.has("no-active-primary-editions");
      if (rawMins.length > 0 && noActivePrimaryEditions) {
        throw new ReleaseCliError("Cannot combine --active-min-version with --no-active-primary-editions");
      }
      if (rawMins.length === 0 && !noActivePrimaryEditions) {
        throw new ReleaseCliError("Provide --active-min-version for active primary editions or confirm --no-active-primary-editions");
      }
      const activeEditionMinShellVersions = rawMins.map((v) => {
        const trimmed = v.trim();
        if (!isStrictSemver(trimmed)) {
          throw new ReleaseCliError("Invalid --active-min-version (must be strict SemVer 2.0)");
        }
        return trimmed;
      });
      const approvalPath = optionalString(flags, "approval");
      const targetAuthPath = optionalString(flags, "target-auth");
      if (!approvalPath && !targetAuthPath) {
        throw new ReleaseCliError("Rollback requires signed target authorization (--approval or --target-auth)");
      }
      return {
        command: cmd,
        projectId: requireString(flags, "project"),
        targetDeploymentId: requireString(flags, "target-deployment"),
        targetShellVersion,
        holderId: requireString(flags, "holder"),
        tokenId: requireString(flags, "token-id"),
        primaryDbRecovered: recoveredRaw === "true",
        activeEditionMinShellVersions,
        noActivePrimaryEditions,
        approvalPath,
        targetAuthPath,
        authVerifierModule: optionalString(flags, "auth-verifier-module"),
        primaryModule: optionalString(flags, "primary-module"),
        pollIntervalMs: flags.has("poll-interval-ms")
          ? parseNonNegativeInt(requireString(flags, "poll-interval-ms"), "--poll-interval-ms")
          : DEFAULT_POLL_INTERVAL_MS,
        retryBackoffMs: flags.has("retry-backoff-ms")
          ? parseNonNegativeInt(requireString(flags, "retry-backoff-ms"), "--retry-backoff-ms")
          : DEFAULT_RETRY_BACKOFF_MS,
        execute,
      };
    }
  }
}

export type ReleaseEnvironment = StorageEnvironment & {
  VERCEL_TOKEN?: string;
  VERCEL_API_BASE_URL?: string;
  RAPT_PRIMARY_ADAPTER_MODULE?: string;
  RAPT_AUTH_VERIFIER_MODULE?: string;
};

export interface AuthVerifier {
  verifyApprovalSignature?(approval: Readonly<ApprovalEnvelope>): Promise<boolean>;
  verifyTakeoverTargetAuthorization?(auth: Readonly<TakeoverTargetAuthorization>): Promise<boolean>;
}

export interface ReleaseRuntimeDeps {
  env?: ReleaseEnvironment;
  vercel?: VercelApiClient;
  primary?: PrimaryPublicationAdapter;
  createStores?: typeof createStoresFromEnv;
  storageRuntime?: StorageRuntime;
  verifyApprovalSignature?: (approval: Readonly<ApprovalEnvelope>) => Promise<boolean>;
  verifyTakeoverTargetAuthorization?: (auth: Readonly<TakeoverTargetAuthorization>) => Promise<boolean>;
  now?: () => Date;
}

function isPrimaryAdapter(value: unknown): value is PrimaryPublicationAdapter {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.validatePreconditions === "function" &&
    typeof obj.activatePointerAndConsumeApproval === "function" &&
    typeof obj.isPointerActivatedAndApprovalConsumed === "function" &&
    typeof obj.revertEditionPointersBeforeShellRollback === "function"
  );
}

/** Loads a PrimaryPublicationAdapter module from an absolute path. */
export async function loadPrimaryAdapter(
  modulePath: string | undefined,
  env: ReleaseEnvironment,
): Promise<PrimaryPublicationAdapter> {
  if (!modulePath || !isAbsolute(modulePath) || /\p{Cc}/u.test(modulePath)) {
    throw new ReleaseCliError("Missing or invalid primary adapter module path (pass --primary-module or RAPT_PRIMARY_ADAPTER_MODULE)");
  }
  const loaded = await import(pathToFileURL(modulePath).href).catch(() => null) as {
    createPrimaryPublicationAdapter?: unknown;
  } | null;
  if (typeof loaded?.createPrimaryPublicationAdapter !== "function") {
    throw new ReleaseCliError("Primary adapter module must export createPrimaryPublicationAdapter(env)");
  }
  const adapter = await (loaded.createPrimaryPublicationAdapter as (e: ReleaseEnvironment) => unknown)(env);
  if (!isPrimaryAdapter(adapter)) {
    throw new ReleaseCliError("Primary adapter does not implement PrimaryPublicationAdapter");
  }
  return adapter;
}

/** Loads cryptographic signature verifiers for rollback approvals and takeover retargeting. */
export async function loadAuthVerifier(
  modulePath: string | undefined,
  env: ReleaseEnvironment,
): Promise<AuthVerifier> {
  if (!modulePath || !isAbsolute(modulePath) || /\p{Cc}/u.test(modulePath)) {
    throw new ReleaseCliError("Missing or invalid auth verifier module path (pass --auth-verifier-module or RAPT_AUTH_VERIFIER_MODULE)");
  }
  const loaded = await import(pathToFileURL(modulePath).href).catch(() => null) as {
    createAuthVerifier?: unknown;
    verifyApprovalSignature?: unknown;
    verifyTakeoverTargetAuthorization?: unknown;
  } | null;
  if (!loaded) throw new ReleaseCliError("Cannot load auth verifier module");
  const candidate = typeof loaded.createAuthVerifier === "function"
    ? await (loaded.createAuthVerifier as (e: ReleaseEnvironment) => unknown)(env)
    : loaded;
  if (!candidate || typeof candidate !== "object") {
    throw new ReleaseCliError("Invalid auth verifier module");
  }
  const obj = candidate as Record<string, unknown>;
  return {
    ...(typeof obj.verifyApprovalSignature === "function" && {
      verifyApprovalSignature: (obj.verifyApprovalSignature as NonNullable<AuthVerifier["verifyApprovalSignature"]>).bind(candidate),
    }),
    ...(typeof obj.verifyTakeoverTargetAuthorization === "function" && {
      verifyTakeoverTargetAuthorization: (obj.verifyTakeoverTargetAuthorization as NonNullable<AuthVerifier["verifyTakeoverTargetAuthorization"]>).bind(candidate),
    }),
  };
}

function vercelTokenFromEnv(env: ReleaseEnvironment): string {
  const token = env.VERCEL_TOKEN?.trim();
  if (!token) throw new ReleaseCliError("Missing VERCEL_TOKEN");
  return token;
}

function createVercelClient(env: ReleaseEnvironment, injected?: VercelApiClient): VercelApiClient {
  if (injected) return injected;
  const baseUrl = env.VERCEL_API_BASE_URL?.trim();
  if (baseUrl !== undefined && baseUrl !== "") {
    const parsed = URL.parse(baseUrl);
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
      throw new ReleaseCliError("VERCEL_API_BASE_URL must be an https URL without credentials");
    }
    return new HttpVercelApiClient(parsed.href.replace(/\/+$/, ""));
  }
  return new HttpVercelApiClient();
}

function readOnlyVercel(client: VercelApiClient): VercelApiClient {
  const refuse = async (): Promise<never> => {
    throw new ReleaseCliError("Vercel client is read-only");
  };
  return {
    getSettlementInfo: client.getSettlementInfo.bind(client),
    promote: refuse,
    rollback: refuse,
  };
}

function assertNoTokenLeak(token: string, labels: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(labels)) {
    if (value && (value === token || value.includes(token))) {
      throw new ReleaseCliError(`${name} must never contain the secret token value`);
    }
  }
}

type LedgerState = Awaited<ReturnType<TwoPhaseLedger["reconstruct"]>>;

function assertLedgerCompatible(
  state: LedgerState,
  targetShellVersion: string,
  noActivePrimaryEditions: boolean,
): number {
  const active = [...state.editions.entries()].filter(([id]) => !state.withdrawnEditions.has(id));
  if (noActivePrimaryEditions && active.length > 0) {
    throw new ReleaseCliError("Contradictory compatibility evidence: --no-active-primary-editions set while ledger has active editions");
  }
  for (const [, ed] of active) {
    if (compareSemver(targetShellVersion, ed.min_shell_version) < 0) {
      throw new ReleaseCliError("Target shell version is older than an active ledger edition minimum");
    }
  }
  return active.length;
}

function buildReadOnlyCoordinator(projectId: string, env: ReleaseEnvironment, deps: ReleaseRuntimeDeps) {
  const { runtime } = guardTransport(deps.storageRuntime ?? {});
  const stores = (deps.createStores ?? createStoresFromEnv)(env, runtime);
  const logA: ConditionalObjectStore = {
    ...readOnlyObjects(stores.logA),
    ...(stores.logA.listObjects && { listObjects: stores.logA.listObjects.bind(stores.logA) }),
  };
  const witnessB: WitnessStore = {
    ...readOnlyWitness(stores.witnessB),
    ...(stores.witnessB.getRecord && { getRecord: stores.witnessB.getRecord.bind(stores.witnessB) }),
    ...(stores.witnessB.getHistoryFrom && { getHistoryFrom: stores.witnessB.getHistoryFrom.bind(stores.witnessB) }),
  };
  const ledger = new TwoPhaseLedger(logA, witnessB, {
    cipher: stores.cipher,
    checkpoints: { ledgerId: stores.checkpoints.ledgerId, publicKey: stores.checkpoints.publicKey },
  });
  const vercel = readOnlyVercel(createVercelClient(env, deps.vercel));
  const coordinator = new SerializedShellCoordinator(projectId, vercel, logA, ledger, deps.now);
  return { coordinator, ledger, vercel };
}

function buildWritableCoordinator(
  projectId: string,
  env: ReleaseEnvironment,
  deps: ReleaseRuntimeDeps,
  verifyTakeoverTargetAuthorization?: (auth: Readonly<TakeoverTargetAuthorization>) => Promise<boolean>,
) {
  const stores = (deps.createStores ?? createStoresFromEnv)(env, deps.storageRuntime);
  if (!stores.checkpoints.privateKey) {
    throw new RecoveryFailClosedError("Missing WAL_CHECKPOINT_PRIVATE_KEY_PEM");
  }
  const ledger = new TwoPhaseLedger(stores.logA, stores.witnessB, {
    cipher: stores.cipher,
    checkpoints: stores.checkpoints,
  });
  const vercel = createVercelClient(env, deps.vercel);
  const coordinator = new SerializedShellCoordinator(
    projectId,
    vercel,
    stores.logA,
    ledger,
    deps.now,
    {
      verifyTakeoverTargetAuthorization,
    },
  );
  return { coordinator, ledger, vercel };
}

export async function runReleaseCli(
  argv: readonly string[],
  deps: ReleaseRuntimeDeps = {},
): Promise<Record<string, unknown>> {
  const env = deps.env ?? (process.env as ReleaseEnvironment);
  const now = deps.now ?? (() => new Date());
  const parsed = parseReleaseArgs(argv);

  if (parsed.command === "verify-staged") {
    const verified = verifyStagedApproval({
      staged: readJsonFile(parsed.stagedPath, "staged manifest"),
      approval: readJsonFile(parsed.approvalPath, "approval envelope"),
      minShellVersion: parsed.minShellVersion,
      publicationRev: parsed.publicationRev,
      now,
    });
    const verifierModule = parsed.authVerifierModule ?? env.RAPT_AUTH_VERIFIER_MODULE;
    let verifyApprovalSignature = deps.verifyApprovalSignature;
    if (verifierModule && !verifyApprovalSignature) {
      verifyApprovalSignature = (await loadAuthVerifier(verifierModule, env)).verifyApprovalSignature;
    }
    if (verifyApprovalSignature) {
      if (await verifyApprovalSignature(Object.freeze(verified.approval)) !== true) {
        throw new ReleaseCliError("Approval envelope signature verification failed");
      }
    }
    return {
      ok: true,
      command: "verify-staged",
      projectId: verified.staged.projectId,
      deploymentId: verified.staged.deploymentId,
      commit: verified.staged.commit,
      editionId: verified.approval.edition_id,
      approvalId: verified.approval.approval_id,
      releaseEpoch: verified.approval.release_epoch,
      minShellVersion: verified.minShellVersion,
      publicationRev: verified.publicationRev,
      expiresAt: verified.approval.expires_at,
      recordDbPending: Boolean(verified.staged.recordDbPending),
      approvalSignatureVerified: Boolean(verifyApprovalSignature),
    };
  }

  if (parsed.command === "status") {
    const token = vercelTokenFromEnv(env);
    const { coordinator, ledger, vercel } = buildReadOnlyCoordinator(parsed.projectId, env, deps);
    const [lease, state, settlement] = await Promise.all([
      coordinator.readLease(),
      ledger.reconstruct(),
      vercel.getSettlementInfo(parsed.projectId, token),
    ]);
    const activeEditions = [...state.editions.keys()].filter((id) => !state.withdrawnEditions.has(id)).length;
    return {
      ok: true,
      command: "status",
      projectId: parsed.projectId,
      productionDeploymentId: settlement.productionDeploymentId,
      lastAliasRequest: settlement.lastAliasRequest,
      lease: lease
        ? {
          generation: lease.lease.lease_generation,
          holderId: lease.lease.holder_id,
          tokenId: lease.lease.token_id,
          action: lease.lease.intent.action,
          intentId: lease.lease.intent.intent_id,
          opId: lease.lease.intent.op_id,
          prevDeploymentId: lease.lease.intent.prev_deployment_id,
          targetDeploymentId: lease.lease.intent.target_deployment_id,
          phase: lease.lease.dispatch?.phase ?? null,
          expiresAt: lease.lease.expires_at,
        }
        : null,
      ledger: {
        epoch: state.epoch,
        logASeq: state.logASeq,
        witnessedSeq: state.witnessedSeq,
        activeEditions,
        withdrawnEditions: state.withdrawnEditions.size,
        orphanedDecisions: state.orphanedDecisions.size,
        pendingLogACommits: state.pendingLogACommits.size,
      },
    };
  }

  if (parsed.command === "promote") {
    const verified = verifyStagedApproval({
      staged: readJsonFile(parsed.stagedPath, "staged manifest"),
      approval: readJsonFile(parsed.approvalPath, "approval envelope"),
      minShellVersion: parsed.minShellVersion,
      publicationRev: parsed.publicationRev,
      now,
    });
    const opId = parsed.opId ?? `promote-${verified.approval.approval_id}`;
    const intentId = parsed.intentId ?? `intent-${randomUUID()}`;

    const verifierModule = parsed.authVerifierModule ?? env.RAPT_AUTH_VERIFIER_MODULE;
    let verifyApprovalSignature = deps.verifyApprovalSignature;
    if (verifierModule && !verifyApprovalSignature) {
      verifyApprovalSignature = (await loadAuthVerifier(verifierModule, env)).verifyApprovalSignature;
    }
    if (verifyApprovalSignature) {
      if (await verifyApprovalSignature(Object.freeze(verified.approval)) !== true) {
        throw new ReleaseCliError("Approval envelope signature verification failed");
      }
    }

    const token = vercelTokenFromEnv(env);
    assertNoTokenLeak(token, {
      "--token-id": parsed.tokenId,
      "--holder": parsed.holderId,
      "--op-id": opId,
      "--intent-id": intentId,
    });

    if (!parsed.execute) {
      const { coordinator, ledger, vercel } = buildReadOnlyCoordinator(verified.staged.projectId, env, deps);
      const [lease, state, settlement] = await Promise.all([
        coordinator.readLease(),
        ledger.reconstruct(),
        vercel.getSettlementInfo(verified.staged.projectId, token),
      ]);
      return {
        ok: true,
        command: "promote",
        mode: "dry-run",
        projectId: verified.staged.projectId,
        currentProductionDeploymentId: settlement.productionDeploymentId,
        targetDeploymentId: verified.staged.deploymentId,
        commit: verified.staged.commit,
        editionId: verified.approval.edition_id,
        approvalId: verified.approval.approval_id,
        releaseEpoch: verified.approval.release_epoch,
        ledgerEpoch: state.epoch,
        leaseHeld: lease !== null,
        opId,
        intentId,
        minShellVersion: verified.minShellVersion,
        publicationRev: verified.publicationRev,
        recordDbPending: Boolean(verified.staged.recordDbPending),
        approvalSignatureVerified: Boolean(verifyApprovalSignature),
      };
    }

    if (!verifyApprovalSignature) {
      throw new ReleaseCliError("Promotion execution requires an auth verifier (--auth-verifier-module or RAPT_AUTH_VERIFIER_MODULE)");
    }
    const primary = deps.primary ?? await loadPrimaryAdapter(
      parsed.primaryModule ?? env.RAPT_PRIMARY_ADAPTER_MODULE,
      env,
    );
    const { coordinator } = buildWritableCoordinator(verified.staged.projectId, env, deps);
    const result = await coordinator.executeForwardPublication({
      holderId: parsed.holderId,
      tokenId: parsed.tokenId,
      token,
      opId,
      intentId,
      approval: verified.approval,
      minShellVersion: verified.minShellVersion,
      publicationRev: verified.publicationRev,
      primary,
      pollIntervalMs: parsed.pollIntervalMs,
      retryBackoffMs: parsed.retryBackoffMs,
    });
    return {
      ok: result.status === "LIVE_VERIFIED",
      command: "promote",
      mode: "execute",
      projectId: verified.staged.projectId,
      commit: verified.staged.commit,
      editionId: verified.approval.edition_id,
      approvalId: verified.approval.approval_id,
      opId,
      intentId,
      recordDbPending: Boolean(verified.staged.recordDbPending),
      ...result,
    };
  }

  // rollback — enforce signed target authorization before dry-run OR execute
  let approval: ApprovalEnvelope | undefined;
  if (parsed.approvalPath) {
    const parsedApproval = ApprovalEnvelopeSchema.safeParse(readJsonFile(parsed.approvalPath, "approval envelope"));
    if (!parsedApproval.success) {
      throw new ReleaseCliError("Invalid approval envelope");
    }
    approval = parsedApproval.data;
    if (!(Date.parse(approval.expires_at) > now().getTime())) {
      throw new ReleaseCliError("Approval envelope is expired");
    }
    if (!approval.pre_signed_rollback_targets.includes(parsed.targetDeploymentId)) {
      throw new ReleaseCliError("Target deployment is not listed in approval pre_signed_rollback_targets");
    }
  }
  let targetAuthorization: TakeoverTargetAuthorization | undefined;
  if (parsed.targetAuthPath) {
    const parsedTarget = TakeoverTargetAuthorizationSchema.safeParse(
      readJsonFile(parsed.targetAuthPath, "takeover target authorization"),
    );
    if (!parsedTarget.success) {
      throw new ReleaseCliError("Invalid takeover target authorization");
    }
    targetAuthorization = parsedTarget.data;
    if (
      targetAuthorization.project_id !== parsed.projectId ||
      targetAuthorization.target_deployment_id !== parsed.targetDeploymentId ||
      targetAuthorization.target_shell_version !== parsed.targetShellVersion ||
      !(Date.parse(targetAuthorization.expires_at) > now().getTime())
    ) {
      throw new ReleaseCliError("Takeover target authorization does not match rollback target or is expired");
    }
  }

  const verifierModule = parsed.authVerifierModule ?? env.RAPT_AUTH_VERIFIER_MODULE;
  let verifyApprovalSignature = deps.verifyApprovalSignature;
  let verifyTakeoverTargetAuthorization = deps.verifyTakeoverTargetAuthorization;
  if (verifierModule && (!verifyApprovalSignature || !verifyTakeoverTargetAuthorization)) {
    const loaded = await loadAuthVerifier(verifierModule, env);
    verifyApprovalSignature ??= loaded.verifyApprovalSignature;
    verifyTakeoverTargetAuthorization ??= loaded.verifyTakeoverTargetAuthorization;
  }

  if (approval && verifyApprovalSignature) {
    if (await verifyApprovalSignature(Object.freeze(approval)) !== true) {
      throw new ReleaseCliError("Approval envelope signature verification failed");
    }
  }
  if (targetAuthorization && verifyTakeoverTargetAuthorization) {
    if (await verifyTakeoverTargetAuthorization(Object.freeze(targetAuthorization)) !== true) {
      throw new ReleaseCliError("Takeover target authorization signature verification failed");
    }
  }

  const token = vercelTokenFromEnv(env);
  assertNoTokenLeak(token, {
    "--token-id": parsed.tokenId,
    "--holder": parsed.holderId,
  });

  if (!parsed.execute) {
    const { coordinator, ledger, vercel } = buildReadOnlyCoordinator(parsed.projectId, env, deps);
    const [lease, state, settlement] = await Promise.all([
      coordinator.readLease(),
      ledger.reconstruct(),
      vercel.getSettlementInfo(parsed.projectId, token),
    ]);
    const activeLedgerEditions = assertLedgerCompatible(
      state,
      parsed.targetShellVersion,
      parsed.noActivePrimaryEditions,
    );
    return {
      ok: true,
      command: "rollback",
      mode: "dry-run",
      projectId: parsed.projectId,
      currentProductionDeploymentId: settlement.productionDeploymentId,
      targetDeploymentId: parsed.targetDeploymentId,
      targetShellVersion: parsed.targetShellVersion,
      primaryDbRecovered: parsed.primaryDbRecovered,
      activeEditionMinShellVersions: parsed.activeEditionMinShellVersions,
      approvalId: approval?.approval_id ?? null,
      approvalSignatureVerified: Boolean(approval && verifyApprovalSignature),
      targetAuthVerified: Boolean(targetAuthorization && verifyTakeoverTargetAuthorization),
      leaseHeld: lease !== null,
      ledgerEpoch: state.epoch,
      activeLedgerEditions,
    };
  }

  if (approval && !verifyApprovalSignature) {
    throw new ReleaseCliError("Rollback execution with --approval requires an auth verifier (--auth-verifier-module or RAPT_AUTH_VERIFIER_MODULE)");
  }
  if (targetAuthorization && !verifyTakeoverTargetAuthorization) {
    throw new ReleaseCliError("Rollback execution with --target-auth requires an auth verifier (--auth-verifier-module or RAPT_AUTH_VERIFIER_MODULE)");
  }

  const primary = parsed.primaryDbRecovered
    ? (deps.primary ?? await loadPrimaryAdapter(parsed.primaryModule ?? env.RAPT_PRIMARY_ADAPTER_MODULE, env))
    : undefined;
  const { coordinator, ledger } = buildWritableCoordinator(
    parsed.projectId,
    env,
    deps,
    verifyTakeoverTargetAuthorization,
  );
  assertLedgerCompatible(
    await ledger.reconstruct(),
    parsed.targetShellVersion,
    parsed.noActivePrimaryEditions,
  );
  const result = await coordinator.recoverOrEmergencyRollback({
    newHolderId: parsed.holderId,
    newTokenId: parsed.tokenId,
    newToken: token,
    rollbackTargetDeploymentId: parsed.targetDeploymentId,
    rollbackTargetShellVersion: parsed.targetShellVersion,
    primaryDbRecovered: parsed.primaryDbRecovered,
    ...(primary && { primary }),
    activeEditionMinShellVersions: parsed.activeEditionMinShellVersions,
    ...(targetAuthorization && { targetAuthorization }),
    pollIntervalMs: parsed.pollIntervalMs,
    retryBackoffMs: parsed.retryBackoffMs,
  });
  const ok = ["cancelled", "released_unsent", "released_refused", "rolled_back"].includes(result.status);
  return {
    ok,
    command: "rollback",
    mode: "execute",
    projectId: parsed.projectId,
    ...(approval && { approvalId: approval.approval_id }),
    ...result,
  };
}

export async function main(argv = process.argv.slice(2), deps: ReleaseRuntimeDeps = {}): Promise<void> {
  try {
    const result = await runReleaseCli(argv, deps);
    console.log(JSON.stringify(result));
    if (result.ok === false) {
      process.exitCode = 2;
    }
  } catch (error) {
    const safe = error instanceof ReleaseCliError || error instanceof RecoveryFailClosedError;
    const detail = safe ? error.message : (error instanceof Error ? error.name : "Error");
    console.error(`Release CLI failed: ${detail}`);
    process.exitCode = 1;
  }
}

function isEntry(): boolean {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) void main();
