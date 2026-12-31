import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { expect, vi } from "vitest";
import { PlaneCDatabase } from "../../../rapt-private/dist/db/client.js";
import { PostgresDeletionStore } from "../../../rapt-private/dist/db/deletion-store.js";
import { runMigrations } from "../../../rapt-private/dist/db/migrate.js";
import {
  InMemoryMediaBucket, RaceFreeDeletionFence, isSendableDeletionReceipt, mediaPrefixesFor,
} from "../../../rapt-private/dist/deletion/fence.js";
import type { ChaosWorld } from "../support/index.js";

export type Race = "terminal" | "upload" | "promotion" | "sweeps" | "lost" | "outage" | "vendor";

// Only the private fixture database has a movable clock. No changes to the provider database.
export async function privateRace(race: Race, world: ChaosWorld, orderId: string, ticketId: string) {
  const port = process.env.RAPT_TEST_PG_PORT ?? process.env.PGPORT;
  if (!port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("Missing loopback Postgres");
  const config = { host: "127.0.0.1", port: Number(port), user: "postgres" };
  const name = "race_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ ...config, database: "postgres" });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    try {
      const connection = { ...config, database: name };
      await runMigrations(connection);
      const database = new PlaneCDatabase({ ...connection, options: "-c role=rapt_app" });
      const clock = new Client(connection);
      try {
        await clock.connect();
        await clock.query(`CREATE TABLE test_clock (at_time timestamptz);
          GRANT SELECT ON test_clock TO rapt_app;
          INSERT INTO test_clock VALUES (now());
          CREATE OR REPLACE FUNCTION rapt_deletion_clock() RETURNS timestamptz LANGUAGE SQL VOLATILE
          SET search_path = pg_catalog, public, pg_temp AS 'select at_time from test_clock'`);
        const sync = async () => { await clock.query("UPDATE test_clock SET at_time = $1", [world.clock.now()]); };
        await sync();
        await exercise(race, world, orderId, ticketId, database, sync);
      } finally {
        await Promise.all([clock.end(), database.close()]);
      }
    } finally { await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); }
  } finally { await admin.end(); }
}

