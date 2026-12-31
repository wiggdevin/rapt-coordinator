/**
 * Restore a ledger onto fresh in-memory stores, then resolve synthetic legacy and current
 * card URLs against its credential mappings. The URL resolver is local to this drill.
 * The device matrix is a plan. Real edge delivery and physical scans need separate evidence.
 */
import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PlayEntitlementResponseSchema, WitnessHead } from "../../../src/contract/jan-v1-contract.js";
import {
  AesGcmPayloadCipher, ReconstructedLedgerState, RecoveryFailClosedError, TwoPhaseLedger, sha256Hex,
} from "../../../src/ledger/wal.js";
import {
  ChaosWorld, DrillStore, DrillWitness, ManualClock, PlayReason, StoreFactory, auditLedger,
  auditViolations, drillEvidence, grant, makeWorld, pointerPayload, resolvePlay, stateDigest,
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

const SCAN_HOST = "scan.example.test";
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
        cardClass, format, url,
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
  if (u.protocol !== "https:" || u.host !== SCAN_HOST || u.username || u.password || u.search !== "") return null;
  const legacy = /^\/c\/([A-Za-z0-9_-]+)$/.exec(u.pathname);
  if (legacy) return u.hash === "" ? { format: "legacy", code: legacy[1] ?? "" } : null;
  const path = /^\/c\/([A-Za-z0-9-]+)\/([A-Za-z0-9-]+)$/.exec(u.pathname);
  const fragment = /^#v1\.([A-Za-z0-9-]+)\.([A-Za-z0-9_-]{22})$/.exec(u.hash);
  if (!path || !fragment) return null;
  return { format: "current", designId: path[1]!, editionId: path[2]!, kid: fragment[1]!, secret: fragment[2]! };
}

interface Resolution {
  play: { allowed: boolean; reason: PlayReason };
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
  const { credential_hash, copy_id, order_id, edition_id } = mapping;
  if (credential_hash !== hash || typeof copy_id !== "string" || typeof order_id !== "string" ||
      typeof edition_id !== "string") return unknown;
  if (parsed.format === "current" &&
      (parsed.editionId !== edition_id || parsed.designId !== `design-${edition_id}`)) return unknown;
  const tuple = { credential_hash, copy_id, order_id, edition_id };
  const play = resolvePlay(state, { editionId: tuple.edition_id, copyId: tuple.copy_id, orderId: tuple.order_id });
  return { play, tuple };
}

