/**
 * Chaos Drill 10 (Target Architecture v2.7 §6):
 *   "Physical-device scan matrix (iPhone Camera w/ and w/o app, Safari, Chrome iOS, Pixel,
 *    Samsung, Google Lens, Instagram/Messages/WhatsApp browsers) + annual off-host DR restore
 *    onto a fresh non-Vercel static host."
 *
 * Automated here, against the REAL TwoPhaseLedger and contract schemas:
 *   - Off-host DR restore: a rich ledger history is replicated (Log A snapshot + Witness B
 *     clone) to a "fresh host" that shares nothing with the original. The original Log A, the
 *     witness, the primary DB and Vercel are destroyed or unreachable during the restore.
 *   - Credential resolution: synthetic opaque credentials in both documented URL formats
 *     (legacy /c/<code> and current /c/<design-id>/<edition-id>#v1.<kid>.<secret>) are
 *     resolved ONLY through the reconstructed credentialMappings. The resolver is never told
 *     which copy or order a card belongs to, and every mapping tuple
 *     (credential_hash, copy_id, order_id, edition_id) is compared in full.
 *   - A signed restore manifest (a test stand-in, not the published edge format) built from the
 *     restored state is verified before serving, and tampering makes verification fail.
 *   - Stale replicas: an old Log A with the current witness fails closed; the current Log A
 *     with any older witness head never expands access.
 *
 * NOT automated, and not claimed:
 *   - No physical device scanned anything. The device x card class x URL format matrix is the
 *     required test plan with the expected outcome and tested identifier per row. Every row
 *     is recorded as physical_scan: "not_run".
 *   - The restore runs on the supplied stores (in memory by default). Restoring onto a real
 *     non-Vercel static host from the real off-site replicas needs staging evidence.
 *   - The resolver and manifest code are test-local references. The production signing key,
 *     credential HMAC keys and the shell's verifier are not exercised.
 *
 * All identifiers are synthetic. Codes and secrets are generated per run with randomBytes, the
 * ledger stores only their hashes, and neither rows nor evidence contain them.
 */
import { KeyObject, createHmac, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  PlayEntitlementResponse,
  PlayEntitlementResponseSchema,
  WitnessHead,
} from "../../../src/contract/jan-v1-contract.js";
import {
  AesGcmPayloadCipher,
  ReconstructedLedgerState,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  canonicalJson,
  sha256Hex,
} from "../../../src/ledger/wal.js";
import {
  ChaosWorld,
  DrillStore,
  DrillWitness,
  ManualClock,
  PlayReason,
  StoreFactory,
  auditLedger,
  auditViolations,
  drillEvidence,
  grant,
  makeWorld,
  pointerPayload,
  resolvePlay,
  stateDigest,
} from "../support/index.js";
import { PlaintextTestCipher } from "../support/plaintext-cipher.js";
import { serialize } from "../../../src/ledger/checkpoint.js";

const DRILL = "drill-10-scan-matrix-dr-restore";

const ED = {
  generic: "edition-fixture-generic",
  personal: "edition-fixture-personal",
  legacy: "edition-fixture-legacy",
  withdrawn: "edition-fixture-withdrawn",
  reinstated: "edition-fixture-reinstated",
  late: "edition-fixture-late-withdrawn",
  never: "edition-fixture-never-published",
} as const;

/** Every card class the restore must get right: the edition its cards are printed for, and the truth. */
const CARD_CLASSES = {
  active: { editionId: ED.generic, truth: { allowed: true, reason: "active" } },
  personalized: { editionId: ED.personal, truth: { allowed: true, reason: "active" } },
  legacy: { editionId: ED.legacy, truth: { allowed: true, reason: "active" } },
  withdrawn: { editionId: ED.withdrawn, truth: { allowed: false, reason: "withdrawn_edition" } },
  withdrawn_copy: { editionId: ED.personal, truth: { allowed: false, reason: "withdrawn_copy" } },
  deleted_order: { editionId: ED.personal, truth: { allowed: false, reason: "deleted_order" } },
  reinstated: { editionId: ED.reinstated, truth: { allowed: true, reason: "active" } },
  late_withdrawn: { editionId: ED.late, truth: { allowed: false, reason: "withdrawn_edition" } },
  never_published: { editionId: ED.never, truth: { allowed: false, reason: "unavailable" } },
} as const;

type CardClass = keyof typeof CARD_CLASSES;
const URL_FORMATS = ["legacy", "current"] as const;
type UrlFormat = (typeof URL_FORMATS)[number];

const SCAN_HOST = "raptcards.com";
const STATIC_HOST = "https://static-restore.example.test";
const KID = "k1";

interface MappingTuple {
  credential_hash: string;
  copy_id: string;
  order_id: string;
  edition_id: string;
}

/** One synthetic printed card. `url` carries the credential and stays in memory. */
interface Card {
  name: string;
  cardClass: CardClass;
  format: UrlFormat;
  url: string;
  tuple: MappingTuple;
}

/** The print-vault side of the recovery kit: versioned HMAC keys by kid. */
type KidKeys = Map<string, Buffer>;

const hmacHex = (key: Buffer, secret: string) => createHmac("sha256", key).update(secret).digest("hex");

function printCards(kidKeys: KidKeys): Card[] {
  const kidKey = kidKeys.get(KID);
  if (!kidKey) throw new Error("no HMAC key for the current kid");
  const cards: Card[] = [];
  for (const cardClass of Object.keys(CARD_CLASSES) as CardClass[]) {
    const editionId = CARD_CLASSES[cardClass].editionId;
    for (const format of URL_FORMATS) {
      const credential = randomBytes(16).toString("base64url"); // 128-bit, never stored
      const url =
        format === "legacy"
          ? `https://${SCAN_HOST}/c/${credential}`
          : `https://${SCAN_HOST}/c/design-${editionId}/${editionId}#v1.${KID}.${credential}`;
      cards.push({
        name: `${cardClass}/${format}`,
        cardClass,
        format,
        url,
        tuple: {
          credential_hash: format === "legacy" ? sha256Hex(credential) : hmacHex(kidKey, credential),
          copy_id: `copy-fixture-${cardClass}-${format}`,
          order_id: `order-fixture-${cardClass}-${format}`,
          edition_id: editionId,
        },
      });
    }
  }
  return cards;
}

