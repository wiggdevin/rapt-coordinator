/**
 * Chaos Drill 10 (Target Architecture v2.7 §6):
 *   "Physical-device scan matrix (iPhone Camera w/ and w/o app, Safari, Chrome iOS, Pixel,
 *    Samsung, Google Lens, Instagram/Messages/WhatsApp browsers) + annual off-host DR restore
 *    onto a fresh non-Vercel static host."
 *
 * Automated here, against the REAL TwoPhaseLedger and contract schemas:
 *   - Off-host DR restore: a rich ledger history is replicated (Log A snapshot + Witness B
 *     clone) to a "fresh host" that shares nothing with the original. The original Log A, the
 *     witness, the primary DB and Vercel are destroyed or unreachable during the restore. The
 *     restored state must equal the truth, card class by card class.
 *   - The edge manifest built from the restored state validates against SignedEdgeManifestSchema
 *     and serves edition-level scans with no call to Plane C, Vercel or the primary DB.
 *   - Stale replicas: an old Log A with the current witness fails closed; the current Log A
 *     with any older witness head never expands access.
 *
 * NOT automated, and not claimed:
 *   - No physical device scanned anything. The device x card class x URL matrix below is the
 *     required test plan with the expected outcome per row, emitted with status
 *     "requires_human_evidence". Every row is recorded as physical_scan: "not_run".
 *   - The restore runs on in-memory stores. Restoring onto a real non-Vercel static host from
 *     the real off-site replicas, with the real payload cipher key, needs staging evidence.
 *   - The manifest signature fields are synthetic. Signing and edge verification live elsewhere.
 *
 * All identifiers are synthetic edition ids. No card code appears anywhere in this file.
 */
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  PlayEntitlementResponse,
  PlayEntitlementResponseSchema,
  SignedEdgeManifest,
  SignedEdgeManifestSchema,
  WitnessHead,
} from "../../src/contract/jan-v1-contract.js";
import {
  AesGcmPayloadCipher,
  ReconstructedLedgerState,
  RecoveryFailClosedError,
  TwoPhaseLedger,
  canonicalJson,
  sha256Hex,
} from "../../src/ledger/wal.js";
import {
  CardScan,
  ChaosObjectStore,
  ChaosWitnessStore,
  ChaosWorld,
  ManualClock,
  auditLedger,
  auditViolations,
  grant,
  makeWorld,
  pointerPayload,
  recordEvidence,
  resolvePlay,
  stateDigest,
} from "./support/index.js";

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

/** Every card class the restore must get right, with the scan context that identifies it. */
const CARDS: Record<string, CardScan> = {
  active: { editionId: ED.generic },
  personalized: { editionId: ED.personal, copyId: "copy-fixture-1", orderId: "order-fixture-1" },
  legacy: { editionId: ED.legacy },
  withdrawn: { editionId: ED.withdrawn },
  withdrawn_copy: { editionId: ED.personal, copyId: "copy-fixture-2", orderId: "order-fixture-2" },
  deleted_order: { editionId: ED.personal, copyId: "copy-fixture-3", orderId: "order-fixture-3" },
  reinstated: { editionId: ED.reinstated },
  late_withdrawn: { editionId: ED.late },
  never_published: { editionId: ED.never },
};

const EXPECTED_TRUTH: Record<string, { allowed: boolean; reason: string }> = {
  active: { allowed: true, reason: "active" },
  personalized: { allowed: true, reason: "active" },
  legacy: { allowed: true, reason: "active" },
  withdrawn: { allowed: false, reason: "withdrawn_edition" },
  withdrawn_copy: { allowed: false, reason: "withdrawn_copy" },
  deleted_order: { allowed: false, reason: "deleted_order" },
  reinstated: { allowed: true, reason: "active" },
  late_withdrawn: { allowed: false, reason: "withdrawn_edition" },
  never_published: { allowed: false, reason: "unavailable" },
};

interface History {
  w: ChaosWorld;
  /** Log A as replicated just before the final withdrawal. */
  staleLogA: Map<string, string>;
  /** Witness head at that same moment. */
  staleWitness: ChaosWitnessStore;
  checkpointSeq: number;
}

