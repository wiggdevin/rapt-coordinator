import { z } from "zod";
import type { LogAEntry } from "../contract/jan-v1-contract.js";
import { PreconditionFailedError, RecoveryFailClosedError, SupersededByEpochError, canonicalJson, sha256Hex, type TwoPhaseLedger } from "../ledger/wal.js";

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

/** A grant under one of its names. */
type Attempt = { op_id: string; op_type: CardGrant["opType"]; payload: CardGrant["payload"] };

/** Decisions one call may lose. Each needs an epoch that began within the moment between two writes of one grant. */
const MAX_VOIDED = 10;
const REMEMBERED = 50_000;

/** Gives rapt-private's worker the ledger, as its `CardLedgerPort`. See docs/cards/README.md. */
export class CardLedger {
  /** Grants that are final, by operation, with a digest of what was granted. They count for as long as the ledger is not fenced. */
  private readonly final = new Map<string, string>();
  private readonly running = new Map<string, Promise<void>>();
  private pause = Promise.resolve();

  /** `onFailure` gets the grant's id and the class of the error, and nothing it said. */
  constructor(
    private readonly ledger: Pick<TwoPhaseLedger, "checkGrant" | "findGrant" | "getProposalPayload" | "proposeGrant" | "commitGrant" |
      "getDecisionOutcome" | "reconcilePendingDecisions">,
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
    if (this.final.get(grant.opId) !== digest) await this.join(grant, digest);
    try {
      // Also after the wait: the ledger may have been fenced meanwhile.
      await this.ledger.checkGrant();
    } catch (error) {
      this.report(grant.opId, error);
      throw error;
    }
  }

  /**
   * Runs `work` while no grant of this process is halfway recorded: those under way end first, and new ones wait. After `ms` they
   * go on in any case.
   */
  async quietly<T>(work: () => Promise<T>, ms = 60_000): Promise<T> {
    let resume!: () => void;
    const pause = this.pause = new Promise<void>((resolve) => { resume = resolve; });
    const timer = setTimeout(resume, ms);
    try {
      await Promise.race([Promise.allSettled(this.running.values()), pause]);
      return await work();
    } finally {
      clearTimeout(timer);
      resume();
    }
  }

  /**
   * The worker stops waiting after ten seconds and comes back. The first call goes on until then, and the next one joins it.
   * It always ends, because the stores cut off every request and give each one a fixed number of tries.
   */
  private async join(grant: CardGrant, digest: string): Promise<void> {
    const key = `${grant.opId} ${digest}`;
    let work = this.running.get(key);
    if (!work) {
      work = this.pause.then(() => this.grant(grant)).then(() => this.remember(grant.opId, digest), (error: unknown) => {
        this.report(grant.opId, error);
        throw error;
      }).finally(() => this.running.delete(key));
      this.running.set(key, work);
    }
    return work;
  }

  private async grant({ opId, opType, payload }: CardGrant): Promise<void> {
    let voided = 0;
    for (let attempt = 1; voided < MAX_VOIDED; attempt++) {
      const op_id = attempt === 1 ? opId : `${opId}.${attempt}`;
      const result = await this.tryGrant({ op_id, op_type: opType, payload });
      if (result === "final") return;
      // One that was void already costs nothing, or ten of them would stop this grant for good.
      if (result === "voided") voided++;
    }
    throw new RecoveryFailClosedError("Every try of this grant is void");
  }

  /** `void` and `voided` are forever: found so, or made so during this call. */
  private async tryGrant(grant: Attempt): Promise<"final" | "void" | "voided"> {
    const { op_id } = grant;
    const { proposal, epoch, witnessedSeq } = await this.ledger.findGrant(op_id);
    if (proposal) {
      await this.requireSame(grant, proposal);
      if (await this.isVoid(grant)) return "void";
    }
    try {
      // A proposal that B has not seen is proposed again, and is found only under its own epoch. A new one gets the current
      // epoch: a higher one would raise the ledger's.
      const { seq } = proposal && proposal.seq <= witnessedSeq ? proposal
        : (await this.ledger.proposeGrant({ ...grant, epoch: proposal?.epoch ?? epoch })).entry;
      const { witnessed } = await this.ledger.commitGrant({ epoch, op_id, ref_seq: seq });
      if (!witnessed) throw new RecoveryFailClosedError("Grant is not witnessed yet");
      return "final";
    } catch (error) {
      // An epoch that began before the decision was sealed leaves the operation usable. After it, the decision is void.
      if (error instanceof SupersededByEpochError && await this.isVoid(grant)) return "voided";
      throw error;
    }
  }

  private async requireSame({ op_id, op_type, payload }: Attempt, proposal: LogAEntry): Promise<void> {
    if (proposal.op_type !== op_type || canonicalJson(await this.ledger.getProposalPayload(op_id)) !== canonicalJson(payload)) {
      throw new PreconditionFailedError("Conflicting contents under this grant's name");
    }
  }

  /**
   * Whether an epoch has voided the decision for good. Log A can still lose an epoch that B has not seen. The old decision would
   * count again then, next to its successor: one card granted twice. So B has to have seen the epoch, and one reading has to show
   * both that and a log without the decision. Two readings could miss an epoch that was lost and began again in between.
   */
  private async isVoid(grant: Attempt): Promise<boolean> {
    const outcome = await this.ledger.getDecisionOutcome(grant.op_id);
    if (outcome.status !== "superseded") return false;
    const { proposal, decided, witnessedEpoch } = await this.ledger.findGrant(grant.op_id);
    if (decided) return false;
    // Another worker may have proposed it just now. What follows a void grant must be the same card.
    if (proposal) await this.requireSame(grant, proposal);
    if (witnessedEpoch >= outcome.epoch) return true;
    await this.ledger.reconcilePendingDecisions(outcome.epoch);
    throw new RecoveryFailClosedError("The epoch that voids this grant was not witnessed yet");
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
