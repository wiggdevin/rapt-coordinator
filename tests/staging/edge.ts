import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { privateDrill } from "./private.js";
import { edgeStore, requests, resetResponse } from "./stores.js";

type Row = { credential_hash: string; edition_id: string; bundle_sha256: string; withdrawn: boolean };

export class EdgeCleanupFailure extends Error {}

export async function verifyEdge(ledger: { epoch: number; seq: number }, rows: Row[]) {
  const base = new URL(process.env.EDGE_PUBLIC_BASE_URL!);
  assert(base.protocol === "https:" && !base.username && !base.password && !/[?#]/.test(base.href));
  const prefix = process.env.RAPT_STORE_PREFIX + "providers/drill-10/";
  const edge = edgeStore(prefix);
  const generation = 1;
  // Check the pre-checkpoint grant and the suffix withdrawal. The database
  // restore has already compared the entire four-row matrix.
  const sample = rows.filter(row => row.edition_id === "before" || row.edition_id === "late");
  assert.deepEqual(sample.map(row => row.withdrawn), [false, true]);
  const id = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
  const cards = sample.map(({ credential_hash, edition_id, bundle_sha256, withdrawn }) => ({
    copy_id: credential_hash, edition_id, bundle_sha256, design_id: "design-" + edition_id,
    state: withdrawn ? "withdrawn_edition" : "allowed", release_epoch: 1, publication_rev: 1,
    min_shell_version: "1.0.0", bundle_url: base.href.replace(/\/+$/, "") + "/" + prefix + "bundles/" + edition_id,
  }));
  for (const card of cards) {
    for (const value of [card.copy_id, card.edition_id, card.design_id]) assert.match(value, id);
  }
  try {
    await edge.clear();
    for (const card of cards) {
      if (card.state === "allowed") await edge.store.putIfAbsent("bundles/" + card.edition_id, card.edition_id);
    }
    const { result, requests: reported } = await privateDrill("edge", { prefix, generation, ledger, cards }, requests);
    const answer = z.object({
      warnings: z.object({}).strict(),
      cards: z.array(z.object({
        copy_id: z.string(), requests: z.number().int().min(2).safe(),
      }).passthrough()).length(cards.length),
    }).strict().parse(result);
    // Four public reads plus the bucket operations including head readback.
    assert(reported >= 5 + answer.cards.reduce((sum, c) => sum + c.requests, 0));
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
      const signal = AbortSignal.timeout(10_000);
      const get = () => edge.fetch(new Request(card.bundle_url, { redirect: "error", signal, cache: "no-store" }));
      let response = await get();
      if (response.status === 429) {
        const seconds = response.headers.get("retry-after") ?? "1";
        await response.body?.cancel();
        assert(/^\d+$/.test(seconds) && Number(seconds) <= 2);
        await sleep(Math.max(250, Number(seconds) * 1000), undefined, { signal });
        response = await get();
        if (response.status === 200) resetResponse();
      }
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
  } catch (cause) {
    try { await edge.clear(); }
    catch { throw new EdgeCleanupFailure("edge cleanup failed", { cause }); }
    throw cause;
  }
  await edge.clear();
  return { restored_restrictions_enforced: true, allowed_scan_resolves: true };
}