type ParsedScan =
  | { format: "legacy"; code: string }
  | { format: "current"; designId: string; editionId: string; kid: string; secret: string };

function parseScanUrl(url: string): ParsedScan | null {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== SCAN_HOST || u.search !== "") return null;
  const legacy = /^\/c\/([A-Za-z0-9_-]+)$/.exec(u.pathname);
  if (legacy) return u.hash === "" ? { format: "legacy", code: legacy[1] ?? "" } : null;
  const path = /^\/c\/([A-Za-z0-9-]+)\/([A-Za-z0-9-]+)$/.exec(u.pathname);
  const fragment = /^#v1\.([A-Za-z0-9-]+)\.([A-Za-z0-9_-]{22})$/.exec(u.hash);
  if (!path || !fragment) return null;
  return {
    format: "current",
    designId: path[1] ?? "",
    editionId: path[2] ?? "",
    kid: fragment[1] ?? "",
    secret: fragment[2] ?? "",
  };
}

interface Resolution {
  play: { allowed: boolean; reason: PlayReason };
  /** The mapping the reconstructed ledger holds for this credential, if any. */
  tuple: MappingTuple | null;
}

/**
 * Resolve a scanned URL using only the reconstructed state and the kid keys. Copy, order and
 * edition all come from credentialMappings.
 */
function resolveScan(state: ReconstructedLedgerState, kidKeys: KidKeys, url: string): Resolution {
  const unknown: Resolution = { play: { allowed: false, reason: "unavailable" }, tuple: null };
  const parsed = parseScanUrl(url);
  if (!parsed) return unknown;
  let hash: string;
  if (parsed.format === "legacy") {
    hash = sha256Hex(parsed.code);
  } else {
    const key = kidKeys.get(parsed.kid);
    if (!key) return unknown;
    hash = hmacHex(key, parsed.secret);
  }
  const mapping = state.credentialMappings.get(hash);
  if (!mapping) return unknown;
  const tuple: MappingTuple = {
    credential_hash: String(mapping.credential_hash),
    copy_id: String(mapping.copy_id),
    order_id: String(mapping.order_id),
    edition_id: String(mapping.edition_id),
  };
  if (
    parsed.format === "current" &&
    (parsed.editionId !== tuple.edition_id || parsed.designId !== `design-${tuple.edition_id}`)
  ) {
    return unknown;
  }
  const play = resolvePlay(state, { editionId: tuple.edition_id, copyId: tuple.copy_id, orderId: tuple.order_id });
  return { play, tuple };
}

interface History {
  w: ChaosWorld;
  cards: Card[];
  kidKeys: KidKeys;
  /** Log A as replicated just before the final withdrawal. */
  staleLogA: Map<string, string>;
  /** Witness head at that same moment. */
  staleWitness: DrillWitness;
  checkpointSeq: number;
}

type Plays = Record<string, { allowed: boolean; reason: string }>;

function resolveAll(state: ReconstructedLedgerState, h: History): Plays {
  return Object.fromEntries(h.cards.map((c) => [c.name, resolveScan(state, h.kidKeys, c.url).play]));
}

const expectedTruth = (h: History): Plays =>
  Object.fromEntries(h.cards.map((c) => [c.name, { ...CARD_CLASSES[c.cardClass].truth }]));

/** The reconstructed mappings are exactly the printed ones, and each card resolves to its own. */
function expectExactMappings(state: ReconstructedLedgerState, h: History): void {
  expect(Object.fromEntries(state.credentialMappings)).toEqual(
    Object.fromEntries(h.cards.map((c) => [c.tuple.credential_hash, c.tuple])),
  );
  for (const c of h.cards) expect(resolveScan(state, h.kidKeys, c.url).tuple, c.name).toEqual(c.tuple);
}

/** Take the original plane away: Log A bucket gone, witness unreachable, primary DB destroyed. */
async function destroyOriginalPlane(w: ChaosWorld): Promise<void> {
  await w.logA.destroyPrefix("");
  w.witness.unavailable = true;
  w.primary.destroy();
}

// ---------------------------------------------------------------------------------------------
// Signed restore manifest: a TEST STAND-IN, not the publisher's wire format. The published edge
// manifest is a signed head plus content-addressed shards (ES256), owned by rapt-private, and is
// not exercised here. The flat RestoreManifest record in the contract is deliberately unused.
// The signing key is a throwaway ed25519 pair generated by the test.
// ---------------------------------------------------------------------------------------------

const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const RestoreManifestSchema = z.object({
  manifest_version: z.literal(1),
  ledger_seq: z.number().int().nonnegative(),
  release_epoch: z.number().int().nonnegative(),
  generated_at: z.string().datetime(),
  editions: z.record(
    z.string(),
    z.object({
      edition_id: z.string().min(1),
      design_id: z.string().min(1),
      bundle_sha256: Digest,
      bundle_url: z.string().url(),
      min_shell_version: z.string().min(1),
      generic_public: z.boolean(),
      status: z.enum(["active", "withdrawn"]),
      publication_rev: z.number().int().nonnegative(),
      release_epoch: z.number().int().nonnegative(),
      updated_at: z.string().datetime(),
    }),
  ),
  tombstoned_editions: z.array(z.string().min(1)),
  tombstoned_bundles: z.array(Digest),
  signature_kid: z.string().min(1),
  signature_hex: z.string().min(32),
});
type RestoreManifest = z.infer<typeof RestoreManifestSchema>;

const PERSONALIZED_EDITIONS = new Set<string>([ED.personal]);
const MANIFEST_KID = "test-manifest-key";

function manifestSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKeys: new Map<string, KeyObject>([[MANIFEST_KID, publicKey]]) };
}

