import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";
import { privateDrill } from "./private.js";
import { edgeStore, requests } from "./stores.js";

type Row = { credential_hash: string; edition_id: string; bundle_sha256: string; withdrawn: boolean };

export async function verifyEdge(ledger: { epoch: number; seq: number }, rows: Row[]) {
  const base = new URL(process.env.EDGE_PUBLIC_BASE_URL!);
  assert(base.protocol === "https:" && !base.username && !base.password && !/[?#]/.test(base.href));
  const prefix = process.env.RAPT_STORE_PREFIX + "providers/drill-10/";
  const edge = edgeStore(prefix);
  const generation = 1;
  const cards = rows.map(({ credential_hash, edition_id, bundle_sha256, withdrawn }) => ({
    copy_id: credential_hash, edition_id, bundle_sha256, design_id: "design-" + edition_id,
    state: withdrawn ? "withdrawn_edition" : "allowed", release_epoch: 1, publication_rev: 1,
    min_shell_version: "1.0.0", bundle_url: base.href.replace(/\/+$/, "") + "/" + prefix + "bundles/" + edition_id,
  }));
  // Never adopt or clear an earlier publisher's objects.
  assert.deepEqual(await edge.store.list(""), []);
  try {
    for (const card of cards) {
      if (card.state === "allowed") await edge.store.putIfAbsent("bundles/" + card.edition_id, card.edition_id);
    }
    const result = await privateDrill("edge", { prefix, generation, ledger, cards }, requests);
    const answer = z.object({
      warnings: z.object({}).strict(),
      cards: z.array(z.object({
        copy_id: z.string(), requests: z.number().int().positive().safe(),
      }).passthrough()).length(cards.length),
    }).strict().parse(result);
    for (const card of cards) {
      const scan = answer.cards.find(c => c.copy_id === card.copy_id);
      assert(scan);
      const allowed = card.state === "allowed";
      assert.deepEqual(scan, {
        copy_id: card.copy_id, edition_id: card.edition_id, allowed, detail: null,
        reason: allowed ? "active" : card.state, bundle_sha256: allowed ? card.bundle_sha256 : null,
        generation, ledger, requests: scan.requests,
      });
      if (!allowed) continue;
      // Use the trusted request URL. Hash the bytes a player receives.
      const response = await edge.fetch(new Request(card.bundle_url, {
        redirect: "error", signal: AbortSignal.timeout(10_000), cache: "no-store",
      }));
      assert.equal(response.status, 200);
      const hash = createHash("sha256");
      let length = 0;
      assert(response.body);
      for await (const chunk of response.body) {
        length += chunk.length;
        assert(length <= Buffer.byteLength(card.edition_id));
        hash.update(chunk);
      }
      assert.equal(hash.digest("hex"), card.bundle_sha256);
    }
    return { restored_restrictions_enforced: true, allowed_scan_resolves: true };
  } finally {
    await edge.clear();
  }
}
