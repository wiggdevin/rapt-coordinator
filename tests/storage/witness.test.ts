import { PlaintextTestCipher } from "./plaintext.js";
import { describe, expect, it } from "vitest";
import { createStoresFromEnv, readStorageConfig } from "../../src/config/index.js";
import {
  canonicalJson, InMemoryWitnessStore, PreconditionFailedError, RecoveryFailClosedError, sha256Hex,
  TwoPhaseLedger,
} from "../../src/ledger/wal.js";
import { S3Client, StorageUnavailableError } from "../../src/storage/s3.js";
import { fakeStores, runtime } from "./fakes.js";

const head = (seq: number) => ({
  seq, epoch: 1, head_hash: sha256Hex(String(seq)), updated_at: "2026-01-01T00:00:00.000Z",
});
const key = (seq: number) => `witness/${String(seq).padStart(20, "0")}.json`;
const withdrawal = {
  epoch: 1, op_id: "withdraw", op_type: "WITHDRAW_COPY" as const, payload: { copy_id: "copy" },
};

describe.each([
  { name: "memory", create: () => new InMemoryWitnessStore() },
  { name: "B2", create: () => fakeStores().witnessB },
])("$name witness", ({ create }) => {
  it("accepts exact retries and rejects a gap, a fork and a regression", async () => {
    const witness = create();
    expect(await witness.getHead()).toBeNull();
    await expect(witness.commitHead(head(2))).rejects.toThrow(/gap/);
    await witness.commitHead(head(1));
    expect(await witness.commitHead(head(1))).toEqual(head(1));
    await expect(witness.commitHead({ ...head(1), epoch: 2 })).rejects.toThrow(/fork/);
    await witness.commitHead(head(2));
    await expect(witness.commitHead(head(1))).rejects.toBeInstanceOf(PreconditionFailedError);
    expect(await witness.getHistory()).toEqual([head(1), head(2)]);
  });
});