/**
 * A ledger history with every card class: generic, personalised (CREDENTIAL_MAPPED), legacy
 * (published in epoch 1 on an old shell, never republished), withdrawn edition, withdrawn copy,
 * deleted order, an aborted reinstatement, a committed reinstatement, a baseline checkpoint in
 * the middle, an epoch increment, and a final withdrawal after the "stale" capture point.
 */
async function buildHistory(options: { cipherKey?: Buffer } = {}): Promise<History> {
  const w = makeWorld();
  const ledger = options.cipherKey
    ? new TwoPhaseLedger(w.logA, w.witness, { now: w.clock.now, cipher: new AesGcmPayloadCipher(options.cipherKey) })
    : w.ledger;
  const restrict = (
    epoch: number,
    opId: string,
    opType: "WITHDRAW_EDITION" | "WITHDRAW_COPY" | "DELETE_ORDER" | "EPOCH_INCREMENT",
    payload: Record<string, unknown>,
  ) => ledger.recordRestriction({ epoch, op_id: opId, op_type: opType, payload });
  const mapCredential = (n: number) =>
    grant(ledger, `map-copy-${n}`, "CREDENTIAL_MAPPED", {
      credential_hash: sha256Hex(`credential-fixture-${n}`),
      edition_id: ED.personal,
      copy_id: `copy-fixture-${n}`,
      order_id: `order-fixture-${n}`,
    });

  await grant(ledger, "publish-legacy", "EDITION_POINTER_SET", pointerPayload(ED.legacy, { min_shell_version: "0.9.0" }));
  await grant(ledger, "publish-withdrawn", "EDITION_POINTER_SET", pointerPayload(ED.withdrawn));
  await grant(ledger, "publish-generic", "EDITION_POINTER_SET", pointerPayload(ED.generic));
  await grant(ledger, "publish-personal", "EDITION_POINTER_SET", pointerPayload(ED.personal));
  await grant(ledger, "mint-batch-1", "BATCH_MINTED", { batch_id: "batch-fixture-1", edition_id: ED.personal, size: 3 });
  await mapCredential(1);
  await mapCredential(2);
  await mapCredential(3);
  await grant(ledger, "publish-reinstated", "EDITION_POINTER_SET", pointerPayload(ED.reinstated));
  await restrict(1, "withdraw-edition", "WITHDRAW_EDITION", { edition_id: ED.withdrawn });
  await restrict(1, "withdraw-reinstated", "WITHDRAW_EDITION", { edition_id: ED.reinstated });

  const checkpoint = await ledger.writeBaselineCheckpoint(1, "checkpoint-mid-history");

  await restrict(1, "withdraw-copy-2", "WITHDRAW_COPY", { copy_id: "copy-fixture-2" });
  await restrict(1, "delete-order-3", "DELETE_ORDER", { order_id: "order-fixture-3" });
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

  const staleLogA = w.logA.snapshot();
  const staleWitness = w.witness.clone();

  await restrict(2, "withdraw-late", "WITHDRAW_EDITION", { edition_id: ED.late });
  return { w, staleLogA, staleWitness, checkpointSeq: checkpoint.seq };
}

function resolveAll(state: ReconstructedLedgerState): Record<string, { allowed: boolean; reason: string }> {
  return Object.fromEntries(Object.entries(CARDS).map(([name, scan]) => [name, resolvePlay(state, scan)]));
}

/** Take the original plane away: Log A bucket gone, witness unreachable, primary DB destroyed. */
function destroyOriginalPlane(w: ChaosWorld): void {
  w.logA.destroyPrefix("");
  w.witness.unavailable = true;
  w.primary.destroy();
}

// ---------------------------------------------------------------------------------------------
// Edge manifest (test-local builder and resolver). The schema is the real contract; the
// signature fields are synthetic placeholders, not a real signature.
// ---------------------------------------------------------------------------------------------

const STATIC_HOST = "https://static-restore.example.test";
const PERSONALIZED_EDITIONS = new Set<string>([ED.personal]);

