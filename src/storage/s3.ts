import { AwsClient } from "aws4fetch";
import { setTimeout as delay } from "node:timers/promises";
import { PreconditionFailedError, RecoveryFailClosedError, sha256Hex } from "../ledger/wal.js";
import { checkSize, MAX_OBJECT_BYTES, ConditionalRequestConflictError, StorageAuthError, StorageUnavailableError, StorageResponseError, UnsupportedConditionalError } from "../ledger/errors.js";
import { errorCode, parsePage, type ListedObject } from "./listing.js";
export { ConditionalRequestConflictError, StorageAuthError, StorageUnavailableError, StorageResponseError, UnsupportedConditionalError };

export interface S3Options {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix?: string;
  maxKeys?: number;
  maxPages?: number;
}

export interface StorageRuntime {
  fetch?: (request: Request) => Promise<Response>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  timeoutMs?: number;
}

export function validatePath(path: string) {
  if (path.split("/").some((part) => part === "." || part === "..") || /[\x00-\x1f\\]/.test(path)) {
    throw new RecoveryFailClosedError("Invalid storage path");
  }
}

type Query = Record<string, string>;
type Options = { signal?: AbortSignal; query?: Query; body?: string; headers?: Record<string, string>; allowMissing?: boolean };

// The client is tested with HTTP/1.1. Newer Node.js lines may negotiate HTTP/2 automatically.
function supportsStorage(version: unknown) {
  if (typeof version !== "string") return false;
  const parts = version.split(".");
  if (parts.length !== 3 || !parts.every(part => /^(0|[1-9]\d*)$/.test(part))) return false;
  if (parts.some(part => !Number.isSafeInteger(Number(part)))) return false;
  const [major = 0, minor = 0] = parts.map(Number);
  return (major === 22 && minor >= 23) || (major === 24 && minor >= 17);
}

export class S3Client {
  readonly #client: AwsClient;
  readonly #base: string;
  readonly #prefix: string;
  readonly #maxPages: number;
  readonly #maxKeys: number;

