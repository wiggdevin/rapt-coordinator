import { z } from "zod";
import { RecoveryFailClosedError, SupersededByEpochError, canonicalJson, sha256Hex, type TwoPhaseLedger } from "../ledger/wal.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,150}$/);
const grantSchema = z.discriminatedUnion("opType", [
  z.object({
    opId: id, opType: z.literal("BATCH_MINTED"),
    payload: z.object({ batch_id: id, edition_id: id, key_id: id, size: z.number().int().positive() }).strict(),
  }).strict(),
  z.object({
    opId: id, opType: z.literal("CREDENTIAL_MAPPED"),
    payload: z.object({
      credential_hash: z.string().regex(/^[a-f0-9]{64}$/), copy_id: id, order_id: id, edition_id: id, batch_id: id,
    }).strict(),
  }).strict(),
]);
/** The same shape as `CardGrant` in rapt-private (`src/cards/ledger.ts`). */
export type CardGrant = z.infer<typeof grantSchema>;

/** Each one needs an epoch that began within the moment between two writes of one grant. */
const MAX_TRIES = 10;
const REMEMBERED = 50_000;

/** Gives rapt-private's worker the ledger, as its `CardLedgerPort`. See docs/cards/README.md. */
export class CardLedger {
  /** Grants that are final, by operation, with a digest of what was granted. Final stays final, so this may be kept. */
  private readonly final = new Map<string, string>();
  private readonly running = new Map<string, Promise<void>>();

  /** `onFailure` gets the grant's id and the class of the error, and nothing it said. */
  constructor(
    private readonly ledger: Pick<TwoPhaseLedger, "findGrant" | "proposeGrant" | "commitGrant" | "getDecisionOutcome">,
    private readonly onFailure: (opId: string, failure: string) => void = () => {},
  ) {}

  /** Resolves only once the grant is committed in Log A and witnessed in B. Throws in every other case. */
  async record(input: CardGrant): Promise<void> {
    const read = grantSchema.safeParse(input);
    // Without the parser's own error, which can quote what it refused.
    if (!read.success) {
      const error = new TypeError("Not a card grant");
      this.report("unreadable", error);
      throw error;
    }
    const grant = read.data;
    const digest = sha256Hex(canonicalJson([grant.opType, grant.payload]));
    if (this.final.get(grant.opId) === digest) return;
    // The worker stops waiting after ten seconds and comes back. The first call goes on until then, and the next one joins it.
    const key = `${grant.opId} ${digest}`;
    let work = this.running.get(key);
    if (!work) {
      work = this.grant(grant).then(() => this.remember(grant.opId, digest), (error: unknown) => {
        this.report(grant.opId, error);
        throw error;
      }).finally(() => this.running.delete(key));
      this.running.set(key, work);
    }
    return work;
  }

  private async grant({ opId, opType, payload }: CardGrant): Promise<void> {
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      const op_id = attempt === 1 ? opId : `${opId}.${attempt}`;
      if (await this.tryGrant({ op_id, op_type: opType, payload })) return;
    }
    throw new RecoveryFailClosedError("Every try of this grant is void");
  }

  /** Whether the grant is final. False only if this operation is void forever. */
  private async tryGrant(grant: { op_id: string; op_type: CardGrant["opType"]; payload: CardGrant["payload"] }): Promise<boolean> {
    const { op_id } = grant;
    const { proposal, epoch } = await this.ledger.findGrant(op_id);
    try {
      // A proposal is found again only under its own epoch. A new one gets the current epoch: a higher one would raise the ledger's.
      const { entry } = await this.ledger.proposeGrant({ ...grant, epoch: proposal?.epoch ?? epoch });
      const { witnessed } = await this.ledger.commitGrant({ epoch, op_id, ref_seq: entry.seq });
      if (!witnessed) throw new RecoveryFailClosedError("Grant is not witnessed yet");
      return true;
    } catch (error) {
      // An epoch that began before the decision was sealed leaves the operation usable. After it, the decision is void.
      if (error instanceof SupersededByEpochError && (await this.ledger.getDecisionOutcome(op_id)).status === "superseded") return false;
      throw error;
    }
  }

  private remember(opId: string, digest: string): void {
    this.final.set(opId, digest);
    if (this.final.size <= REMEMBERED) return;
    for (const oldest of this.final.keys()) {
      this.final.delete(oldest);
      return;
    }
  }

  private report(opId: string, error: unknown): void {
    try {
      this.onFailure(opId, error instanceof Error ? error.constructor.name : "unknown");
    } catch { /* The caller gets the first error. */ }
  }
}