function buildEdgeManifest(state: ReconstructedLedgerState, generatedAt: Date): SignedEdgeManifest {
  const editions: SignedEdgeManifest["editions"] = {};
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
    signature_kid: "synthetic-kid-not-a-real-key",
    signature_hex: sha256Hex(canonicalJson(unsigned)), // placeholder digest, not a signature
  };
}

const SCAN_HOST = "raptcards.com";
const URL_FORMS = ["c", "e"] as const;
type UrlForm = (typeof URL_FORMS)[number];
const scanUrl = (form: UrlForm, editionId: string) => `https://${SCAN_HOST}/${form}/${editionId}`;

function parseScanUrl(url: string): { form: UrlForm; editionId: string } | null {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== SCAN_HOST) return null;
  const m = /^\/(c|e)\/([A-Za-z0-9-]+)$/.exec(u.pathname);
  if (!m) return null;
  return { form: m[1] as UrlForm, editionId: m[2] ?? "" };
}

/** Edition-level scan served from the manifest alone. A pure function: it can call nothing. */
function serveScanFromManifest(manifest: SignedEdgeManifest, url: string): PlayEntitlementResponse {
  const parsed = parseScanUrl(url);
  if (!parsed) return { allowed: false, reason: "unavailable" };
  if (manifest.tombstoned_editions.includes(parsed.editionId)) {
    return { allowed: false, reason: "withdrawn_edition", edition_id: parsed.editionId };
  }
  const pointer = manifest.editions[parsed.editionId];
  if (!pointer || pointer.status !== "active" || manifest.tombstoned_bundles.includes(pointer.bundle_sha256)) {
    return { allowed: false, reason: "unavailable" };
  }
  return { allowed: true, reason: "active", edition_id: pointer.edition_id, bundle_url: pointer.bundle_url };
}

/** Expected entitlement for a full scan context, from the restored ledger state. */
function expectedEntitlement(state: ReconstructedLedgerState, scan: CardScan): PlayEntitlementResponse {
  const play = resolvePlay(state, scan);
  if (play.allowed) {
    const edition = state.editions.get(scan.editionId);
    return {
      allowed: true,
      reason: "active",
      edition_id: scan.editionId,
      bundle_url: `${STATIC_HOST}/bundles/${edition?.bundle_sha256 ?? ""}.json`,
    };
  }
  // The public response enum has no "deleted_order": a deleted order must look merely unavailable.
  const reason = play.reason === "deleted_order" ? "unavailable" : play.reason;
  return { allowed: false, reason: reason as PlayEntitlementResponse["reason"] };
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
  url_form: UrlForm;
  url: string;
  expected_allowed: boolean;
  expected_reason: string;
  physical_scan: "not_run";
}

function buildScanMatrix(state: ReconstructedLedgerState): MatrixRow[] {
  const rows: MatrixRow[] = [];
  for (const device of DEVICE_CLASSES) {
    for (const cardClass of MATRIX_CARD_CLASSES) {
      const scan = CARDS[cardClass];
      if (!scan) throw new Error(`no fixture for card class ${cardClass}`);
      for (const form of URL_FORMS) {
        const expected = PlayEntitlementResponseSchema.parse(expectedEntitlement(state, scan));
        rows.push({
          device: device.id,
          card_class: cardClass,
          url_form: form,
          url: scanUrl(form, scan.editionId),
          expected_allowed: expected.allowed,
          expected_reason: expected.reason,
          physical_scan: "not_run",
        });
      }
    }
  }
  return rows;
}

const evidence: Record<string, unknown> = {};
let matrixForEvidence: MatrixRow[] = [];
afterAll(() => {
  recordEvidence(DRILL, {
    status: "requires_human_evidence",
    automated: evidence,
    requires_human_evidence: {
      what: "scan each row on the physical device class and record the observed outcome",
      devices: DEVICE_CLASSES,
      rows: matrixForEvidence,
    },
    requires_staging_evidence: [
      "restore from the real off-site Log A replica and Witness B onto a fresh non-Vercel static host",
      "restore with the production payload cipher key held off-host",
      "the restored host serves the signed edge manifest with a real signature the shell verifies",
      "measured replica lag (RPO) for Log A against the Witness B head",
    ],
    known_limits: [
      "a point-in-time replica restored together with a witness head of the same age is self-consistent and serves cards withdrawn later; the control is restoring against the current Witness B head",
      "a withdrawal written while Witness B was down, and not yet replicated, is invisible to a restore from that replica",
      "SignedEdgeManifestSchema has no copy-level or order-level tombstones, so withdrawn copies and deleted orders cannot be enforced from the manifest alone",
    ],
  });
});