  constructor(config: S3Options, private readonly runtime: StorageRuntime = {}) {
    if (!supportsStorage(globalThis.process?.versions?.node)) {
      throw new RecoveryFailClosedError("Unsupported Node.js version for storage");
    }
    this.#prefix = config.prefix ?? "";
    validatePath(this.#prefix);
    this.#maxKeys = config.maxKeys ?? 1000;
    this.#maxPages = config.maxPages ?? 10000;
    if (!Number.isInteger(this.#maxKeys) || this.#maxKeys < 1 || this.#maxKeys > 1000 ||
        !Number.isSafeInteger(this.#maxPages) || this.#maxPages < 1) throw new StorageResponseError("Invalid page limits");
    try {
      const url = new URL(config.endpoint);
      if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
          url.search || url.hash || !/^[\w.-]+$/.test(config.bucket)) throw new Error();
      validatePath(config.bucket);
      this.#base = url.origin + "/" + config.bucket;
      this.#client = new AwsClient({
        accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey,
        service: "s3", region: config.region, retries: 0,
      });
    } catch {
      throw new RecoveryFailClosedError("Invalid S3 configuration");
    }
  }

  async backoff(attempt: number, retryAfter: number) {
    const ms = Math.floor((this.runtime.random ?? Math.random)() * 100 * 2 ** (attempt - 1));
    await (this.runtime.sleep ?? delay)(Math.max(retryAfter, ms));
  }

  async request(method: "GET" | "PUT" | "DELETE", key: string | null, options: Options = {}) {
    if (options.body !== undefined) checkSize(options.body);
    const fullKey = this.#prefix + (key ?? "");
    validatePath(fullKey);
    const conditional = !!(options.headers?.["If-Match"] || options.headers?.["If-None-Match"]);
    const attempts = method === "GET" || (method === "PUT" && !conditional) ? 3 : 1;
    let retryAfter = 0;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (options.signal?.aborted) throw new StorageUnavailableError("S3 request cancelled");
      if (attempt) {
        await this.backoff(attempt, retryAfter);
        retryAfter = 0;
        if (options.signal?.aborted) throw new StorageUnavailableError("S3 request cancelled");
      }
      let request: Request;
      try {
        const path = key === null ? "" : "/" + fullKey.split("/").map(encodeURIComponent).join("/");
        const url = new URL(this.#base + path);
        for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
        const datetime = (this.runtime.now?.() ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
        const timeout = AbortSignal.timeout(this.runtime.timeoutMs ?? 15_000);
        request = await this.#client.sign(url, {
          method, body: options.body, aws: { datetime }, redirect: conditional ? "error" : "manual",
          signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
          headers: { ...options.headers, ...(method === "GET" && { "accept-encoding": "identity" }), "x-amz-content-sha256": sha256Hex(options.body ?? "") },
        });
      } catch {
        throw new RecoveryFailClosedError("S3 request signing failed");
      }
      if (options.signal?.aborted) throw new StorageUnavailableError("S3 request cancelled");
      let response: Response;
      let bytes: Uint8Array;
      try {
        response = await (this.runtime.fetch ?? fetch)(request);
        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          throw new StorageResponseError("Unsupported S3 response");
        }
        const read = method === "GET" && response.status === 200;
        const encoding = response.headers.get("content-encoding");
        if (read && encoding !== null && encoding.toLowerCase() !== "identity") {
          void response.body?.cancel().catch(() => {});
          throw new StorageResponseError("Unsupported S3 content encoding");
        }
        bytes = await boundedBody(response);
        const length = response.headers.get("content-length");
        if (read && length !== null && (!/^\d+$/.test(length) || bytes.byteLength !== Number(length))) continue;
      } catch (error) {
        if (error instanceof StorageResponseError) throw error;
        continue; // Never propagate provider errors, which may include the signed request.
      }
      const { status, headers } = response;
      const conflict = status === 409 ? errorCode(new TextDecoder().decode(bytes)) : undefined;
      if (conflict === "ConditionalRequestConflict") throw new ConditionalRequestConflictError("Retryable S3 conflict");
      if (status === 412 || conflict === "ObjectLockedByBucketPolicy") throw new PreconditionFailedError("S3 precondition failed");
      if (status === 401 || status === 403) throw new StorageAuthError("S3 authorization failed");
      if (status === 501 && conditional) throw new UnsupportedConditionalError("S3 conditional operation unsupported");
      if (status === 501) throw new StorageResponseError("Unsupported S3 response");
      if (status >= 500 || status === 429 || status === 408) {
        const wait = headers.get("retry-after");
        if (wait) {
          const ms = /^\d+$/.test(wait) ? Number(wait) * 1000 : Date.parse(wait) - (this.runtime.now?.() ?? new Date()).getTime();
          retryAfter = Math.max(0, Math.min(ms || 0, 5000));
        }
        if (status === 429 && conditional && method === "PUT") retryAfter = Math.max(1000, retryAfter);
        continue;
      }
      if (status === 404 && options.allowMissing && errorCode(new TextDecoder().decode(bytes)) === "NoSuchKey") return { status, headers, body: "" };
      if (status !== 200 && !(method === "DELETE" && status === 204)) {
        throw new StorageResponseError(`Unexpected S3 status ${status}`);
      }
      if (method !== "GET" && bytes.length) throw new StorageResponseError("Unexpected S3 write response body");
      try {
        const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        return { status, headers, body };
      } catch {
        throw new StorageResponseError("Invalid S3 object encoding");
      }
    }
    throw new StorageUnavailableError("S3 unavailable", retryAfter);
  }

  async list(prefix: string, versions: boolean, startAfter?: string, signal?: AbortSignal): Promise<ListedObject[]> {
    const fullPrefix = this.#prefix + prefix;
    const query: Query = versions ? { versions: "", prefix: fullPrefix } : { "list-type": "2", prefix: fullPrefix };
    query["max-keys"] = String(this.#maxKeys);
    if (startAfter) query[versions ? "key-marker" : "start-after"] = this.#prefix + startAfter;
    const seen = new Set<string>();
    const result: ListedObject[] = [];
    for (;;) {
      if (seen.size >= this.#maxPages) throw new StorageResponseError("S3 listing page limit exceeded");
      const { body } = await this.request("GET", null, { query, signal });
      const { items, next } = parsePage(body, versions);
      for (const item of items) {
        if (!item.key.startsWith(fullPrefix)) throw new StorageResponseError("S3 listing outside prefix");
        // Some version listings include the original marker, possibly over
        // several pages. Do not filter against a later version cursor.
        if (versions && startAfter && item.key <= this.#prefix + startAfter) continue;
        result.push({ ...item, key: item.key.slice(this.#prefix.length) });
      }
      if (!next) return result;
      const cursor = JSON.stringify(next);
      if (seen.has(cursor)) throw new StorageResponseError("S3 pagination loop");
      seen.add(cursor);
      Object.assign(query, next);
    }
  }
}

async function boundedBody(response: Response): Promise<Uint8Array> {
  const limit = MAX_OBJECT_BYTES;
  if (Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new StorageResponseError("S3 response exceeds size limit");
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    if (size > limit) {
      void reader.cancel().catch(() => {});
      throw new StorageResponseError("S3 response exceeds size limit");
    }
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.byteLength;
    chunks.push(value);
  }
}
