import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApprovalEnvelope, GrantingOpType, PrintJob } from "../../../src/contract/jan-v1-contract.js";
import { SerializedShellCoordinator } from "../../../src/coordinator/vercel.js";
import { AesGcmPayloadCipher, PayloadCipher, TwoPhaseLedger, sha256Hex } from "../../../src/ledger/wal.js";
import { PRODIGI_SKU_US_BLANK_ENVELOPE } from "../../../src/print/prodigi.js";
import { FakePrimaryDb } from "./primary.js";
import { ChaosStoreOptions, DrillStore, DrillWitness, StoreFactory, inMemoryStores } from "./stores.js";
import { ScriptedVercel } from "./vercel.js";

/** Manually advanced clock, so stale-job and expiry drills never sleep. */
export class ManualClock {
  private ms: number;
  constructor(startIso = "2027-01-05T12:00:00.000Z") {
    this.ms = Date.parse(startIso);
  }
  now = (): Date => new Date(this.ms);
  advance(ms: number): void {
    this.ms += ms;
  }
}

/** Synthetic fixture tokens. They are labels for the scripted Vercel fake, not credentials. */
export const TOKENS = {
  release: "fixture-release-token",
  takeover: "fixture-takeover-token",
  agent: "fixture-agent-token",
} as const;

export const PROJECT_ID = "prj_chaos_fixture";

export interface ChaosWorld {
  clock: ManualClock;
  logA: DrillStore;
  witness: DrillWitness;
  /** The explicit payload cipher every ledger handle in this world shares (the "recovery kit"). */
  cipher: PayloadCipher;
  primary: FakePrimaryDb;
  ledger: TwoPhaseLedger;
  vercel: ScriptedVercel;
  coordinator: SerializedShellCoordinator;
  /** Another ledger handle over the same stores, e.g. a takeover process or a recovery host. */
  newLedger(): TwoPhaseLedger;
  /** Another coordinator over the same stores and provider (a takeover process). */
  newCoordinator(): SerializedShellCoordinator;
}

/**
 * One fully wired, isolated Plane C universe: Log A, Witness B, primary DB, Vercel and
 * coordinator. The release and takeover tokens are registered; the agent token is not.
 */
export function makeWorld(
  options: {
    store?: ChaosStoreOptions;
    stores?: StoreFactory;
    cipher?: PayloadCipher;
    withPrimaryHook?: boolean;
    maxAppendRetries?: number;
  } = {},
): ChaosWorld {
  const clock = new ManualClock();
  const stores = options.stores ?? inMemoryStores;
  const logA = stores.logA(options.store);
  const witness = stores.witness(options.store);
  const cipher = options.cipher ?? new AesGcmPayloadCipher(randomBytes(32), "staging");
  const primary = new FakePrimaryDb();
  const vercel = new ScriptedVercel().addToken(TOKENS.release, "release").addToken(TOKENS.takeover, "takeover");
  const newLedger = () =>
    new TwoPhaseLedger(logA, witness, {
      now: clock.now,
      cipher,
      primaryHook: options.withPrimaryHook === false ? undefined : primary,
      maxAppendRetries: options.maxAppendRetries,
    });
  const ledger = newLedger();
  const newCoordinator = () => new SerializedShellCoordinator(PROJECT_ID, vercel, logA, ledger, clock.now);
  return { clock, logA, witness, cipher, primary, ledger, vercel, coordinator: newCoordinator(), newLedger, newCoordinator };
}

let approvalCounter = 0;

const APPROVAL_LIFETIME_MS = 4 * 60 * 60 * 1000;
const DEFAULT_ISSUED_AT = "2027-01-05T12:00:00.000Z";

export type ApprovalOverrides = Partial<ApprovalEnvelope> & { issued_at?: string };

/**
 * A structurally valid owner approval envelope with synthetic identifiers. It carries
 * `issued_at` with a lifetime of at most four hours, as contract 1.0.0 requires; the 0.1.0
 * schema on this branch ignores that field. Overriding only `expires_at` or only `issued_at`
 * keeps the other consistent. Pass `issued_at` from the world clock when a test advances it.
 */