describe("Drill 10: off-host DR restore onto a fresh host", () => {
  it("the original history resolves every card class as designed (truth baseline)", async () => {
    const { w, checkpointSeq } = await buildHistory();
    const truth = await w.ledger.reconstruct();
    expect(resolveAll(truth)).toEqual(EXPECTED_TRUTH);
    expect(truth.epoch).toBe(2);
    expect(truth.logASeq).toBeGreaterThan(checkpointSeq + 8); // the checkpoint really is mid-history
    expect(truth.editions.get(ED.legacy)?.min_shell_version).toBe("0.9.0");
    expect(truth.editions.get(ED.legacy)?.release_epoch).toBe(1);
    expect(truth.editions.get(ED.generic)?.publication_rev).toBe(2);
    expect(truth.credentialMappings.size).toBe(3);
    expect(truth.batches.has("batch-fixture-1")).toBe(true);
    expect(auditViolations(auditLedger(w.logA, w.witness.peekHead()))).toEqual([]);
  });

  it("restores identical state with the original plane destroyed and zero external calls", async () => {
    const { w } = await buildHistory();
    const truth = await w.ledger.reconstruct();
    const truthDigest = stateDigest(truth);
    const truthPlays = resolveAll(truth);

    // Replicate, then take the whole original plane away before restoring.
    const restoredLogA = ChaosObjectStore.fromSnapshot(w.logA.snapshot());
    const restoredWitness = w.witness.clone();
    destroyOriginalPlane(w);
    await expect(w.ledger.reconstruct()).rejects.toThrow();

    // A brand-new ledger: its own clock, no primary hook, nothing shared with the original.
    const freshHost = new TwoPhaseLedger(restoredLogA, restoredWitness, { now: new ManualClock().now });
    const restored = await freshHost.reconstruct();

    expect(stateDigest(restored)).toBe(truthDigest);
    expect(resolveAll(restored)).toEqual(truthPlays);
    expect(resolveAll(restored)).toEqual(EXPECTED_TRUTH);
    expect(restored.witnessedSeq).toBe(truth.witnessedSeq);
    expect(restored.logASeq).toBe(truth.logASeq);
    expect(restored.pendingLogACommits.size).toBe(0);
    expect(restored.orphanedDecisions.size).toBe(0);
    expect(auditViolations(auditLedger(restoredLogA, restoredWitness.peekHead()))).toEqual([]);

    // The restore only read the replica, and nothing reached Vercel or the primary DB.
    expect(restoredLogA.opCounts.putIfAbsent + restoredLogA.opCounts.putIfMatch + restoredLogA.opCounts.deleteIfMatch).toBe(0);
    expect(w.vercel.calls).toEqual([]);
    expect(w.primary.alive).toBe(false);
    expect(w.primary.trace.at(-1)).toBe("destroy");
    expect(w.logA.keys()).toEqual([]);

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
    expect(auditViolations(auditLedger(restoredLogA, restoredWitness.peekHead()))).toEqual([]);

    evidence.restore = {
      log_a_objects: restoredLogA.keys().length,
      ledger_seq: restored.logASeq,
      witnessed_seq: restored.witnessedSeq,
      epoch: restored.epoch,
      state_digest_matches_truth: true,
      card_classes_checked: Object.keys(CARDS),
      vercel_calls: w.vercel.calls.length,
    };
  });

  it("restores an encrypted ledger only with the payload key; without it the restore fails closed", async () => {
    const key = randomBytes(32);
    const { w } = await buildHistory({ cipherKey: key });
    const snapshot = w.logA.snapshot();
    const witness = w.witness.clone();
    // Payload blobs at rest are ciphertext envelopes, not readable pointers.
    const blobs = [...snapshot].filter(([k]) => k.startsWith("payloads/"));
    expect(blobs.length).toBeGreaterThan(5);
    for (const [, body] of blobs) expect(body).not.toContain("edition-fixture");
    destroyOriginalPlane(w);

    const withKey = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(snapshot), witness.clone(), {
      cipher: new AesGcmPayloadCipher(key),
    });
    expect(resolveAll(await withKey.reconstruct())).toEqual(EXPECTED_TRUTH);

    const wrongKey = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(snapshot), witness.clone(), {
      cipher: new AesGcmPayloadCipher(randomBytes(32)),
    });
    await expect(wrongKey.reconstruct()).rejects.toThrow();
    const noKey = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(snapshot), witness.clone());
    const outcome = await noKey.reconstruct().then(
      (state) => resolveAll(state),
      () => "failed_closed" as const,
    );
    // Without the key the restore must not come back serving anything. Today this history
    // rejects (the checkpoint payload cannot be read as a snapshot), but the ledger has no
    // explicit "wrong cipher" check, so the assertion is the safety property, not the error type.
    if (outcome !== "failed_closed") {
      expect(Object.values(outcome).filter((p) => p.allowed)).toEqual([]);
    }
  });

  it("a damaged replica fails closed instead of serving a partial ledger", async () => {
    const { w } = await buildHistory();
    const snapshot = w.logA.snapshot();
    const logKeys = [...snapshot.keys()].filter((k) => k.startsWith("log/seq-")).sort();
    const payloadKeys = [...snapshot.keys()].filter((k) => k.startsWith("payloads/")).sort();
    const decisionKeys = [...snapshot.keys()].filter((k) => k.startsWith("decisions/")).sort();
    const damage: Array<[string, (s: ChaosObjectStore) => void]> = [
      ["missing middle log entry", (s) => void s.destroy(logKeys[Math.floor(logKeys.length / 2)] ?? "")],
      ["missing last log entry", (s) => void s.destroy(logKeys.at(-1) ?? "")],
      ["missing payload blob", (s) => void s.destroy(payloadKeys[0] ?? "")],
      ["missing decision", (s) => void s.destroy(decisionKeys[0] ?? "")],
      ["tampered payload blob", (s) => s.tamper(payloadKeys[0] ?? "", JSON.stringify(pointerPayload(ED.withdrawn)))],
      [
        "tampered log entry",
        (s) => {
          const key = logKeys[2] ?? "";
          s.tamper(key, (s.peek(key)?.body ?? "").replace(/"epoch":1/, '"epoch":0'));
        },
      ],
    ];
    for (const [name, apply] of damage) {
      const store = ChaosObjectStore.fromSnapshot(snapshot);
      apply(store);
      const ledger = new TwoPhaseLedger(store, w.witness.clone());
      await expect(ledger.reconstruct(), name).rejects.toBeInstanceOf(RecoveryFailClosedError);
    }
  });
});

