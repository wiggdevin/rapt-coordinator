import { randomUUID } from "node:crypto";
import { type ConditionalObjectStore, RecoveryFailClosedError, StorageUnavailableError } from "../ledger/wal.js";
import { S3Client, type S3Options, type StorageRuntime } from "./s3.js";

export class InvalidEtagError extends RecoveryFailClosedError { override name = "InvalidEtagError"; }

function etag(value: string | null): string {
  if (!value || !/^"[^"\s]+"$/.test(value)) throw new InvalidEtagError("Missing or invalid S3 ETag");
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

  async listObjects(prefix: string, startAfter?: string) {
    return (await this.client.list(prefix, false, startAfter)).map((item) => ({
      key: item.key, etag: item.etag === undefined ? undefined : etag(item.etag),
    }));
  }

  async list(prefix: string) {
    return (await this.client.list(prefix, false)).map((item) => item.key).sort();
  }

  private async put(key: string, body: string, headers: Record<string, string>) {
    const id = randomUUID();
    try {
      const res = await this.client.request("PUT", key, {
        body, headers: { ...headers, "x-amz-meta-write-id": id },
      });
      return { body, etag: etag(res.headers.get("etag")) };
    } catch (error) {
      if (!(error instanceof StorageUnavailableError || error instanceof InvalidEtagError)) throw error;
      const check = await this.client.request("GET", key, { allowMissing: true });
      // A missing object does not rule out a still-in-flight write.
      if (check.headers.get("x-amz-meta-write-id") !== id || check.body !== body) throw error;
      return { body, etag: etag(check.headers.get("etag")) };
    }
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