export function makeApproval(overrides: ApprovalOverrides = {}): ApprovalEnvelope {
  approvalCounter += 1;
  const editionId = overrides.edition_id ?? "edition-fixture-1";
  const issuedAt =
    overrides.issued_at ??
    (overrides.expires_at
      ? new Date(Date.parse(overrides.expires_at) - APPROVAL_LIFETIME_MS).toISOString()
      : DEFAULT_ISSUED_AT);
  const approval = {
    approval_id: `appr-${approvalCounter}`,
    edition_id: editionId,
    release_epoch: 1,
    git_sha: "abc1234",
    deployment_id: "dpl-B",
    env_config_digest: sha256Hex("env-config"),
    bundle_sha256: sha256Hex(`bundle-${editionId}`),
    release_rev: 1,
    rights_rev: 1,
    receipt_id: `rcpt-${approvalCounter}`,
    proposer_id: "proposer-fixture",
    approver_id: "approver-fixture",
    pre_signed_rollback_targets: ["dpl-A"],
    nonce: `nonce-${approvalCounter}`,
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + APPROVAL_LIFETIME_MS).toISOString(),
    signature: "fixture-signature",
    ...overrides,
  };
  return approval;
}

/** A structurally valid print job with a synthetic recipient (no real person or address). */
// Synthetic artwork host for the adapter's allow-list (test process only; nothing is fetched).
process.env.PRINT_ASSET_ALLOWED_HOSTS = "cdn.example.test/print";

export function makePrintJob(overrides: Partial<PrintJob> = {}): PrintJob {
  const clientOrderId = overrides.client_order_id ?? "order-fixture-1";
  return {
    client_order_id: clientOrderId,
    edition_id: "edition-fixture-1",
    sku: PRODIGI_SKU_US_BLANK_ENVELOPE,
    fulfillment_mode: "ship_to_buyer_blank_envelope",
    copies: 1,
    artwork_url: `https://cdn.example.test/print/${clientOrderId}.pdf`,
    artwork_sha256: sha256Hex(`artwork-${clientOrderId}`),
    recipient: {
      name: "Synthetic Recipient",
      line1: "1 Example Street",
      city: "Testville",
      state: "CA",
      postal_code: "00000",
      country_code: "US",
    },
    ...overrides,
  };
}

/** Payload for an EDITION_POINTER_SET grant. */
export function pointerPayload(editionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    edition_id: editionId,
    bundle_sha256: sha256Hex(`bundle-${editionId}`),
    min_shell_version: "1.0.0",
    publication_rev: 1,
    release_epoch: 1,
    ...extra,
  };
}

/** Propose and commit a grant in one step. Returns the PROPOSE and COMMIT sequence numbers. */
export async function grant(
  ledger: TwoPhaseLedger,
  opId: string,
  opType: GrantingOpType,
  payload: Record<string, unknown>,
  epoch = 1,
): Promise<{ proposeSeq: number; commitSeq: number; witnessed: boolean }> {
  const prop = await ledger.proposeGrant({ epoch, op_id: opId, op_type: opType, payload });
  const commit = await ledger.commitGrant({ epoch, op_id: opId, ref_seq: prop.entry.seq });
  return { proposeSeq: prop.entry.seq, commitSeq: commit.entry.seq, witnessed: commit.witnessed };
}

/**
 * Retain drill evidence. When CHAOS_EVIDENCE_DIR is set (CI or staging), writes
 * <dir>/<drill>.json; otherwise it is a no-op. Evidence must never contain secrets or PII:
 * pass only counts, statuses, sequence numbers and synthetic ids.
 */
export function recordEvidence(drill: string, evidence: Record<string, unknown>): void {
  const dir = process.env.CHAOS_EVIDENCE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${drill}.json`),
    JSON.stringify({ drill, recorded_at: new Date().toISOString(), ...evidence }, null, 2) + "\n",
  );
}