function buildRestoreManifest(state: ReconstructedLedgerState, generatedAt: Date, privateKey: KeyObject): RestoreManifest {
  const editions: RestoreManifest["editions"] = {};
  for (const e of state.editions.values()) {
    editions[e.edition_id] = {
      edition_id: e.edition_id,
      design_id: `design-${e.edition_id}`,
      bundle_sha256: e.bundle_sha256,
      bundle_url: `${STATIC_HOST}/bundles/${e.bundle_sha256}.json`,
      min_shell_version: e.min_shell_version,
      generic_public: !PERSONALIZED_EDITIONS.has(e.edition_id),
      status: state.withdrawnEditions.has(e.edition_id) ? "withdrawn" : "active",
      publication_rev: e.publication_rev,
      release_epoch: e.release_epoch,
      updated_at: generatedAt.toISOString(),
    };
  }
  const tombstoned = [...state.withdrawnEditions].sort();
  const liveBundles = new Set(Object.values(editions).filter((e) => e.status === "active").map((e) => e.bundle_sha256));
  const unsigned = {
    manifest_version: 1 as const,
    ledger_seq: state.witnessedSeq,
    release_epoch: state.epoch,
    generated_at: generatedAt.toISOString(),
    editions,
    tombstoned_editions: tombstoned,
    tombstoned_bundles: tombstoned
      .map((id) => state.editions.get(id)?.bundle_sha256)
      .filter((sha): sha is string => typeof sha === "string" && !liveBundles.has(sha))
      .sort(),
  };
  return {
    ...unsigned,
    signature_kid: MANIFEST_KID,
    signature_hex: sign(null, Buffer.from(canonicalJson(unsigned)), privateKey).toString("hex"),
  };
}

function verifyManifest(manifest: RestoreManifest, publicKeys: Map<string, KeyObject>): boolean {
  const { signature_kid, signature_hex, ...unsigned } = manifest;
  const key = publicKeys.get(signature_kid);
  return !!key && verify(null, Buffer.from(canonicalJson(unsigned)), key, Buffer.from(signature_hex, "hex"));
}

/**
 * Edition-level scan served from a verified manifest and the archived code-hash -> edition
 * table (legacy cards only). A pure function: it can call nothing.
 */
function serveScanFromManifest(
  manifest: RestoreManifest,
  publicKeys: Map<string, KeyObject>,
  legacyEditions: Map<string, string>,
  url: string,
): PlayEntitlementResponse {
  const unavailable = { allowed: false, reason: "unavailable" } as const;
  if (!verifyManifest(manifest, publicKeys)) return unavailable;
  const parsed = parseScanUrl(url);
  if (!parsed) return unavailable;
  const editionId = parsed.format === "current" ? parsed.editionId : legacyEditions.get(sha256Hex(parsed.code));
  if (!editionId) return unavailable;
  if (manifest.tombstoned_editions.includes(editionId)) {
    return { allowed: false, reason: "withdrawn_edition", edition_id: editionId };
  }
  const pointer = manifest.editions[editionId];
  if (!pointer || pointer.status !== "active" || manifest.tombstoned_bundles.includes(pointer.bundle_sha256)) {
    return unavailable;
  }
  return { allowed: true, reason: "active", edition_id: pointer.edition_id, bundle_url: pointer.bundle_url };
}

// ---------------------------------------------------------------------------------------------
// Physical scan matrix: the required plan, as data.
// ---------------------------------------------------------------------------------------------

const DEVICE_CLASSES = [
  { id: "iphone-camera-with-app", label: "iPhone Camera, Rapt app installed" },
  { id: "iphone-camera-without-app", label: "iPhone Camera, no app installed" },
  { id: "ios-safari", label: "Safari on iOS" },
  { id: "ios-chrome", label: "Chrome on iOS" },
  { id: "android-pixel", label: "Google Pixel camera and Chrome" },
  { id: "android-samsung", label: "Samsung camera and Samsung Internet" },
  { id: "google-lens", label: "Google Lens" },
  { id: "instagram-in-app-browser", label: "Instagram in-app browser" },
  { id: "messages-link", label: "Messages link preview and open" },
  { id: "whatsapp-in-app-browser", label: "WhatsApp in-app browser" },
] as const;

const MATRIX_CARD_CLASSES = ["active", "personalized", "legacy", "withdrawn", "withdrawn_copy", "deleted_order"] as const;

interface MatrixRow {
  device: string;
  card_class: string;
  url_format: UrlFormat;
  /** Identifies the tested synthetic card. It is a hash, never the code or secret. */
  credential_hash: string;
  expected_allowed: boolean;
  expected_reason: string;
  physical_scan: "not_run";
}

function buildScanMatrix(state: ReconstructedLedgerState, h: History): MatrixRow[] {
  const rows: MatrixRow[] = [];
  for (const device of DEVICE_CLASSES) {
    for (const cardClass of MATRIX_CARD_CLASSES) {
      for (const format of URL_FORMATS) {
        const card = h.cards.find((c) => c.cardClass === cardClass && c.format === format);
        if (!card) throw new Error(`no fixture for ${cardClass}/${format}`);
        const { play, tuple } = resolveScan(state, h.kidKeys, card.url);
        if (!tuple) throw new Error(`no mapping for ${card.name}`);
        // The public response has no "deleted_order": a deleted order must look merely unavailable.
        const expected = PlayEntitlementResponseSchema.parse({
          allowed: play.allowed,
          reason: play.reason === "deleted_order" ? "unavailable" : play.reason,
        });
        rows.push({
          device: device.id,
          card_class: cardClass,
          url_format: format,
          credential_hash: tuple.credential_hash,
          expected_allowed: expected.allowed,
          expected_reason: expected.reason,
          physical_scan: "not_run",
        });
      }
    }
  }
  return rows;
}

const EXTERNAL_EVIDENCE = [
  "a person scans every matrix row on the physical device class and records the observed outcome",
  "restore from the real off-site Log A replica and Witness B onto a fresh non-Vercel static host",
  "restore with the production payload cipher key and credential HMAC keys held off-host",
  "the restored host serves the published edge manifest (signed head and shards) and the shell verifies it",
  "measured replica lag (RPO) for Log A against the Witness B head",
];

