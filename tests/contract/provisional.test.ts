import { expect, it } from "vitest";
import { EditionPointerSchema, EditionStatusSchema, SignedEdgeManifestSchema } from "../../src/contract/provisional.js";

const now = "2026-12-30T00:00:00Z";
const hash = "a".repeat(64);
const pointer = {
  edition_id: "edition", design_id: "design", bundle_sha256: hash, bundle_url: "https://example.invalid/",
  min_shell_version: "1", generic_public: true, status: "active", publication_rev: 1, release_epoch: 1, updated_at: now,
};
const manifest = {
  manifest_version: 1, ledger_seq: 1, release_epoch: 1, generated_at: now, editions: {},
  tombstoned_editions: [], tombstoned_bundles: [], signature_kid: "key", signature_hex: hash,
};

it("accepts only active and withdrawn edition statuses in flat pointers", () => {
  for (const status of ["active", "withdrawn"]) {
    expect(EditionStatusSchema.parse(status)).toBe(status);
    const entry = { ...pointer, status };
    expect(EditionPointerSchema.parse(entry)).toEqual(entry);
  }
  expect(EditionStatusSchema.safeParse("unknown").success).toBe(false);
  expect(EditionPointerSchema.safeParse({ ...pointer, status: "unknown" }).success).toBe(false);
});

it("rejects whitespace and controls in raw HTTPS URLs", () => {
  const url = "https://example.invalid/";
  const accepts = (suffix: string) => EditionPointerSchema.shape.bundle_url.safeParse(url + suffix).success;
  expect(accepts("a%20b")).toBe(true);
  for (const suffix of ["\r\nX-Injected: 1", "a\tb", "a b", "a\n", "\u00a0", "\0", "\x7f", "\u0085"]) {
    expect(accepts(suffix)).toBe(false);
  }
});

it("bounds edition bundle URLs", () => {
  const url = "https://example.invalid/";
  expect(EditionPointerSchema.shape.bundle_url.safeParse(url.padEnd(8193, "a")).success).toBe(false);
});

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
  const accepts = (key: string) => SignedEdgeManifestSchema.safeParse({
    ...manifest, editions: { [key]: pointer },
  }).success;
  expect(accepts(pointer.edition_id)).toBe(true);
  expect(accepts("other")).toBe(false);
});
