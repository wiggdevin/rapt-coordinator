import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createStoresFromEnv, type StorageEnvironment } from "../../src/config/index.js";
import { sha256Hex } from "../../src/ledger/wal.js";

const publicKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();

export function testEnv() {
  return {
    RAPT_ENVIRONMENT: "staging", CLOUDFLARE_ACCOUNT_ID: "local", R2_BUCKET_WAL: "log-staging", WITNESS_B_BUCKET: "history-staging",
    WITNESS_B_ENDPOINT: "https://witness.invalid", WITNESS_B_REGION: "test",
    R2_ACCESS_KEY_ID: "fixture", R2_SECRET_ACCESS_KEY: "fixture",
    WITNESS_B_ACCESS_KEY_ID: "fixture", WITNESS_B_SECRET_ACCESS_KEY: "fixture",
    WAL_CHECKPOINT_LEDGER_ID: "test", WAL_CHECKPOINT_PUBLIC_KEY_PEM: publicKey,
    WAL_AES_GCM_KEY_HEX: randomBytes(32).toString("hex"),
  } satisfies StorageEnvironment;
}

function escapeXml(s: string) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function error(status: number, code: string) {
  return new Response(`<Error><Code>${code}</Code></Error>`, { status });
}

function precondition() {
  return error(412, "PreconditionFailed");
}

interface Version {
  key: string;
  id: string;
  body: string;
  deleted: boolean;
  modified: string;
}

export class FakeS3 {
  readonly r2 = new Map<string, { body: string; etag: string }>();
  readonly writeIds = new Map<string, string>();
  readonly versions: Version[] = [];
  readonly requests: Array<{ method: string; key: string; versionId: string | null; witness: boolean }> = [];
  unavailable = false;
  failWrites = false;
  conditionalB2Writes = 0;
  pageSize = 2;
  private serial = 0;
  // Newest-first insertion keeps the distance from the end stable. Verify
  // the candidate because fault injection can reorder or remove versions.
  private readonly offsets = new Map<string, number>();

  addVersion(key: string, body: string, deleted = false) {
    // Opaque ids and millisecond ties deliberately disagree with insertion order.
    const n = this.serial++;
    const id = `v+${(n * 7 + 3) % 13}/${n}=`;
    const modified = new Date(Date.UTC(2026, 0, 1) + Math.floor(n * 0.75)).toISOString();
    this.offsets.set(id, this.versions.length + 1);
    this.versions.unshift({ key, body, id, deleted, modified });
    return id;
  }

