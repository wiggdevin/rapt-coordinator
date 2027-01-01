import { sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { LogAEntrySchema, type LogAEntry } from "../contract/jan-v1-contract.js";
import { parseBaseline, type SerializedBaselineSnapshot } from "./baseline.js";
import { LedgerIntegrityError, RecoveryFailClosedError } from "./errors.js";
import { mapReads } from "./parallel.js";
import { decode, entryKey } from "./protocol.js";
import { canonicalJson, sha256Hex, PreconditionFailedError, type ConditionalObjectStore, type PayloadCipher, type ReconstructedLedgerState } from "./wal.js";

/** The trust root and ledger identity are provisioned outside both stores. */
export interface CheckpointKeys {
  readonly ledgerId: string;
  readonly publicKey: KeyObject;
  readonly privateKey?: KeyObject;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifest = z.object({
  format: z.literal("rapt-checkpoint-v1"),
  ledgerId: z.string().min(1),
  op_id: z.string().min(1),
  epoch: z.number().int().safe().nonnegative(),
  checkpoint_seq: z.number().int().safe().nonnegative(),
  head: digest,
  chunks: z.array(digest).min(1),
  signature: z.string(),
}).strict();
export type SignedManifest = z.infer<typeof manifest>;

const positions = z.array(z.tuple([z.string(), z.number().int().safe().positive()]));
const refs = z.array(z.tuple([z.string(), z.number().int().safe().positive(), digest]));
type Index = Map<string, { seq: number; hash: string }>;
export interface OperationIndex {
  proposed: Index;
  decided: Index;
  restricted: Index;
}

export function indexEntry(index: OperationIndex, entry: LogAEntry) {
  const map = entry.kind === "PROPOSE" ? index.proposed : entry.kind === "RESTRICT" ? index.restricted : index.decided;
  map.set(entry.op_id, { seq: entry.seq, hash: entry.entry_hash });
}

function encode(index: Index) {
  return Array.from(index, ([id, { seq, hash }]) => [id, seq, hash]);
}

function restoreIndex(rows: z.infer<typeof refs>): Index {
  return new Map(rows.map(([id, seq, hash]) => [id, { seq, hash }]));
}

const image = z.object({
  snapshot: z.record(z.unknown()),
  proposed: refs, decided: refs, restricted: refs,
  open: z.array(LogAEntrySchema),
  editions: positions,
  copies: positions,
}).strict();

export interface Checkpoint {
  snapshot: SerializedBaselineSnapshot;
  operations: OperationIndex;
  open: LogAEntry[];
  editions: Map<string, number>;
  copies: Map<string, number>;
  head: string;
}

const hint = z.object({
  proposal: z.number().int().positive().safe(),
  commit: z.number().int().positive().safe(),
  hash: digest,
}).strict();
const hintKey = "checkpoint-index/latest.json";
const chunkKey = (hash: string) => "checkpoint-segments/" + hash;
const chunkContext = (op_id: string, epoch: number, index: number) =>
  ({ op_id, epoch, op_type: "CHECKPOINT_SEGMENT_" + index });

function invalid(): never {
  throw new LedgerIntegrityError("Invalid signed checkpoint");
}

/** A sound checkpoint that covers more than B was seen to hold. Either B lost records, or the checkpoint is newer than that look at B. */
export class UncoveredCheckpointError extends LedgerIntegrityError {
  constructor(readonly seq: number, readonly head: string) { super("Invalid signed checkpoint"); }
}

export function serialize(cur: ReconstructedLedgerState): SerializedBaselineSnapshot {
  return {
    checkpoint_seq: cur.witnessedSeq,
    epoch: cur.epoch,
    withdrawnEditions: [...cur.withdrawnEditions].sort(),
    withdrawnCopies: [...cur.withdrawnCopies].sort(),
    deletedOrders: [...cur.deletedOrders].sort(),
    consumedApprovals: [...cur.consumedApprovals].sort(),
    editions: [...cur.editions.values()],
    batches: [...cur.batches.entries()],
    credentialMappings: [...cur.credentialMappings.entries()],
  };
}

export function capture(snapshot: SerializedBaselineSnapshot, entries: LogAEntry[]): Checkpoint {
  const open = new Map<string, LogAEntry>();
  const editions = new Map<string, number>();
  const copies = new Map<string, number>();
  const operations: OperationIndex = { proposed: new Map(), decided: new Map(), restricted: new Map() };
  for (const e of entries) {
    indexEntry(operations, e);
    if (e.kind === "PROPOSE") open.set(e.op_id, e);
    if (e.kind === "COMMIT" || e.kind === "ABORT") open.delete(e.op_id);
    if (e.op_type === "WITHDRAW_EDITION") editions.set(String(e.payload?.edition_id), e.seq);
    if (e.op_type === "WITHDRAW_COPY") copies.set(String(e.payload?.copy_id), e.seq);
  }
  return { snapshot, head: entries.at(-1)?.entry_hash ?? "0".repeat(64), open: [...open.values()], editions, copies, operations };
}

export class Checkpoints {
  readonly #keys: CheckpointKeys;
  /** What `verify` met and no full read has found in both stores since. */
  readonly uncovered = new Map<string, UncoveredCheckpointError>();
  // Two base64 encodings (binary slice, then AES envelope) still fit below 4 MiB.
  protected readonly segmentBytes: number = 2 * 1024 * 1024;

  constructor(private readonly log: ConditionalObjectStore, private readonly cipher: PayloadCipher, keys: CheckpointKeys,
    private readonly warnSegments?: (sequence: number, count: number) => void) {
    if (!keys.ledgerId.trim() || keys.publicKey.type !== "public" || keys.publicKey.asymmetricKeyType !== "ed25519" ||
        (keys.privateKey && (keys.privateKey.type !== "private" || keys.privateKey.asymmetricKeyType !== "ed25519"))) invalid();
    this.#keys = { ...keys };
  }

  private checkSegments(sequence: number, count: number) {
    if (count >= 32) this.warnSegments?.(sequence, count);
    if (count > 64) throw new RecoveryFailClosedError("Checkpoint exceeds 64 supported segments");
  }

  // Register before the irrevocable mutex. A crash between these writes
  // leaves a harmless candidate. Remove it only after witnessing the decision.
  async track(id: string) {
    try { await this.log.putIfAbsent("pending/" + id + ".json", "pending"); }
    catch (error) { if (!(error instanceof PreconditionFailedError)) throw error; }
  }

  async retire(id: string) {
    const key = "pending/" + id + ".json";
    const marker = await this.log.get(key);
    if (marker) await this.log.deleteIfMatch(key, marker.etag);
  }

  async latest() {
    const obj = await this.log.get(hintKey);
    if (!obj) return;
    try { return hint.parse(JSON.parse(obj.body)); } catch { return invalid(); }
  }

  /** The records that a locator names, if they are a checkpoint and its commit. Whether the log holds them is for the caller to check. */
  async named(body?: string): Promise<{ proposal: LogAEntry; commit: LogAEntry } | undefined> {
    body ??= (await this.log.get(hintKey))?.body;
    if (body === undefined) return;
    let parsed: z.infer<typeof hint>;
    try { parsed = hint.parse(JSON.parse(body)); } catch { return; }
    const [proposal, commit] = await mapReads([parsed.proposal, parsed.commit], async seq => {
      const obj = await this.log.get(entryKey(seq));
      try { return obj ? decode(obj.body) : undefined; } catch { return; }
    });
    if (proposal?.kind !== "PROPOSE" || proposal.op_type !== "BASELINE_CHECKPOINT" || proposal.seq !== parsed.proposal ||
        commit?.kind !== "COMMIT" || commit.seq !== parsed.commit || commit.entry_hash !== parsed.hash ||
        commit.ref_seq !== proposal.seq || commit.op_id !== proposal.op_id) return;
    return { proposal, commit };
  }

  async publish(proposal: number, commit: LogAEntry) {
    const body = canonicalJson({ proposal, commit: commit.seq, hash: commit.entry_hash });
    const old = await this.log.get(hintKey);
    if (!old) await this.log.putIfAbsent(hintKey, body);
    else {
      let previous;
      try { previous = hint.parse(JSON.parse(old.body)); } catch { /* replace a broken hint */ }
      // A later one stays, unless it names something that is no checkpoint. Nothing else would ever replace that.
      if (!previous || previous.commit < commit.seq || (previous.commit > commit.seq && !await this.named(old.body))) await this.log.putIfMatch(hintKey, body, old.etag);
    }
  }

  async prepare(snapshot: SerializedBaselineSnapshot, entries: LogAEntry[], op_id: string, epoch: number, superseded?: Set<string>) {
    const { privateKey, ledgerId } = this.#keys;
    if (!privateKey) throw new RecoveryFailClosedError("Checkpoint signing key required");
    const { open, editions, copies, operations } = capture(snapshot, entries);
    const data = Buffer.from(JSON.stringify({ snapshot, proposed: encode(operations.proposed),
      decided: encode(operations.decided), restricted: encode(operations.restricted), open: open.filter(e => !superseded?.has(e.op_id)),
      editions: [...editions], copies: [...copies] }));
    const chunks: string[] = [];
    const size = this.segmentBytes;
    this.checkSegments(snapshot.checkpoint_seq, Math.ceil(data.length / size));
    for (let i = 0; i < data.length; i += size) {
      const body = this.cipher.encrypt(JSON.stringify(data.subarray(i, i + size).toString("base64")), chunkContext(op_id, epoch, chunks.length));
      if (Buffer.byteLength(body) > 4 * 1024 * 1024) invalid();
      const hash = sha256Hex(body);
      const key = chunkKey(hash);
      try { await this.log.putIfAbsent(key, body); } catch (error) {
        if (!(error instanceof PreconditionFailedError) || (await this.log.get(key))?.body !== body) throw error;
      }
      chunks.push(hash);
    }
    const fields = { format: "rapt-checkpoint-v1", ledgerId, op_id, epoch,
      checkpoint_seq: snapshot.checkpoint_seq, head: entries.at(-1)?.entry_hash ?? "0".repeat(64), chunks };
    const bytes = Buffer.from(canonicalJson(fields));
    const signature = sign(null, bytes, privateKey);
    if (!verify(null, bytes, this.#keys.publicKey, signature)) invalid();
    return { ...fields, signature: signature.toString("base64") };
  }

  /** Checks who signed a checkpoint and what it covers, without its segments. */
  verify(payload: unknown, proposal: LogAEntry, witnessedSeq: number): SignedManifest {
    const parsed = manifest.safeParse(payload);
    if (!parsed.success) invalid();
    const { signature, ...fields } = parsed.data;
    const { op_id, epoch, chunks, head, checkpoint_seq } = fields;
    if (fields.ledgerId !== this.#keys.ledgerId || op_id !== proposal.op_id || epoch !== proposal.epoch ||
        checkpoint_seq >= proposal.seq ||
        !verify(null, Buffer.from(canonicalJson(fields)), this.#keys.publicKey, Buffer.from(signature, "base64"))) invalid();
    if (checkpoint_seq > witnessedSeq) {
      const error = new UncoveredCheckpointError(checkpoint_seq, head);
      this.uncovered.set(`${checkpoint_seq}:${head}`, error);
      throw error;
    }
    this.checkSegments(checkpoint_seq, chunks.length);
    return parsed.data;
  }

  /** Every segment must still be there. Its contents are only checked by `restore`. */
  async requireSegments(manifests: SignedManifest[]) {
    if (!manifests.length) return;
    const stored = new Set((await this.log.listObjects!(chunkKey(""))).map(({ key }) => key));
    for (const key of manifests.flatMap(({ chunks }) => chunks.map(chunkKey))) {
      // A failed check fences the ledger, so one incomplete listing is not enough.
      if (!stored.has(key) && !await this.log.get(key)) invalid();
    }
  }

  async load(payload: unknown, proposal: LogAEntry, witnessedSeq: number): Promise<Checkpoint> {
    return this.restore(this.verify(payload, proposal, witnessedSeq), proposal, witnessedSeq);
  }

  /** Downloads the image of a manifest that `verify` returned for the same proposal. */
  async restore({ op_id, epoch, chunks, head, checkpoint_seq }: SignedManifest, proposal: LogAEntry, witnessedSeq: number): Promise<Checkpoint> {
    const parts = await mapReads(chunks, async (hash, index) => {
      const obj = await this.log.get(chunkKey(hash));
      if (!obj || Buffer.byteLength(obj.body) > 4 * 1024 * 1024 || sha256Hex(obj.body) !== hash) invalid();
      const text = this.cipher.decrypt(obj.body, chunkContext(op_id, epoch, index));
      try { return Buffer.from(JSON.parse(text) as string, "base64"); } catch { return invalid(); }
    });
    try {
      const restored = image.parse(JSON.parse(Buffer.concat(parts).toString("utf8")));
      const snapshot = parseBaseline(restored.snapshot, proposal.seq, witnessedSeq);
      if (snapshot.checkpoint_seq !== checkpoint_seq) invalid();
      return { snapshot, head, operations: { proposed: restoreIndex(restored.proposed),
        decided: restoreIndex(restored.decided), restricted: restoreIndex(restored.restricted) }, open: restored.open,
        editions: new Map(restored.editions), copies: new Map(restored.copies) };
    } catch { return invalid(); }
  }
}