async function exercise(race: Race, world: ChaosWorld, orderId: string, ticketId: string,
  database: PlaneCDatabase, sync: () => Promise<void>) {
  const media = new InMemoryMediaBucket(world.clock.now);
  const versions = new InMemoryMediaBucket(world.clock.now, { keepsVersions: true });
  const store = new PostgresDeletionStore(database, async (id, generation) => {
    expect([id, generation]).toEqual([orderId, 2]);
    const { entry, witnessed } = await world.newLedger().recordRestriction({
      epoch: 1, op_id: "delete-fixture-8", op_type: "DELETE_ORDER", payload: { order_id: id, generation },
    });
    if (!witnessed) throw new Error("Unwitnessed deletion");
    return { ledgerSeq: entry.seq, headHash: entry.entry_hash };
  });
  const fence = new RaceFreeDeletionFence({ media, others: [versions] }, store);
  await fence.registerActiveOrder(orderId);
  const advance = async (ms: number) => { world.clock.advance(ms); await sync(); };
  const begin = () => fence.initiateDeletion(orderId);
  const finish = () => fence.finalizeSweepAndIssueReceipt({ orderId });
  const grant = await fence.issueSingleKeyStagingGrant(orderId, 1);
  const promotion = { orderId, jobGeneration: 1, stagingKey: grant.key, finalFilename: "photo.jpg" };
  const copy = { copyId: ticketId, kind: "print_vendor" as const };
  if (race === "vendor") {
    for (const external of [copy, { copyId: "ai", kind: "ai_vendor" as const },
      { copyId: "download", kind: "downloaded_print_composite" as const }]) {
      expect(await store.authorizeExternalCopy({ ...external, orderId, generation: 1 })).toEqual({ ok: true });
    }
  }
  if (race === "sweeps") {
    for (const prefix of mediaPrefixesFor(orderId)) {
      const key = prefix + "one";
      await media.putObject(key, "original");
      await versions.putObject(key, "v1");
      await versions.putObject(key, "v2");
      await versions.deleteObject(key);
      versions.startMultipartUpload(key);
      media.startMultipartUpload(key);
    }
  }
  if (race === "lost" || race === "outage") {
    if (race === "lost") world.witness.failNextCommits(1);
    else world.witness.unavailable = true;
    await expect(begin()).rejects.toThrow("Unwitnessed deletion");
    await store.closeExternalCopies({ orderId, copies: [] });
    await advance(fence.deletionHorizonMs);
    if (race === "outage") await expect(finish()).rejects.toThrow();
    const history = await store.listReceiptRevisions(orderId);
    expect(history).toMatchObject([{ revision: 1, status: "PROVISIONAL" }]);
    expect(isSendableDeletionReceipt(history[0]!)).toBe(false);
    expect(await store.listSweeps(orderId)).toEqual([]);
    expect(await store.getOrder(orderId)).toMatchObject({ deletionState: "DELETING", durableDeleteRecorded: false });
    world.witness.unavailable = false;
  }

  if (race === "promotion") {
    const { etag } = await media.putObject(grant.key, "verified", grant.expiresAtMs);
    // Pause after the provider has read the source, before its copy lands.
    vi.spyOn(media, "copyObject").mockImplementationOnce(async (source, target, condition) => {
      expect(await media.headObject(source)).toEqual({ etag: condition.sourceEtag });
      expect(await store.listPromotions(orderId)).toHaveLength(1);
      await begin();
      await store.closeExternalCopies({ orderId, copies: [] });
      await advance(fence.deletionHorizonMs + 1);
      await expect(finish()).rejects.toMatchObject({ code: "promotions_in_flight" });
      await media.putObject(target, "verified");
      return { copied: true };
    });
    expect(await fence.promoteStagingToFinal({ ...promotion, verifiedEtag: etag })).toEqual({ promoted: true });
    expect(await store.listPromotions(orderId)).toEqual([]);
    expect(await media.keys()).toEqual(["orders/" + orderId + "/photo.jpg"]);
  } else {
    if (race === "upload") await advance(grant.expiresAtMs - world.clock.now().getTime() - 1);
    if (race === "terminal") {
      const results = await Promise.all([begin(), begin(), begin()]);
      for (const result of results) expect(result).toMatchObject({ deletionState: "DELETING", orderGeneration: 2 });
      await expect(fence.issueSingleKeyStagingGrant(orderId, 2)).rejects.toThrow();
      expect(await store.authorizeExternalCopy({ ...copy, orderId, generation: 1 })).toMatchObject({ ok: false });
      expect(await fence.promoteStagingToFinal({ ...promotion, verifiedEtag: '"old"' })).toMatchObject({ promoted: false });
    } else await begin();
    await store.closeExternalCopies({ orderId, copies: race === "vendor" ? [copy] : [] });
    expect(await media.keys()).toEqual([]);
    expect(await versions.keys()).toEqual([]);
    if (race === "upload") {
      await advance(2);
      await expect(media.putObject(grant.key, "new", grant.expiresAtMs)).rejects.toThrow("expired");
      await media.putObject(grant.key, "completion of admitted transfer");
      await expect(finish()).rejects.toMatchObject({ code: "horizon_not_passed" });
      expect(await media.keys()).toEqual([grant.key]);
    }
    if (race === "sweeps") {
      await versions.putObject("tmp/" + orderId + "/late", "v3");
      media.startMultipartUpload(grant.key);
    }
    await advance(fence.deletionHorizonMs);
  }
  const receipt = await finish();
  expect(await store.listSweeps(orderId)).toEqual(expect.arrayContaining(["first", "second"].map(kind =>
    expect.objectContaining({ kind, result: expect.objectContaining({ leftovers: 0 }) }))));
  expect(await media.keys()).toEqual([]);
  expect(await versions.keys()).toEqual([]);
  expect(await store.getOrder(orderId)).toMatchObject({ deletionState: "DELETED", orderGeneration: 2, durableDeleteRecorded: true });
  await expect(fence.registerActiveOrder(orderId)).rejects.toThrow("terminal");
  if (race === "vendor") {
    expect(receipt).toMatchObject({ status: "PROVISIONAL", externalCopies: { print_vendor: "outstanding" } });
    for (const copyId of ["ai", "download"]) {
      expect(await fence.confirmExternalDeletion({ orderId, copyId, confirmedBy: "fixture", evidenceRef: copyId }))
        .toMatchObject({ status: "PROVISIONAL", externalCopies: { print_vendor: "outstanding" } });
    }
    expect((await finish()).status).toBe("PROVISIONAL");
    const confirmed = await fence.confirmExternalDeletion({ orderId, copyId: ticketId,
      confirmedBy: "vendor-fixture", evidenceRef: "independent-confirmation" });
    expect(confirmed).toMatchObject({ status: "FINAL", externalCopies: {
      print_vendor: "confirmed", ai_vendor: "confirmed", downloaded_print_composite: "confirmed",
    } });
    const history = await store.listReceiptRevisions(orderId);
    expect(history.at(-1)).toEqual(confirmed);
    expect(history.slice(0, -1).every(r => r.status === "PROVISIONAL")).toBe(true);
  } else {
    expect(receipt.status).toBe("FINAL");
    expect(isSendableDeletionReceipt(receipt)).toBe(true);
  }
}