  private listR2(query: URLSearchParams) {
    const keys = [...this.r2.keys()].filter((k) => k.startsWith(query.get("prefix") ?? "") && k > (query.get("start-after") ?? "")).sort();
    const cursor = query.get("continuation-token");
    const start = cursor ? Number(cursor.slice(8, -1)) : 0;
    const page = keys.slice(start, start + Math.min(this.pageSize, Number(query.get("max-keys") ?? 1000)));
    const next = start + page.length;
    const more = next < keys.length;
    return new Response(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
      <IsTruncated>${more}</IsTruncated><KeyCount>${page.length}</KeyCount>
      ${page.map((key) => `<Contents><Key>${escapeXml(key)}</Key><ETag>${this.r2.get(key)!.etag}</ETag></Contents>`).join("")}
      ${more ? `<NextContinuationToken>opaque+/${next}=</NextContinuationToken>` : ""}
      </ListBucketResult>`);
  }

  private listB2(query: URLSearchParams) {
    const all = this.versions.filter((v) => v.key.startsWith(query.get("prefix") ?? ""))
      .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    let start = 0;
    if (query.has("key-marker") && !query.has("version-id-marker")) {
      const first = all.findIndex(v => v.key > query.get("key-marker")!);
      start = first < 0 ? all.length : first;
    } else if (query.has("version-id-marker")) {
      start = all.findIndex((v) => v.key === query.get("key-marker") && v.id === query.get("version-id-marker")) + 1;
      if (!start) return error(400, "InvalidArgument");
    }
    const page = all.slice(start, start + Math.min(this.pageSize, Number(query.get("max-keys") ?? 1000)));
    const last = page.at(-1);
    const more = start + page.length < all.length;
    const rows = page.map((v) => {
      const tag = v.deleted ? "DeleteMarker" : "Version";
      return `<${tag}><Key>${escapeXml(v.key)}</Key><VersionId>${v.id}</VersionId>
        <LastModified>${v.modified}</LastModified></${tag}>`;
    });
    return new Response(`<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
      <IsTruncated>${more}</IsTruncated>${rows.join("")}
      ${more && last ? `<NextKeyMarker>${escapeXml(last.key)}</NextKeyMarker>
        <NextVersionIdMarker>${last.id}</NextVersionIdMarker>` : ""}
      </ListVersionsResult>`);
  }

  fetch = async (req: Request): Promise<Response> => {
    const { headers, method } = req;
    const url = new URL(req.url);
    const witness = url.hostname === "witness.invalid";
    const [, bucket, ...path] = url.pathname.split("/");
    if (bucket !== (witness ? "history-staging" : "log-staging")) return error(404, "NoSuchBucket");
    const key = decodeURIComponent(path.join("/"));
    const query = url.searchParams;
    const versionId = query.get("versionId");
    this.requests.push({ method, key, versionId, witness });
    const match = headers.get("if-match");
    const absent = headers.get("if-none-match");
    if (witness) {
      if (this.unavailable || (this.failWrites && method === "PUT")) return error(503, "ServiceUnavailable");
      if (method === "PUT" && (match !== null || absent !== null)) {
        this.conditionalB2Writes++;
        return error(501, "NotImplemented");
      }
      if (method === "GET" && query.has("versions")) return this.listB2(query);
      if (method === "PUT") {
        const id = this.addVersion(key, await req.text());
        return new Response(null, { headers: { "x-amz-version-id": id } });
      }
      const candidate = this.versions.length - (this.offsets.get(versionId ?? "") ?? 0);
      const index = this.versions[candidate]?.id === versionId && this.versions[candidate]?.key === key
        ? candidate : this.versions.findIndex((v) => v.key === key && (!versionId || versionId === v.id));
      if (method === "DELETE") {
        if (!versionId) this.addVersion(key, "", true);
        else if (index !== -1) this.versions.splice(index, 1);
        return new Response(null, { status: 204 });
      }
      const v = this.versions[index];
      if (!v || v.deleted) return error(404, "NoSuchKey");
      return new Response(v.body, { headers: { "x-amz-version-id": v.id } });
    }
    if (method === "GET" && query.get("list-type") === "2") return this.listR2(query);
    // Read the stream before the atomic check-and-set so concurrent requests cannot interleave it.
    const body = method === "PUT" ? await req.text() : "";
    const current = this.r2.get(key);
    if (method === "GET") {
      return current ? new Response(current.body, { headers: { etag: current.etag, "x-amz-meta-write-id": this.writeIds.get(key) ?? "" } }) : error(404, "NoSuchKey");
    }
    if ((absent === "*" && current) || (match !== null && current?.etag !== match)) return precondition();
    if (method === "DELETE") {
      this.r2.delete(key);
      return new Response(null, { status: 204 });
    }
    const etag = `"${sha256Hex(body)}"`;
    this.writeIds.set(key, headers.get("x-amz-meta-write-id") ?? "");
    this.r2.set(key, { body, etag });
    return new Response(null, { headers: { etag } });
  };
}

export const runtime = {
  sleep: async () => {},
  now: () => new Date("2026-01-01T00:00:00Z"),
  random: () => 0.5,
};

export function fakeStores(prefix = "") {
  const fake = new FakeS3();
  const env = { ...testEnv(), RAPT_STORE_PREFIX: prefix };
  const stores = createStoresFromEnv(env, { ...runtime, fetch: fake.fetch });
  return {
    ...stores, fake, env,
    outage: (enabled: boolean) => { fake.unavailable = enabled; },
    remove: (key: string) => { fake.r2.delete(prefix + key); },
  };
}