interface History {
  w: ChaosWorld;
  cards: Card[];
  kidKeys: KidKeys;
  // Both replicas captured just before the final withdrawal.
  staleLogA: Map<string, string>;
  staleWitness: DrillWitness;
  checkpointSeq: number;
  coveredSeq: number;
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

const DEVICES = [
  "iphone-camera-with-app", "iphone-camera-without-app", "ios-safari", "ios-chrome", "android-pixel",
  "android-samsung", "google-lens", "instagram-in-app-browser", "messages-link", "whatsapp-in-app-browser",
];
const MATRIX_CARD_CLASSES = ["active", "personalized", "legacy", "withdrawn", "withdrawn_copy", "deleted_order"] as const;

function buildScanMatrix(state: ReconstructedLedgerState, h: History) {
  return DEVICES.flatMap(device => MATRIX_CARD_CLASSES.flatMap(cardClass => URL_FORMATS.map(format => {
    const card = h.cards.find(c => c.cardClass === cardClass && c.format === format);
    if (!card) throw new Error(`no fixture for ${cardClass}/${format}`);
    const { play, tuple } = resolveScan(state, h.kidKeys, card.url);
    if (!tuple) throw new Error(`no mapping for ${card.name}`);
    const expected = PlayEntitlementResponseSchema.parse({
      allowed: play.allowed,
      reason: play.reason === "deleted_order" ? "unavailable" : play.reason,
    });
    return {
      device, card_class: cardClass, url_format: format, credential_hash: tuple.credential_hash,
      expected_allowed: expected.allowed, expected_reason: expected.reason, physical_scan: "not_run",
    };
  })));
}

const EXTERNAL_EVIDENCE = [
  "a person scans every matrix row on the physical device class and records the observed outcome",
  "restore from the real off-site Log A replica and Witness B onto a fresh non-Vercel static host",
  "restore with the production payload cipher key and credential HMAC keys held off-host",
  "the restored host serves the published edge manifest (signed head and shards) and the shell verifies it",
  "measured replica lag (RPO) for Log A against the Witness B head",
];

const KNOWN_LIMITS = [
  "Equally stale Log A and Witness B replicas omit later withdrawals.",
  "a withdrawal written while Witness B was down, and not yet replicated, is invisible to a restore from that replica",
];

export function defineDrill10(stores: StoreFactory): void {
  const evidence: Record<string, unknown> = {};
  let matrixForEvidence: ReturnType<typeof buildScanMatrix> = [];
  drillEvidence(DRILL, () => ({
    automated: evidence, scan_matrix_plan: matrixForEvidence, known_limits: KNOWN_LIMITS,
  }), EXTERNAL_EVIDENCE);

  async function buildHistory(options: { cipherKey?: Buffer } = {}): Promise<History> {
    const cipher = options.cipherKey ? new AesGcmPayloadCipher(options.cipherKey, "staging") : undefined;
    const w = makeWorld({ stores, cipher });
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
    const baseline = await ledger.reconstruct();
    expect([...baseline.credentialMappings.keys()].sort()).toEqual(
      cards.filter(c => c.format === "legacy").map(c => c.tuple.credential_hash).sort(),
    );

    await mapCards("current");
    for (const c of ofClass("withdrawn_copy")) {
      await restrict(1, `withdraw-${c.tuple.copy_id}`, "WITHDRAW_COPY", { copy_id: c.tuple.copy_id });
    }
    for (const c of ofClass("deleted_order")) {
      await restrict(1, `delete-${c.tuple.order_id}`, "DELETE_ORDER", { order_id: c.tuple.order_id });
    }
    const abortedReinstate = await ledger.proposeGrant({
      epoch: 1, op_id: "reinstate-withdrawn-aborted", op_type: "REINSTATE_EDITION",
      payload: { edition_id: ED.withdrawn },
    });
    await ledger.abortGrant({ epoch: 1, op_id: "reinstate-withdrawn-aborted", ref_seq: abortedReinstate.entry.seq });
    await grant(ledger, "reinstate-committed", "REINSTATE_EDITION", { edition_id: ED.reinstated });
    await restrict(2, "epoch-2", "EPOCH_INCREMENT", { new_epoch: 2 });
    await grant(ledger, "republish-generic", "EDITION_POINTER_SET", pointerPayload(ED.generic, { publication_rev: 2, release_epoch: 2 }), 2);
    await grant(ledger, "publish-late", "EDITION_POINTER_SET", pointerPayload(ED.late, { release_epoch: 2 }), 2);

    const staleLogA = await w.logA.snapshot();
    const staleWitness = await w.witness.clone();

    expect((await restrict(2, "withdraw-late", "WITHDRAW_EDITION", { edition_id: ED.late })).witnessed).toBe(true);
    return { w, cards, kidKeys, staleLogA, staleWitness, checkpointSeq: checkpoint.seq, coveredSeq: checkpoint.snapshot.checkpoint_seq };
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
    return { h, state };
  }

  describe("Ledger reconstruction on fresh in-memory stores", () => {
    it("the source ledger resolves both URL formats across all nine fixture classes", async () => {
      const h = await buildHistory();
      const truth = await h.w.ledger.reconstruct();
      expect(h.cards).toHaveLength(18);
      expect(new Set(h.cards.map(card => card.name)).size).toBe(18);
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

    // Use a deliberately distinct baseline in this unsigned fixture. Production signed
    // checkpoint verification runs separately in tests/storage/checkpoints.test.ts.
    it("loads the latest baseline marker, omits a covered edition and applies a later order deletion", async () => {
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
        epoch: current.epoch, op_id: "checkpoint-marker", op_type: "BASELINE_CHECKPOINT",
        payload: snapshot as unknown as Record<string, unknown>,
      });
      const commit = await w.ledger.commitGrant({ epoch: current.epoch, op_id: "checkpoint-marker", ref_seq: prop.entry.seq });
      expect(commit.witnessed).toBe(true);
      await w.ledger.recordRestriction({
        epoch: current.epoch, op_id: "delete-after-checkpoint", op_type: "DELETE_ORDER",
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

    it("restores the access digest and every mapping after source loss, then accepts a withdrawal and grant", async () => {
      const h = await buildHistory();
      const { w } = h;
      const truth = await w.ledger.reconstruct();
      const truthDigest = stateDigest(truth);
      expect(truth.credentialMappings.size).toBe(18);

      const restoredLogA = stores.restore(await w.logA.snapshot());
      const restoredWitness = await w.witness.clone();
      await destroyOriginalPlane(w);
      await expect(w.ledger.reconstruct()).rejects.toThrow(/Witness B (unavailable|unreachable)/);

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

      expect(restoredLogA.opCounts.putIfAbsent + restoredLogA.opCounts.putIfMatch + restoredLogA.opCounts.deleteIfMatch).toBe(0);
      expect(w.vercel.calls).toEqual([]);
      expect(w.primary.alive).toBe(false);
      expect(w.primary.trace.at(-1)).toBe("destroy");
      expect(await w.logA.keys()).toEqual([]);

      const withdrawn = await freshHost.recordRestriction({
        epoch: 2, op_id: "post-restore-withdraw", op_type: "WITHDRAW_EDITION",
        payload: { edition_id: ED.legacy },
      });
      expect(withdrawn.witnessed).toBe(true);
      await grant(freshHost, "post-restore-publish", "EDITION_POINTER_SET", pointerPayload("edition-fixture-post-restore", { release_epoch: 2 }), 2);
      const after = await freshHost.reconstruct();
      expect(resolvePlay(after, { editionId: ED.legacy })).toEqual({ allowed: false, reason: "withdrawn_edition" });
      expect(resolvePlay(after, { editionId: "edition-fixture-post-restore" }).allowed).toBe(true);
      expect(auditViolations(await auditLedger(restoredLogA, await restoredWitness.peekHead()))).toEqual([]);

      evidence.restore = {
        log_a_objects_after_writes: (await restoredLogA.keys()).length,
        ledger_seq: restored.logASeq, witnessed_seq: restored.witnessedSeq, epoch: restored.epoch,
        credential_mappings_compared: h.cards.length,
        vercel_calls: w.vercel.calls.length,
      };
    });

    it("rebuilds the simulated primary with the granted bundle and the restored restrictions", async () => {
      const { h, state } = await restoredState();
      const primary = h.w.primary;
      expect(primary.alive).toBe(false);
      expect(primary.pointers.size).toBe(0);
      primary.restoreFrom(state);
      expect(primary.alive).toBe(true);
      expect(primary.epoch).toBe(2);
      expect(primary.pointers.get(ED.generic)).toMatchObject({
        bundleSha256: sha256Hex("bundle-" + ED.generic), publicationRev: 2, releaseEpoch: 2,
      });
      expect(primary.withdrawnEditions).toEqual(new Set([ED.late, ED.withdrawn]));
      const fixtures = (k: CardClass) => h.cards.filter(c => c.cardClass === k).map(c => c.tuple);
      expect(primary.withdrawnCopies).toEqual(new Set(fixtures("withdrawn_copy").map(c => c.copy_id)));
      expect(primary.deletedOrders).toEqual(new Set(fixtures("deleted_order").map(c => c.order_id)));
    });

    it("the fixture resolver denies unknown, altered and misplaced credentials after restore", async () => {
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
      for (const card of [current, legacy]) {
        expect(resolveScan(state, h.kidKeys, card.url).play.allowed, card.name).toBe(true);
      }
    });

    it("restores with the original payload key and rejects the wrong key and plaintext reader", async () => {
      const key = randomBytes(32);
      const h = await buildHistory({ cipherKey: key });
      const snapshot = await h.w.logA.snapshot();
      const witness = await h.w.witness.clone();
      const blobs = [...snapshot].filter(([k]) => k.startsWith("payloads/"));
      expect(blobs.length).toBeGreaterThan(5);
      for (const [, body] of blobs) expect(body).not.toContain("edition-fixture");
      await destroyOriginalPlane(h.w);

      const restoreWith = async (cipher: AesGcmPayloadCipher | PlaintextTestCipher) =>
        new TwoPhaseLedger(stores.restore(snapshot), await witness.clone(), { cipher }).reconstruct();

      expect(resolveAll(await restoreWith(new AesGcmPayloadCipher(key, "staging")), h)).toEqual(expectedTruth(h));
      await expect(restoreWith(new AesGcmPayloadCipher(randomBytes(32), "staging"))).rejects.toThrow("Payload authentication failed");
      await expect(restoreWith(new PlaintextTestCipher())).rejects.toThrow("Payload authentication failed");
    });

    it("rejects missing log entries, payloads or decisions and edited log or payload bytes", async () => {
      const h = await buildHistory();
      const snapshot = await h.w.logA.snapshot();
      const logKeys = [...snapshot.keys()].filter((k) => k.startsWith("log/seq-")).sort();
      const payloadKeys = [...snapshot.keys()].filter((k) => k.startsWith("payloads/")).sort();
      const decisionKeys = [...snapshot.keys()].filter((k) => k.startsWith("decisions/")).sort();
      for (const [name, key, replacement] of [
        ["missing middle log entry", logKeys[Math.floor(logKeys.length / 2)]],
        ["missing last log entry", logKeys.at(-1)],
        ["missing payload blob", payloadKeys[0]],
        ["missing decision", decisionKeys[0]],
        ["tampered payload blob", payloadKeys[0], JSON.stringify(pointerPayload(ED.withdrawn))],
        ["tampered log entry", logKeys[2], JSON.stringify({ ...JSON.parse(snapshot.get(logKeys[2]!)!), epoch: 0 })],
      ] as const) {
        const store = stores.restore(snapshot);
        if (!key) throw new Error("Missing damage fixture");
        if (replacement === undefined) expect(await store.destroy(key)).toBe(true);
        else {
          expect(replacement).not.toBe(snapshot.get(key));
          await store.tamper(key, replacement);
        }
        const ledger = host(h, store, await h.w.witness.clone());
        await expect(ledger.reconstruct(), name).rejects.toBeInstanceOf(RecoveryFailClosedError);
      }
    });
  });

  describe("Drill 10: stale replicas", () => {
    it("rejects Log A missing the final withdrawal when Witness B is current", async () => {
      const h = await buildHistory();
      const currentWitness = await h.w.witness.clone();
      await destroyOriginalPlane(h.w);
      const recovery = host(h, stores.restore(h.staleLogA), currentWitness).reconstruct();
      await expect(recovery).rejects.toBeInstanceOf(RecoveryFailClosedError);
      await expect(recovery).rejects.toThrow(/truncated behind Witness B/);
    });

    it("current Log A grants no extra fixture cards at any captured witness head or the empty head", async () => {
      const h = await buildHistory();
      const truthPlays = resolveAll(await h.w.ledger.reconstruct(), h);
      expect(truthPlays).toEqual(expectedTruth(h));
      const snapshot = await h.w.logA.snapshot();
      const heads: Array<WitnessHead | null> = [null, ...h.w.witness.history];
      expect(heads.length).toBeGreaterThan(20);
      await destroyOriginalPlane(h.w);

      let restoredOk = 0;
      let moreRestrictive = 0;
      for (const head of heads) {
        const witness = stores.witness();
        await witness.forceHead(head ? { ...head } : null);
        const recovery = host(h, stores.restore(snapshot), witness).reconstruct();
        if ((head?.seq ?? 0) < h.coveredSeq) {
          await expect(recovery).rejects.toBeInstanceOf(RecoveryFailClosedError);
          await expect(recovery).rejects.toThrow("Invalid baseline checkpoint");
          continue;
        }
        const state = await recovery;
        restoredOk += 1;
        const plays = resolveAll(state, h);
        for (const [card, play] of Object.entries(plays)) {
          if (play.allowed) {
            expect(truthPlays[card]?.allowed, `witness seq ${head?.seq ?? 0}: ${card}`).toBe(true);
          } else if (truthPlays[card]?.allowed) {
            moreRestrictive += 1;
          }
        }
        // Check denials for both formats, including withdrawals beyond the witness.
        for (const format of URL_FORMATS) {
          for (const cardClass of ["late_withdrawn", "withdrawn", "withdrawn_copy", "deleted_order"]) {
            expect(plays[`${cardClass}/${format}`]?.allowed, `witness seq ${head?.seq ?? 0}: ${cardClass}`).toBe(false);
          }
        }
      }
      expect(restoredOk).toBeGreaterThan(20);
      expect(restoredOk).toBeLessThan(heads.length);
      expect(moreRestrictive).toBeGreaterThan(0); // stale witnesses really were stale
      evidence.stale_witness = { witness_heads_tried: heads.length, restored: restoredOk, expansions: 0 };
    }, 60_000);

    it("matching stale replicas still grant the edition withdrawn after capture", async () => {
      const h = await buildHistory();
      const truth = await h.w.ledger.reconstruct();
      expect(resolvePlay(truth, { editionId: ED.late }).allowed).toBe(false);
      const stale = await host(h, stores.restore(h.staleLogA), h.staleWitness).reconstruct();
      expect(resolvePlay(stale, { editionId: ED.late })).toEqual({ allowed: true, reason: "active" });
      expect(resolvePlay(stale, { editionId: ED.withdrawn }).allowed).toBe(false);
      expect(stale.logASeq).toBe(truth.logASeq - 1);
      expect(stale.witnessedSeq).toBe(stale.logASeq);
    });

    it("the earlier replica grants until the missing withdrawal is witnessed, then fails closed", async () => {
      const w = makeWorld({ stores });
      const replica = async () =>
        new TwoPhaseLedger(stores.restore(replicaBefore), await w.witness.clone(), { cipher: w.cipher });
      await grant(w.ledger, "publish-generic", "EDITION_POINTER_SET", pointerPayload(ED.generic));
      const replicaBefore = await w.logA.snapshot();
      w.witness.unavailable = true;
      const res = await w.ledger.recordRestriction({
        epoch: 1, op_id: "withdraw-unwitnessed", op_type: "WITHDRAW_EDITION",
        payload: { edition_id: ED.generic },
      });
      expect(res.witnessed).toBe(false);
      w.witness.unavailable = false;
      expect(resolvePlay(await w.ledger.reconstruct(), { editionId: ED.generic }).allowed).toBe(false);
      expect(resolvePlay(await (await replica()).reconstruct(), { editionId: ED.generic }).allowed).toBe(true);
      await w.ledger.witnessEntry(res.entry);
      await expect((await replica()).reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    });
  });

  describe("Drill 10: physical-device scan matrix (plan and expected outcomes only)", () => {
    it("covers every device class x card class x URL format, each row naming the tested credential hash", async () => {
      const { h, state } = await restoredState();
      const rows = buildScanMatrix(state, h);
      matrixForEvidence = rows;

      expect(rows).toHaveLength(120);
      expect(new Set(DEVICES).size).toBe(10);
      expect(new Set(rows.map(r => r.credential_hash)).size).toBe(12);
      const expected = {
        active: "active", personalized: "active", legacy: "active",
        withdrawn: "withdrawn_edition", withdrawn_copy: "withdrawn_copy", deleted_order: "unavailable",
      };
      for (const device of DEVICES) {
        for (const [cardClass, reason] of Object.entries(expected)) {
          for (const format of ["legacy", "current"]) {
            const card = h.cards.find(c => c.name === cardClass + "/" + format)!;
            const matches = rows.filter(r => r.device === device && r.card_class === cardClass && r.url_format === format);
            expect(matches).toEqual([{
              device, card_class: cardClass, url_format: format, credential_hash: card.tuple.credential_hash,
              expected_allowed: reason === "active", expected_reason: reason, physical_scan: "not_run",
            }]);
          }
        }
      }

      const emitted = JSON.stringify(rows);
      expect(emitted.includes(SCAN_HOST)).toBe(false);
      for (const c of h.cards) {
        const parsed = parseScanUrl(c.url);
        const credential = parsed?.format === "legacy" ? parsed.code : parsed?.secret;
        expect(credential, c.name).toBeDefined();
        expect(emitted.includes(credential ?? ""), c.name).toBe(false);
      }

      evidence.scan_matrix = {
        rows: rows.length, devices: DEVICES.length, card_classes: MATRIX_CARD_CLASSES.length,
        url_formats: URL_FORMATS.length, physical_scans_run: 0,
      };
    });
  });
}
