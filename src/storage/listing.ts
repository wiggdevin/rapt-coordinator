import { SaxesParser } from "saxes";
import { RecoveryFailClosedError } from "../ledger/wal.js";

export interface ListedObject {
  key: string;
  versionId?: string;
  deleted: boolean;
  etag?: string;
}

type Fields = Map<string, string>;

function invalid(): never {
  throw new RecoveryFailClosedError("Invalid S3 listing or pagination");
}

function required(fields: Fields, name: string): string {
  return fields.get(name) || invalid();
}

// Only accept complete, non-delimited S3 pages. Never treat a malformed page as EOF.
export function parsePage(xml: string, versions: boolean) {
  const root = versions ? "ListVersionsResult" : "ListBucketResult";
  const page: Fields = new Map();
  const items: ListedObject[] = [];
  const stack: string[] = [];
  let row: Fields | undefined;
  let value = "";
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", invalid);
  parser.on("opentag", ({ local }) => {
    stack.push(local);
    value = "";
    if (stack.length === 1 && local !== root) invalid();
    if (stack.length !== 2) return;
    if (local === "CommonPrefixes" || local === "Error") invalid();
    if (["Contents", "Version", "DeleteMarker"].includes(local)) {
      if ((local === "Contents") === versions) invalid();
      row = new Map();
    }
  });
  parser.on("text", (s) => { value += s; });
  parser.on("cdata", (s) => { value += s; });
  parser.on("closetag", ({ local }) => {
    if (stack.length === 2 && row) {
      items.push({
        key: required(row, "Key"),
        etag: row.get("ETag"),
        versionId: versions ? required(row, "VersionId") : undefined,
        deleted: local === "DeleteMarker",
      });
      row = undefined;
    } else {
      const fields = stack.length === 2 ? page : stack.length === 3 ? row : undefined;
      if (fields && ["Key", "ETag", "VersionId", "IsTruncated", "NextKeyMarker", "NextVersionIdMarker",
        "NextContinuationToken", "KeyCount"].includes(local)) {
        if (fields.has(local)) invalid();
        fields.set(local, value);
      }
    }
    stack.pop();
    value = "";
  });
  try {
    parser.write(xml).close();
  } catch {
    invalid();
  }
  if (page.has("KeyCount") && page.get("KeyCount") !== String(items.length)) invalid();
  const truncated = required(page, "IsTruncated");
  if (truncated === "false") return { items, next: null };
  if (truncated !== "true" || !items.length) invalid();
  const next: Record<string, string> = versions
    ? { "key-marker": required(page, "NextKeyMarker"), "version-id-marker": required(page, "NextVersionIdMarker") }
    : { "continuation-token": required(page, "NextContinuationToken") };
  return { items, next };
}

export function errorCode(xml: string): string | undefined {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  let code: string | undefined;
  let reading = false;
  parser.on("doctype", invalid);
  parser.on("opentag", ({ local }) => {
    if (++depth === 1 && local !== "Error") invalid();
    if (reading) invalid();
    if (depth === 2 && local === "Code") {
      if (code !== undefined) invalid();
      code = "";
      reading = true;
    }
  });
  parser.on("text", (text) => { if (reading) code += text; });
  parser.on("closetag", () => { reading = false; depth--; });
  try { parser.write(xml).close(); } catch { return undefined; }
  return code;
}