describe("Drill 10: stale replicas", () => {
  it("a stale Log A replica with the current Witness B fails closed, so the withdrawn card is not served", async () => {
    const { w, staleLogA } = await buildHistory();
    const currentWitness = w.witness.clone();
    destroyOriginalPlane(w);
    const ledger = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(staleLogA), currentWitness);
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    await expect(ledger.reconstruct()).rejects.toThrow(/truncated behind Witness B/);
  });

  it("the current Log A with any older Witness B head never expands access relative to the truth", async () => {
    const { w } = await buildHistory();
    const truthPlays = resolveAll(await w.ledger.reconstruct());
    const snapshot = w.logA.snapshot();
    const heads: Array<WitnessHead | null> = [null, ...w.witness.history];
    expect(heads.length).toBeGreaterThan(20);
    destroyOriginalPlane(w);

    let restoredOk = 0;
    let moreRestrictive = 0;
    for (const head of heads) {
      const witness = new ChaosWitnessStore();
      witness.forceHead(head ? { ...head } : null);
      const ledger = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(snapshot), witness);
      const state = await ledger.reconstruct().catch(() => null);
      if (!state) continue; // failing closed is always acceptable
      restoredOk += 1;
      const plays = resolveAll(state);
      for (const [card, play] of Object.entries(plays)) {
        // Safe direction: stale may deny what the truth allows, never allow what the truth denies.
        if (play.allowed) {
          expect(truthPlays[card]?.allowed, `witness seq ${head?.seq ?? 0}: ${card}`).toBe(true);
        } else if (truthPlays[card]?.allowed) {
          moreRestrictive += 1;
        }
      }
      // Every restriction in Log A applies whether or not the witness has seen it.
      expect(plays.late_withdrawn?.allowed, `witness seq ${head?.seq ?? 0}`).toBe(false);
      expect(plays.withdrawn?.allowed).toBe(false);
      expect(plays.withdrawn_copy?.allowed).toBe(false);
      expect(plays.deleted_order?.allowed).toBe(false);
    }
    expect(restoredOk).toBeGreaterThan(20);
    expect(moreRestrictive).toBeGreaterThan(0); // stale witnesses really were stale
    evidence.stale_witness = { witness_heads_tried: heads.length, restored: restoredOk, expansions: 0 };
  });

  // KNOWN LIMIT, documented rather than hidden. The two tests below characterise what no ledger
  // design can prevent: a replica that is internally consistent but old. They assert the current
  // behaviour so the limit stays visible; the control is operational (restore against the
  // current Witness B head, which the test above shows fails closed, and monitor replica lag).
  it("known limit: a stale Log A with an equally stale Witness B is self-consistent and serves the later-withdrawn card", async () => {
    const { w, staleLogA, staleWitness } = await buildHistory();
    const truth = await w.ledger.reconstruct();
    expect(resolvePlay(truth, { editionId: ED.late }).allowed).toBe(false);
    const ledger = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(staleLogA), staleWitness);
    const stale = await ledger.reconstruct();
    expect(resolvePlay(stale, { editionId: ED.late })).toEqual({ allowed: true, reason: "active" });
    // Everything withdrawn before the capture point is still withdrawn.
    expect(resolvePlay(stale, CARDS.withdrawn ?? { editionId: ED.withdrawn }).allowed).toBe(false);
    expect(stale.logASeq).toBe(truth.logASeq - 1);
  });

  it("known limit: a withdrawal made while Witness B was down is invisible to a replica taken before it", async () => {
    const w = makeWorld();
    await grant(w.ledger, "publish-generic", "EDITION_POINTER_SET", pointerPayload(ED.generic));
    const replicaBefore = w.logA.snapshot();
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
    const ledger = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(replicaBefore), w.witness.clone());
    expect(resolvePlay(await ledger.reconstruct(), { editionId: ED.generic }).allowed).toBe(true);
    // Once the withdrawal is witnessed, the same old replica fails closed.
    await w.ledger.witnessEntry(res.entry);
    const afterWitness = new TwoPhaseLedger(ChaosObjectStore.fromSnapshot(replicaBefore), w.witness.clone());
    await expect(afterWitness.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
  });
});

