import { type ConditionalObjectStore, RecoveryFailClosedError } from "../ledger/wal.js";
import { S3Client, type S3Options, type StorageRuntime } from "./s3.js";

function etag(value: string | null): string {
  if (!value || !/^"[^"\s]+"$/.test(value)) throw new RecoveryFailClosedError("Missing or invalid S3 ETag");
  return value;
}

export class R2ObjectStore implements ConditionalObjectStore {
  private readonly client: S3Client;

  constructor(config: S3Options, runtime?: StorageRuntime) {
    this.client = new S3Client(config, runtime);
  }

  async get(key: string) {
    const res = await this.client.request("GET", key, { allowMissing: true });
    return res.status === 404 ? null : { body: res.body, etag: etag(res.headers.get("etag")) };
  }

  async list(prefix: string) {
    return (await this.client.list(prefix, false)).map((item) => item.key).sort();
  }

  private async put(key: string, body: string, headers: Record<string, string>) {
    const res = await this.client.request("PUT", key, { body, headers });
    return { body, etag: etag(res.headers.get("etag")) };
  }

  async putIfAbsent(key: string, body: string) {
    return this.put(key, body, { "If-None-Match": "*" });
  }

  async putIfMatch(key: string, body: string, expectedEtag: string) {
    return this.put(key, body, { "If-Match": etag(expectedEtag) });
  }

  async deleteIfMatch(key: string, expectedEtag: string) {
    await this.client.request("DELETE", key, { headers: { "If-Match": etag(expectedEtag) } });
  }
}
