import { expect, it } from "vitest";
import { SignedEdgeManifestSchema } from "../../src/contract/provisional.js";

const now = "2026-12-30T00:00:00Z";
const hash = "a".repeat(64);
const manifest = {
  manifest_version: 1, ledger_seq: 1, release_epoch: 1, generated_at: now, editions: {},
  tombstoned_editions: [], tombstoned_bundles: [], signature_kid: "key", signature_hex: hash,
};

it.each(["__proto__", "prototype", "constructor"])("rejects the reserved manifest key %s", key => {
  const bad = { [key]: "value" };
  expect(SignedEdgeManifestSchema.safeParse({ ...manifest, editions: bad }).success).toBe(false);
});

it("validates manifest signatures", () => {
  expect(SignedEdgeManifestSchema.parse(manifest)).toEqual(manifest);
  expect(SignedEdgeManifestSchema.safeParse({ ...manifest, signature_hex: "g".repeat(64) }).success).toBe(false);
});

it("bounds manifest tombstone lists", () => {
  for (const fields of [
    { tombstoned_editions: Array(100001).fill("edition") },
    { tombstoned_bundles: Array(100001).fill(hash) },
  ]) expect(SignedEdgeManifestSchema.safeParse({ ...manifest, ...fields }).success).toBe(false);
});

it("binds every manifest key to the edition it describes", () => {
  const pointer = {
    edition_id: "edition", design_id: "design", bundle_sha256: hash, bundle_url: "https://example.invalid/",
    min_shell_version: "1", generic_public: true, status: "active", publication_rev: 1, release_epoch: 1, updated_at: now,
  };
  const accepts = (key: string) => SignedEdgeManifestSchema.safeParse({
    ...manifest, editions: { [key]: pointer },
  }).success;
  expect(accepts(pointer.edition_id)).toBe(true);
  expect(accepts("other")).toBe(false);
});