const KNOWN_LIMITS = [
  "a point-in-time replica restored together with a witness head of the same age is self-consistent and serves cards withdrawn later; the control is restoring against the current Witness B head",
  "a withdrawal written while Witness B was down, and not yet replicated, is invisible to a restore from that replica",
  "the restore manifest here is edition-level only and is not the published edge format, so it proves nothing about the publisher or about copy-level and order-level enforcement",
];

export function defineDrill10(stores: StoreFactory): void {
  const evidence: Record<string, unknown> = {};
  let matrixForEvidence: MatrixRow[] = [];
  drillEvidence(
    DRILL,
    () => ({ automated: evidence, scan_matrix_plan: matrixForEvidence, known_limits: KNOWN_LIMITS }),
    EXTERNAL_EVIDENCE,
  );

  /**
   * A ledger history with every card class in both URL formats: generic, personalised, legacy
   * (published in epoch 1 on an old shell, never republished), withdrawn edition, withdrawn
   * copy, deleted order, an aborted reinstatement, a committed reinstatement, a baseline
   * checkpoint in the middle, an epoch increment, and a final withdrawal after the "stale"
   * capture point. Credentials are mapped both before and after the checkpoint.
   */
  async function buildHistory(options: { cipherKey?: Buffer } = {}): Promise<History> {
    const w = makeWorld({
      stores,
      cipher: options.cipherKey ? new AesGcmPayloadCipher(options.cipherKey, "staging") : undefined,
    });
    const ledger = w.ledger;
    const kidKeys: KidKeys = new Map([[KID, randomBytes(32)]]);
    const cards = printCards(kidKeys);
    const restrict = (
      epoch: number,
      opId: string,
      opType: "WITHDRAW_EDITION" | "WITHDRAW_COPY" | "DELETE_ORDER" | "EPOCH_INCREMENT",
      payload: Record<string, unknown>,
    ) => ledger.recordRestriction({ epoch, op_id: opId, op_type: opType, payload });
    const mapCards = async (format: UrlFormat) => {
      for (const c of cards.filter((x) => x.format === format)) {
        await grant(ledger, `map-${c.name}`, "CREDENTIAL_MAPPED", { ...c.tuple });
      }
    };
    const ofClass = (cardClass: CardClass) => cards.filter((c) => c.cardClass === cardClass);

    await grant(ledger, "publish-legacy", "EDITION_POINTER_SET", pointerPayload(ED.legacy, { min_shell_version: "0.9.0" }));
    await grant(ledger, "publish-withdrawn", "EDITION_POINTER_SET", pointerPayload(ED.withdrawn));
    await grant(ledger, "publish-generic", "EDITION_POINTER_SET", pointerPayload(ED.generic));
    await grant(ledger, "publish-personal", "EDITION_POINTER_SET", pointerPayload(ED.personal));
    await grant(ledger, "mint-batch-1", "BATCH_MINTED", { batch_id: "batch-fixture-1", edition_id: ED.personal, size: 6 });
    await mapCards("legacy");
    await grant(ledger, "publish-reinstated", "EDITION_POINTER_SET", pointerPayload(ED.reinstated));
    await restrict(1, "withdraw-edition", "WITHDRAW_EDITION", { edition_id: ED.withdrawn });
    await restrict(1, "withdraw-reinstated", "WITHDRAW_EDITION", { edition_id: ED.reinstated });

    const checkpoint = await ledger.writeBaselineCheckpoint(1, "checkpoint-mid-history");

    await mapCards("current");
    for (const c of ofClass("withdrawn_copy")) {
      await restrict(1, `withdraw-${c.tuple.copy_id}`, "WITHDRAW_COPY", { copy_id: c.tuple.copy_id });
    }
    for (const c of ofClass("deleted_order")) {
      await restrict(1, `delete-${c.tuple.order_id}`, "DELETE_ORDER", { order_id: c.tuple.order_id });
    }
    const abortedReinstate = await ledger.proposeGrant({
      epoch: 1,
      op_id: "reinstate-withdrawn-aborted",
      op_type: "REINSTATE_EDITION",
      payload: { edition_id: ED.withdrawn },
    });
    await ledger.abortGrant({ epoch: 1, op_id: "reinstate-withdrawn-aborted", ref_seq: abortedReinstate.entry.seq });
    await grant(ledger, "reinstate-committed", "REINSTATE_EDITION", { edition_id: ED.reinstated });
    await restrict(2, "epoch-2", "EPOCH_INCREMENT", { new_epoch: 2 });
    await grant(ledger, "republish-generic", "EDITION_POINTER_SET", pointerPayload(ED.generic, { publication_rev: 2, release_epoch: 2 }), 2);
    await grant(ledger, "publish-late", "EDITION_POINTER_SET", pointerPayload(ED.late, { release_epoch: 2 }), 2);

    const staleLogA = await w.logA.snapshot();
    const staleWitness = await w.witness.clone();

    await restrict(2, "withdraw-late", "WITHDRAW_EDITION", { edition_id: ED.late });
    return { w, cards, kidKeys, staleLogA, staleWitness, checkpointSeq: checkpoint.seq };
  }

  /** A recovery host: its own ledger handle holding the recovery kit's payload cipher. */
  const host = (h: History, store: DrillStore, witness: DrillWitness) =>
    new TwoPhaseLedger(store, witness, { now: new ManualClock().now, cipher: h.w.cipher });

  async function restoredState() {
    const h = await buildHistory();
    const store = stores.restore(await h.w.logA.snapshot());
    const witness = await h.w.witness.clone();
    await destroyOriginalPlane(h.w);
    const state = await host(h, store, witness).reconstruct();
    return { h, state, store };
  }

  describe("Drill 10: off-host DR restore onto a fresh host", () => {
    it("the original history resolves every printed card as designed (truth baseline)", async () => {
      const h = await buildHistory();
      const truth = await h.w.ledger.reconstruct();
      expect(resolveAll(truth, h)).toEqual(expectedTruth(h));
      expectExactMappings(truth, h);
      expect(truth.epoch).toBe(2);
      expect(truth.logASeq).toBeGreaterThan(h.checkpointSeq + 8); // the checkpoint really is mid-history
      expect(truth.editions.get(ED.legacy)?.min_shell_version).toBe("0.9.0");
      expect(truth.editions.get(ED.legacy)?.release_epoch).toBe(1);
      expect(truth.editions.get(ED.generic)?.publication_rev).toBe(2);
      expect(truth.batches.has("batch-fixture-1")).toBe(true);
      expect(auditViolations(await auditLedger(h.w.logA, await h.w.witness.peekHead()))).toEqual([]);
    });

    // A restore that replayed from genesis would give the same answers as one that used the
    // checkpoint, so this checkpoint differs from the log in two ways only a hydrated restore shows.
    it("the restore starts at the latest checkpoint: covered entries are not replayed, later ones are", async () => {
      const h = await buildHistory();
      const { w } = h;
      const current = await w.ledger.reconstruct();
      const snapshot = serialize(current);
      const omitted = snapshot.editions.find((e) => e.edition_id === ED.personal)!;
      snapshot.editions = [
        ...snapshot.editions.filter((e) => e !== omitted),
        { ...omitted, edition_id: "edition-checkpoint-marker" },
      ];
      const prop = await w.ledger.proposeGrant({
        epoch: current.epoch,
        op_id: "checkpoint-marker",
        op_type: "BASELINE_CHECKPOINT",
        payload: snapshot as unknown as Record<string, unknown>,
      });
      const commit = await w.ledger.commitGrant({ epoch: current.epoch, op_id: "checkpoint-marker", ref_seq: prop.entry.seq });
      expect(commit.witnessed).toBe(true);
      await w.ledger.recordRestriction({
        epoch: current.epoch,
        op_id: "delete-after-checkpoint",
        op_type: "DELETE_ORDER",
        payload: { order_id: "order-after-checkpoint" },
      });

      const restoredLogA = stores.restore(await w.logA.snapshot());
      const restoredWitness = await w.witness.clone();
      await destroyOriginalPlane(w);
      const restored = await host(h, restoredLogA, restoredWitness).reconstruct();

      expect(restored.editions.has("edition-checkpoint-marker"), "the snapshot was hydrated").toBe(true);
      expect(restored.editions.has(ED.personal), "covered entries were not replayed").toBe(false);
      expect(restored.deletedOrders.has("order-after-checkpoint"), "later entries were replayed").toBe(true);
    });

    it("restores identical state with the original plane destroyed and zero external calls", async () => {
      const h = await buildHistory();
      const { w } = h;
      const truth = await w.ledger.reconstruct();
      const truthDigest = stateDigest(truth);

      // Replicate, then take the whole original plane away before restoring.
      const restoredLogA = stores.restore(await w.logA.snapshot());
      const restoredWitness = await w.witness.clone();
      await destroyOriginalPlane(w);
      await expect(w.ledger.reconstruct()).rejects.toThrow(/Witness B (unavailable|unreachable)/);

      // A brand-new ledger: its own clock, no primary hook, only the replicas and the kit.
      const freshHost = host(h, restoredLogA, restoredWitness);
      const restored = await freshHost.reconstruct();

      expect(stateDigest(restored)).toBe(truthDigest);
      expect(resolveAll(restored, h)).toEqual(expectedTruth(h));
      expectExactMappings(restored, h);
      expect(restored.witnessedSeq).toBe(truth.witnessedSeq);
      expect(restored.logASeq).toBe(truth.logASeq);
      expect(restored.pendingLogACommits.size).toBe(0);
      expect(restored.orphanedDecisions.size).toBe(0);
      expect(auditViolations(await auditLedger(restoredLogA, await restoredWitness.peekHead()))).toEqual([]);

      // The restore only read the replica, and nothing reached Vercel or the primary DB.
      expect(restoredLogA.opCounts.putIfAbsent + restoredLogA.opCounts.putIfMatch + restoredLogA.opCounts.deleteIfMatch).toBe(0);
      expect(w.vercel.calls).toEqual([]);
      expect(w.primary.alive).toBe(false);
      expect(w.primary.trace.at(-1)).toBe("destroy");
      expect(await w.logA.keys()).toEqual([]);

      // The restored host is a working ledger: it can keep restricting and granting.
      const withdrawn = await freshHost.recordRestriction({
        epoch: 2,
        op_id: "post-restore-withdraw",
        op_type: "WITHDRAW_EDITION",
        payload: { edition_id: ED.legacy },
      });
      expect(withdrawn.witnessed).toBe(true);
      await grant(freshHost, "post-restore-publish", "EDITION_POINTER_SET", pointerPayload("edition-fixture-post-restore", { release_epoch: 2 }), 2);
      const after = await freshHost.reconstruct();
      expect(resolvePlay(after, { editionId: ED.legacy })).toEqual({ allowed: false, reason: "withdrawn_edition" });
      expect(resolvePlay(after, { editionId: "edition-fixture-post-restore" }).allowed).toBe(true);
      expect(auditViolations(await auditLedger(restoredLogA, await restoredWitness.peekHead()))).toEqual([]);

      evidence.restore = {
        log_a_objects: (await restoredLogA.keys()).length,
        ledger_seq: restored.logASeq,
        witnessed_seq: restored.witnessedSeq,
        epoch: restored.epoch,
        credential_mappings_compared: h.cards.length,
        vercel_calls: w.vercel.calls.length,
      };
    });

    it("an unknown, altered or misplaced credential resolves to nothing", async () => {
      const { h, state } = await restoredState();
      const current = h.cards.find((c) => c.name === "active/current");
      const legacy = h.cards.find((c) => c.name === "active/legacy");
      if (!current || !legacy) throw new Error("missing fixtures");
      const [path = "", fragment = ""] = current.url.split("#");
      const [version, kid, secret = ""] = fragment.split(".");
      const bad = {
        "wrong secret": `${path}#${version}.${kid}.${randomBytes(16).toString("base64url")}`,
        "unknown kid": `${path}#${version}.k9.${secret}`,
        "secret on another edition": `https://${SCAN_HOST}/c/design-${ED.legacy}/${ED.legacy}#${fragment}`,
        "secret on another design": `https://${SCAN_HOST}/c/design-other/${ED.generic}#${fragment}`,
        "secret in the query": `${path}?k=${secret}`,
        "no secret": path,
        "current secret used as a legacy code": `https://${SCAN_HOST}/c/${secret}`,
        "unknown legacy code": `https://${SCAN_HOST}/c/${randomBytes(16).toString("base64url")}`,
        "wrong host": legacy.url.replace(SCAN_HOST, "evil.example.test"),
        "plain http": legacy.url.replace("https:", "http:"),
      };
      for (const [name, url] of Object.entries(bad)) {
        expect(resolveScan(state, h.kidKeys, url), name).toEqual({
          play: { allowed: false, reason: "unavailable" },
          tuple: null,
        });
      }
      // Control: the unaltered cards resolve.
      for (const card of [current, legacy]) {
        expect(resolveScan(state, h.kidKeys, card.url).play.allowed, card.name).toBe(true);
      }
    });

    it("restores an encrypted ledger only with the payload key; without it the restore fails closed", async () => {
      const key = randomBytes(32);
      const h = await buildHistory({ cipherKey: key });
      const snapshot = await h.w.logA.snapshot();
      const witness = await h.w.witness.clone();
      // Payload blobs at rest are ciphertext envelopes, not readable pointers or mappings.
      const blobs = [...snapshot].filter(([k]) => k.startsWith("payloads/"));
      expect(blobs.length).toBeGreaterThan(5);
      for (const [, body] of blobs) expect(body).not.toContain("edition-fixture");
      await destroyOriginalPlane(h.w);

      const restoreWith = async (cipher: AesGcmPayloadCipher | PlaintextTestCipher) =>
        new TwoPhaseLedger(stores.restore(snapshot), await witness.clone(), { cipher }).reconstruct();

      expect(resolveAll(await restoreWith(new AesGcmPayloadCipher(key, "staging")), h)).toEqual(expectedTruth(h));
      await expect(restoreWith(new AesGcmPayloadCipher(randomBytes(32), "staging"))).rejects.toThrow("Payload authentication failed");
      // A host with no key at all must not come back serving anything.
      const outcome = await restoreWith(new PlaintextTestCipher()).then(
        (state) => resolveAll(state, h),
        () => "failed_closed" as const,
      );
      if (outcome !== "failed_closed") {
        expect(Object.values(outcome).filter((p) => p.allowed)).toEqual([]);
      }
    });

    it("a damaged replica fails closed instead of serving a partial ledger", async () => {
      const h = await buildHistory();
      const snapshot = await h.w.logA.snapshot();
      const logKeys = [...snapshot.keys()].filter((k) => k.startsWith("log/seq-")).sort();
      const payloadKeys = [...snapshot.keys()].filter((k) => k.startsWith("payloads/")).sort();
      const decisionKeys = [...snapshot.keys()].filter((k) => k.startsWith("decisions/")).sort();
      const damage: Array<[string, (s: DrillStore) => Promise<unknown>]> = [
        ["missing middle log entry", (s) => s.destroy(logKeys[Math.floor(logKeys.length / 2)] ?? "")],
        ["missing last log entry", (s) => s.destroy(logKeys.at(-1) ?? "")],
        ["missing payload blob", (s) => s.destroy(payloadKeys[0] ?? "")],
        ["missing decision", (s) => s.destroy(decisionKeys[0] ?? "")],
        ["tampered payload blob", (s) => s.tamper(payloadKeys[0] ?? "", JSON.stringify(pointerPayload(ED.withdrawn)))],
        [
          "tampered log entry",
          async (s) => {
            const key = logKeys[2] ?? "";
            await s.tamper(key, ((await s.peek(key))?.body ?? "").replace(/"epoch":1/, '"epoch":0'));
          },
        ],
      ];
      for (const [name, apply] of damage) {
        const store = stores.restore(snapshot);
        await apply(store);
        const ledger = host(h, store, await h.w.witness.clone());
        await expect(ledger.reconstruct(), name).rejects.toBeInstanceOf(RecoveryFailClosedError);
      }
    });
  });

  describe("Drill 10: stale replicas", () => {
    it("a stale Log A replica with the current Witness B fails closed, so the withdrawn card is not served", async () => {
      const h = await buildHistory();
      const currentWitness = await h.w.witness.clone();
      await destroyOriginalPlane(h.w);
      const ledger = host(h, stores.restore(h.staleLogA), currentWitness);
      await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
      await expect(ledger.reconstruct()).rejects.toThrow(/truncated behind Witness B/);
    });

    it("the current Log A with any older Witness B head never expands access relative to the truth", async () => {
      const h = await buildHistory();
      const truthPlays = resolveAll(await h.w.ledger.reconstruct(), h);
      const snapshot = await h.w.logA.snapshot();
      const heads: Array<WitnessHead | null> = [null, ...h.w.witness.history];
      expect(heads.length).toBeGreaterThan(20);
      await destroyOriginalPlane(h.w);

      let restoredOk = 0;
      let moreRestrictive = 0;
      for (const head of heads) {
        const witness = stores.witness();
        await witness.forceHead(head ? { ...head } : null);
        const state = await host(h, stores.restore(snapshot), witness)
          .reconstruct()
          .catch(() => null);
        if (!state) continue; // failing closed is always acceptable
        restoredOk += 1;
        const plays = resolveAll(state, h);
        for (const [card, play] of Object.entries(plays)) {
          // Safe direction: stale may deny what the truth allows, never allow what the truth denies.
          if (play.allowed) {
            expect(truthPlays[card]?.allowed, `witness seq ${head?.seq ?? 0}: ${card}`).toBe(true);
          } else if (truthPlays[card]?.allowed) {
            moreRestrictive += 1;
          }
        }
        // Every restriction in Log A applies whether or not the witness has seen it.
        for (const format of URL_FORMATS) {
          for (const cardClass of ["late_withdrawn", "withdrawn", "withdrawn_copy", "deleted_order"]) {
            expect(plays[`${cardClass}/${format}`]?.allowed, `witness seq ${head?.seq ?? 0}: ${cardClass}`).toBe(false);
          }
        }
      }
      expect(restoredOk).toBeGreaterThan(20);
      expect(moreRestrictive).toBeGreaterThan(0); // stale witnesses really were stale
      evidence.stale_witness = { witness_heads_tried: heads.length, restored: restoredOk, expansions: 0 };
    }, 60_000);

    // KNOWN LIMIT, documented rather than hidden. The two tests below characterise what no ledger
    // design can prevent: a replica that is internally consistent but old. They assert the current
    // behaviour so the limit stays visible; the control is operational (restore against the
    // current Witness B head, which the test above shows fails closed, and monitor replica lag).
    it("known limit: a stale Log A with an equally stale Witness B is self-consistent and serves the later-withdrawn card", async () => {
      const h = await buildHistory();
      const truth = await h.w.ledger.reconstruct();
      expect(resolvePlay(truth, { editionId: ED.late }).allowed).toBe(false);
      const stale = await host(h, stores.restore(h.staleLogA), h.staleWitness).reconstruct();
      expect(resolvePlay(stale, { editionId: ED.late })).toEqual({ allowed: true, reason: "active" });
      // Everything withdrawn before the capture point is still withdrawn.
      expect(resolvePlay(stale, { editionId: ED.withdrawn }).allowed).toBe(false);
      expect(stale.logASeq).toBe(truth.logASeq - 1);
    });

    it("known limit: a withdrawal made while Witness B was down is invisible to a replica taken before it", async () => {
      const w = makeWorld({ stores });
      const replica = async () =>
        new TwoPhaseLedger(stores.restore(replicaBefore), await w.witness.clone(), { cipher: w.cipher });
      await grant(w.ledger, "publish-generic", "EDITION_POINTER_SET", pointerPayload(ED.generic));
      const replicaBefore = await w.logA.snapshot();
      w.witness.unavailable = true;
      const res = await w.ledger.recordRestriction({
        epoch: 1,
        op_id: "withdraw-unwitnessed",
        op_type: "WITHDRAW_EDITION",
        payload: { edition_id: ED.generic },
      });
      expect(res.witnessed).toBe(false);
      w.witness.unavailable = false;
      // On the original plane the unwitnessed withdrawal restricts...
      expect(resolvePlay(await w.ledger.reconstruct(), { editionId: ED.generic }).allowed).toBe(false);
      // ...but a restore from the older replica has no way to know it existed.
      expect(resolvePlay(await (await replica()).reconstruct(), { editionId: ED.generic }).allowed).toBe(true);
      // Once the withdrawal is witnessed, the same old replica fails closed.
      await w.ledger.witnessEntry(res.entry);
      await expect((await replica()).reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    });
  });

  describe("Drill 10: restored host serves scans from a signed restore manifest", () => {
    const AT = new Date("2027-01-05T12:00:00.000Z");
    const legacyEditionsOf = (state: ReconstructedLedgerState) =>
      new Map([...state.credentialMappings].map(([hash, m]) => [hash, String(m.edition_id)]));

    it("the manifest built from restored state is schema-valid, signed and tombstones every withdrawn edition", async () => {
      const { state } = await restoredState();
      const signer = manifestSigner();
      const manifest = RestoreManifestSchema.parse(buildRestoreManifest(state, AT, signer.privateKey));
      expect(verifyManifest(manifest, signer.publicKeys)).toBe(true);

      expect(manifest.ledger_seq).toBe(state.witnessedSeq);
      expect(manifest.release_epoch).toBe(2);
      expect([...manifest.tombstoned_editions].sort()).toEqual([...state.withdrawnEditions].sort());
      expect(manifest.tombstoned_editions).toEqual(expect.arrayContaining([ED.withdrawn, ED.late]));
      expect(manifest.tombstoned_editions).not.toContain(ED.reinstated);
      for (const id of manifest.tombstoned_editions) {
        expect(manifest.editions[id]?.status, id).not.toBe("active");
      }
      for (const [id, pointer] of Object.entries(manifest.editions)) {
        expect(pointer.edition_id).toBe(id);
        if (pointer.status === "active") {
          expect(manifest.tombstoned_editions).not.toContain(id);
          expect(manifest.tombstoned_bundles).not.toContain(pointer.bundle_sha256);
          expect(resolvePlay(state, { editionId: id }).allowed, id).toBe(true);
        }
      }
      expect(manifest.editions[ED.legacy]?.min_shell_version).toBe("0.9.0");
      expect(manifest.editions[ED.personal]?.generic_public).toBe(false);
      expect(manifest.editions[ED.never]).toBeUndefined();
      // The schema rejects a manifest with a malformed tombstone or a missing signature.
      expect(RestoreManifestSchema.safeParse({ ...manifest, tombstoned_bundles: ["not-a-digest"] }).success).toBe(false);
      expect(RestoreManifestSchema.safeParse({ ...manifest, signature_hex: "" }).success).toBe(false);
    });

    it("a tampered manifest or an untrusted key fails verification and serves nothing", async () => {
      const { h, state } = await restoredState();
      const signer = manifestSigner();
      const manifest = RestoreManifestSchema.parse(buildRestoreManifest(state, AT, signer.privateKey));
      const card = h.cards.find((c) => c.name === "active/current");
      const withdrawnPointer = manifest.editions[ED.withdrawn];
      const activePointer = manifest.editions[ED.generic];
      if (!card || !withdrawnPointer || !activePointer) throw new Error("missing fixtures");
      const flipped = (manifest.signature_hex.startsWith("0") ? "1" : "0") + manifest.signature_hex.slice(1);
      const tampered: Record<string, RestoreManifest> = {
        "tombstone removed": { ...manifest, tombstoned_editions: [], tombstoned_bundles: [] },
        "withdrawn edition reactivated": {
          ...manifest,
          editions: { ...manifest.editions, [ED.withdrawn]: { ...withdrawnPointer, status: "active" } },
        },
        "bundle url swapped": {
          ...manifest,
          editions: {
            ...manifest.editions,
            [ED.generic]: { ...activePointer, bundle_url: "https://evil.example.test/bundle.json" },
          },
        },
        "ledger position changed": { ...manifest, ledger_seq: manifest.ledger_seq + 1 },
        "signature altered": { ...manifest, signature_hex: flipped },
        "unknown kid": { ...manifest, signature_kid: "test-other-key" },
        "signed by another key": buildRestoreManifest(state, AT, manifestSigner().privateKey),
      };
      for (const [name, bad] of Object.entries(tampered)) {
        expect(RestoreManifestSchema.safeParse(bad).success, `${name}: schema-valid`).toBe(true);
        expect(verifyManifest(bad, signer.publicKeys), name).toBe(false);
        expect(serveScanFromManifest(bad, signer.publicKeys, legacyEditionsOf(state), card.url), name).toEqual({
          allowed: false,
          reason: "unavailable",
        });
      }
      // Control: the untouched manifest serves the same card.
      expect(serveScanFromManifest(manifest, signer.publicKeys, legacyEditionsOf(state), card.url).allowed).toBe(true);
    });

    it("serves both URL formats of every card at edition level, with zero calls to Plane C, Vercel or the primary DB", async () => {
      const { h, state, store } = await restoredState();
      const signer = manifestSigner();
      const manifest = RestoreManifestSchema.parse(buildRestoreManifest(state, AT, signer.privateKey));
      const legacyEditions = legacyEditionsOf(state);
      const opsBefore = { ...store.opCounts };
      const primaryTraceBefore = h.w.primary.trace.length;

      let served = 0;
      for (const card of h.cards) {
        const expected = resolvePlay(state, { editionId: card.tuple.edition_id });
        const res = PlayEntitlementResponseSchema.parse(
          serveScanFromManifest(manifest, signer.publicKeys, legacyEditions, card.url),
        );
        expect(res.allowed, card.name).toBe(expected.allowed);
        expect(res.reason, card.name).toBe(expected.reason);
        if (res.allowed) expect(res.bundle_url?.startsWith(STATIC_HOST)).toBe(true);
        else expect(res.bundle_url).toBeUndefined();
        served += 1;
      }
      expect(served).toBe(Object.keys(CARD_CLASSES).length * URL_FORMATS.length);

      expect(store.opCounts).toEqual(opsBefore); // the ledger replica was not consulted per scan
      expect(h.w.vercel.calls).toEqual([]);
      expect(h.w.primary.trace.length).toBe(primaryTraceBefore);
      expect(h.w.primary.alive).toBe(false);
      evidence.manifest = {
        editions: Object.keys(manifest.editions).length,
        tombstoned_editions: manifest.tombstoned_editions.length,
        scans_served_from_manifest: served,
      };
    });
  });

  describe("Drill 10: physical-device scan matrix (plan and expected outcomes only)", () => {
    it("covers every device class x card class x URL format, each row naming the tested credential hash", async () => {
      const { h, state } = await restoredState();
      const rows = buildScanMatrix(state, h);
      matrixForEvidence = rows;

      // Completeness: the drill text's ten device/browser classes, every card class, both formats.
      expect(DEVICE_CLASSES.length).toBe(10);
      expect(new Set(DEVICE_CLASSES.map((d) => d.id)).size).toBe(10);
      for (const required of ["active", "personalized", "legacy", "withdrawn"]) {
        expect(MATRIX_CARD_CLASSES).toContain(required);
      }
      expect(rows.length).toBe(DEVICE_CLASSES.length * MATRIX_CARD_CLASSES.length * URL_FORMATS.length);
      for (const device of DEVICE_CLASSES) {
        for (const cardClass of MATRIX_CARD_CLASSES) {
          for (const format of URL_FORMATS) {
            const matches = rows.filter((r) => r.device === device.id && r.card_class === cardClass && r.url_format === format);
            expect(matches.length, `${device.id} x ${cardClass} x ${format}`).toBe(1);
            const card = h.cards.find((c) => c.cardClass === cardClass && c.format === format);
            expect(matches[0]?.credential_hash).toBe(card?.tuple.credential_hash);
          }
        }
      }
      expect(new Set(rows.map((r) => r.credential_hash)).size).toBe(MATRIX_CARD_CLASSES.length * URL_FORMATS.length);

      // Expected outcomes per card class, identical on every device and for both URL formats.
      const byClass = new Map<string, Set<string>>();
      for (const r of rows) {
        const outcomes = byClass.get(r.card_class) ?? new Set<string>();
        outcomes.add(`${r.expected_allowed}:${r.expected_reason}`);
        byClass.set(r.card_class, outcomes);
      }
      expect(Object.fromEntries([...byClass].map(([k, v]) => [k, [...v]]))).toEqual({
        active: ["true:active"],
        personalized: ["true:active"],
        legacy: ["true:active"],
        withdrawn: ["false:withdrawn_edition"],
        withdrawn_copy: ["false:withdrawn_copy"],
        deleted_order: ["false:unavailable"],
      });

      // No code, secret or URL reaches the rows.
      const emitted = JSON.stringify(rows);
      for (const c of h.cards) {
        const parsed = parseScanUrl(c.url);
        const credential = parsed?.format === "legacy" ? parsed.code : parsed?.secret;
        expect(credential, c.name).toBeDefined();
        expect(emitted.includes(credential ?? ""), c.name).toBe(false);
      }

      // Honesty guard: nothing in this run observed a device, and the evidence says so.
      expect(rows.every((r) => r.physical_scan === "not_run")).toBe(true);
      evidence.scan_matrix = {
        rows: rows.length,
        devices: DEVICE_CLASSES.length,
        card_classes: MATRIX_CARD_CLASSES.length,
        url_formats: URL_FORMATS.length,
        physical_scans_run: 0,
      };
    });
  });
}