describe("Drill 10: restored host serves scans from the edge manifest", () => {
  async function restoredState() {
    const { w } = await buildHistory();
    const store = ChaosObjectStore.fromSnapshot(w.logA.snapshot());
    const witness = w.witness.clone();
    destroyOriginalPlane(w);
    const state = await new TwoPhaseLedger(store, witness).reconstruct();
    return { w, state, store };
  }

  it("the manifest built from restored state is schema-valid and tombstones every withdrawn edition", async () => {
    const { state } = await restoredState();
    const manifest = SignedEdgeManifestSchema.parse(buildEdgeManifest(state, new Date("2027-01-05T12:00:00.000Z")));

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
    expect(SignedEdgeManifestSchema.safeParse({ ...manifest, tombstoned_bundles: ["not-a-digest"] }).success).toBe(false);
    expect(SignedEdgeManifestSchema.safeParse({ ...manifest, signature_hex: "" }).success).toBe(false);
  });

  it("serves both URL forms for every edition from the manifest alone, with zero calls to Plane C, Vercel or the primary DB", async () => {
    const { w, state, store } = await restoredState();
    const manifest = SignedEdgeManifestSchema.parse(buildEdgeManifest(state, new Date("2027-01-05T12:00:00.000Z")));
    const opsBefore = { ...store.opCounts };
    const primaryTraceBefore = w.primary.trace.length;

    let served = 0;
    for (const editionId of Object.values(ED)) {
      const expected = resolvePlay(state, { editionId });
      const responses = URL_FORMS.map((form) =>
        PlayEntitlementResponseSchema.parse(serveScanFromManifest(manifest, scanUrl(form, editionId))),
      );
      for (const res of responses) {
        expect(res.allowed, editionId).toBe(expected.allowed);
        expect(res.reason, editionId).toBe(expected.reason);
        if (res.allowed) expect(res.bundle_url?.startsWith(STATIC_HOST)).toBe(true);
        else expect(res.bundle_url).toBeUndefined();
        served += 1;
      }
      expect(responses[0]).toEqual(responses[1]); // /c/ and /e/ resolve the same edition identically
    }
    // Unknown hosts and malformed paths never resolve.
    for (const bad of [
      `https://evil.example.test/c/${ED.generic}`,
      `http://${SCAN_HOST}/c/${ED.generic}`,
      `https://${SCAN_HOST}/x/${ED.generic}`,
      `https://${SCAN_HOST}/c/${ED.generic}/extra`,
      `https://${SCAN_HOST}/c/`,
    ]) {
      expect(serveScanFromManifest(manifest, bad)).toEqual({ allowed: false, reason: "unavailable" });
    }

    expect(store.opCounts).toEqual(opsBefore); // the ledger replica was not consulted per scan
    expect(w.vercel.calls).toEqual([]);
    expect(w.primary.trace.length).toBe(primaryTraceBefore);
    expect(w.primary.alive).toBe(false);
    evidence.manifest = {
      editions: Object.keys(manifest.editions).length,
      tombstoned_editions: manifest.tombstoned_editions.length,
      scans_served_from_manifest: served,
    };
  });
});