describe("B2 version history", () => {
  it("keeps twelve concurrent plain writes, reads latest by default and pins exact versions", async () => {
    const { fake, env } = fakeStores();
    const client = new S3Client(readStorageConfig(env).b2, { ...runtime, fetch: fake.fetch });
    await Promise.all(Array.from({ length: 12 }, (_, i) => client.request("PUT", "key", { body: String(i) })));
    expect(new Set(fake.versions.map((v) => v.modified)).size).toBe(9);
    const listed = await client.list("key", true);
    expect(listed.map((v) => v.versionId)).toEqual(fake.versions.map((v) => v.id));
    expect((await client.request("GET", "key")).body).toBe(fake.versions[0]!.body);
    const oldest = fake.versions.at(-1)!;
    expect((await client.request("GET", "key", { query: { versionId: oldest.id } })).body).toBe(oldest.body);
  });

  it("reads every duplicate across pages, detecting a buried fork below a good head", async () => {
    const { fake, witnessB } = fakeStores("run/");
    const first = "run/" + key(1);
    for (let i = 0; i < 5; i++) fake.addVersion(first, canonicalJson(head(1)));
    await witnessB.commitHead(head(2));
    expect(await witnessB.getHead()).toEqual(head(2));
    expect(fake.requests.filter((r) => r.method === "GET" && r.key === first).every((r) => r.versionId)).toBe(true);
    fake.addVersion(first, canonicalJson({ ...head(1), epoch: 7 }));
    fake.versions.push(fake.versions.shift()!);
    await expect(witnessB.getHead()).rejects.toThrow(/fork/);
    await expect(witnessB.commitHead(head(3))).rejects.toThrow(/fork/);
    expect(fake.conditionalB2Writes).toBe(0);
  });

  it("finds a concurrent fork on the post-write scan", async () => {
    const { env, fake } = fakeStores();
    const { witnessB } = createStoresFromEnv(env, {
      ...runtime, fetch: async (req) => {
        const res = await fake.fetch(req);
        if (req.method === "PUT") fake.addVersion(key(1), canonicalJson({ ...head(1), epoch: 2 }));
        return res;
      },
    });
    await expect(witnessB.commitHead(head(1))).rejects.toThrow(/fork/);
    await expect(witnessB.getHead()).rejects.toThrow(/fork/);
  });

  it("detects a new version behind the listing cursor during a pinned GET", async () => {
    const { env, fake } = fakeStores();
    fake.addVersion(key(1), canonicalJson(head(1)));
    const { witnessB } = createStoresFromEnv(env, {
      ...runtime, fetch: async (req) => {
        const res = await fake.fetch(req);
        if (new URL(req.url).searchParams.has("versionId")) fake.addVersion(key(1), "", true);
        return res;
      },
    });
    await expect(witnessB.getHead()).rejects.toThrow(/delete marker/);
  });

  it("rejects a missing PUT receipt in an otherwise identical history", async () => {
    const { env, fake } = fakeStores();
    const { witnessB } = createStoresFromEnv(env, {
      ...runtime, fetch: async (req) => {
        const res = await fake.fetch(req);
        if (req.method === "PUT") fake.versions[0]!.id = "other";
        return res;
      },
    });
    await expect(witnessB.commitHead(head(1))).rejects.toThrow(/not visible/);
  });

  it("fails on a missing sequence or a delete marker hidden behind a newer version", async () => {
    const { fake, witnessB } = fakeStores();
    fake.addVersion(key(2), canonicalJson(head(2)));
    await expect(witnessB.getHead()).rejects.toThrow(/gap/);
    fake.addVersion(key(1), "", true);
    fake.addVersion(key(1), canonicalJson(head(1)));
    await expect(witnessB.getHead()).rejects.toThrow(/delete marker/);
  });

  it("fails on missing pinned versions and truncated pagination markers", async () => {
    const { env, fake } = fakeStores();
    fake.addVersion(key(1), canonicalJson(head(1)));
    const missing = createStoresFromEnv(env, {
      ...runtime, fetch: (req) => new URL(req.url).searchParams.has("versionId")
        ? Promise.resolve(new Response(null, { status: 404 })) : fake.fetch(req),
    });
    await expect(missing.witnessB.getHead()).rejects.toBeInstanceOf(RecoveryFailClosedError);
    const truncated = createStoresFromEnv(env, {
      ...runtime, fetch: async () => new Response(`<ListVersionsResult><IsTruncated>true</IsTruncated>
        <Version><Key>${key(1)}</Key><VersionId>v</VersionId></Version>
        <NextKeyMarker>${key(1)}</NextKeyMarker></ListVersionsResult>`),
    });
    await expect(truncated.witnessB.getHead()).rejects.toThrow(/pagination/);
  });

  it("allows a safe retry after a lost successful PUT response", async () => {
    const { env, fake } = fakeStores();
    const { witnessB } = createStoresFromEnv(env, {
      ...runtime, fetch: async (req) => {
        const res = await fake.fetch(req);
        if (req.method === "PUT") throw new Error("response lost");
        return res;
      },
    });
    expect(await witnessB.commitHead(head(1))).toEqual(head(1));
    expect(await witnessB.commitHead(head(1))).toEqual(head(1));
    expect(fake.versions).toHaveLength(3);
  });
});

describe("recovery", () => {
  it("checks each historical hash against Log A and rejects missing payloads", async () => {
    const { logA, witnessB, fake } = fakeStores();
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher() });
    await ledger.recordRestriction(withdrawal);
    const prop = await ledger.proposeGrant({
      epoch: 1, op_id: "undo", op_type: "REINSTATE_COPY", payload: { copy_id: "copy" },
    });
    const first = fake.versions.at(-1)!;
    const saved = first.body;
    first.id = "changed";
    first.body = canonicalJson({ ...JSON.parse(saved), head_hash: sha256Hex("different") });
    await expect(ledger.reconstruct()).rejects.toThrow(/mismatch at seq 1/);
    first.id = "restored";
    first.body = saved;
    fake.r2.delete(prop.entry.payload_blob_key!);
    await expect(ledger.reconstruct()).rejects.toBeInstanceOf(RecoveryFailClosedError);
  });

  it("replays unwitnessed restrictions, then reconciles a validated tail in order", async () => {
    const { logA, witnessB, fake } = fakeStores();
    let clock = 0;
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher(), now: () => new Date(clock++) });
    fake.failWrites = true;
    const pending = await ledger.recordRestriction(withdrawal);
    expect(pending.witnessed).toBe(false);
    await expect(ledger.proposeGrant({
      epoch: 1, op_id: "undo", op_type: "REINSTATE_COPY", payload: { copy_id: "copy" },
    })).rejects.toBeInstanceOf(StorageUnavailableError);
    fake.failWrites = false;
    expect((await ledger.reconstruct()).withdrawnCopies.has("copy")).toBe(true);
    await ledger.writeAtomicDecision({ op_id: "undo", decision: "ABORT", ref_seq: 2 });
    expect((await ledger.reconcilePendingDecisions(1)).drivenAborts).toEqual(["undo"]);
    expect((await ledger.reconstruct()).withdrawnCopies.has("copy")).toBe(true);
    expect(fake.versions).toHaveLength(3);
    fake.versions.shift();
    expect((await ledger.reconstruct()).withdrawnCopies.has("copy")).toBe(true);
    fake.versions.pop();
    await expect(ledger.reconcilePendingDecisions(1)).rejects.toThrow(/gap/);
  });

  it("uses the immutable Log A timestamp when retrying witnessEntry", async () => {
    const { logA, witnessB, fake } = fakeStores();
    let clock = 0;
    const ledger = new TwoPhaseLedger(logA, witnessB, { cipher: new PlaintextTestCipher(), now: () => new Date(clock++) });
    const { entry } = await ledger.recordRestriction(withdrawal);
    expect((await ledger.witnessEntry(entry)).updated_at).toBe(entry.ts);
    expect(fake.versions).toHaveLength(1);
    expect(fake.conditionalB2Writes).toBe(0);
  });
});

describe("VersionedWitnessStore.getRecord", () => {
  it("checks only the requested key and never substitutes a point for verified history", async () => {
    const { fake, witnessB } = fakeStores();
    for (let i = 0; i < 5; i++) fake.addVersion(key(7), canonicalJson(head(7)));
    expect(await witnessB.getRecord(7)).toEqual(head(7));
    expect(fake.requests.filter(r => r.key === key(7) && r.versionId)).toHaveLength(5);
    await expect(witnessB.commitHead(head(8), [await witnessB.getRecord(7)])).rejects.toThrow(/gap/);
    expect(fake.requests.some(r => r.method === "PUT")).toBe(false);
    fake.addVersion(key(7), canonicalJson({ ...head(7), epoch: 2 }));
    await expect(witnessB.getRecord(7)).rejects.toThrow(/fork/);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid sequence %s before I/O", async seq => {
    const { fake, witnessB } = fakeStores();
    await expect(witnessB.getRecord(seq)).rejects.toThrow(/Invalid witness sequence/);
    expect(fake.requests).toHaveLength(0);
  });

  it.each(["missing", "deleted", "malformed", "noncanonical", "wrong sequence"])("rejects %s records", async fault => {
    const { fake, witnessB } = fakeStores();
    const body = fault === "malformed" ? "{" : canonicalJson(head(fault === "wrong sequence" ? 2 : 1));
    if (fault !== "missing") fake.addVersion(key(1), body + (fault === "noncanonical" ? " " : ""), fault === "deleted");
    await expect(witnessB.getRecord(1)).rejects.toBeInstanceOf(RecoveryFailClosedError);
  });
});