describe("Drill 10: physical-device scan matrix (plan and expected outcomes only)", () => {
  it("covers every device class x card class x URL form, with device-independent expected outcomes", async () => {
    const { w } = await buildHistory();
    const store = ChaosObjectStore.fromSnapshot(w.logA.snapshot());
    const witness = w.witness.clone();
    destroyOriginalPlane(w);
    const state = await new TwoPhaseLedger(store, witness).reconstruct();
    const rows = buildScanMatrix(state);
    matrixForEvidence = rows;

    // Completeness: the drill text's ten device/browser classes, every card class, both URL forms.
    expect(DEVICE_CLASSES.length).toBe(10);
    expect(new Set(DEVICE_CLASSES.map((d) => d.id)).size).toBe(10);
    for (const required of ["active", "personalized", "legacy", "withdrawn"]) {
      expect(MATRIX_CARD_CLASSES).toContain(required);
    }
    expect(rows.length).toBe(DEVICE_CLASSES.length * MATRIX_CARD_CLASSES.length * URL_FORMS.length);
    for (const device of DEVICE_CLASSES) {
      for (const cardClass of MATRIX_CARD_CLASSES) {
        for (const form of URL_FORMS) {
          const matches = rows.filter((r) => r.device === device.id && r.card_class === cardClass && r.url_form === form);
          expect(matches.length, `${device.id} x ${cardClass} x /${form}/`).toBe(1);
        }
      }
    }

    // Expected outcomes per card class, and identical on every device and for both URL forms.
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

    // Every URL is one of the two public forms on the scan host and carries a synthetic edition id.
    for (const r of rows) {
      const parsed = parseScanUrl(r.url);
      expect(parsed?.form).toBe(r.url_form);
      expect(parsed?.editionId.startsWith("edition-fixture-")).toBe(true);
    }

    // Honesty guard: nothing in this run observed a device, and the evidence says so.
    expect(rows.every((r) => r.physical_scan === "not_run")).toBe(true);
    evidence.scan_matrix = {
      rows: rows.length,
      devices: DEVICE_CLASSES.length,
      card_classes: MATRIX_CARD_CLASSES.length,
      url_forms: URL_FORMS.length,
      physical_scans_run: 0,
    };
  });
});
