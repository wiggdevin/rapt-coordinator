import { AwsClient } from "aws4fetch";
import { setTimeout as delay } from "node:timers/promises";
import { PreconditionFailedError, RecoveryFailClosedError, sha256Hex } from "../ledger/wal.js";
import { parsePage, type ListedObject } from "./listing.js";

export interface S3Options {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix?: string;
}

export interface StorageRuntime {
  fetch?: (request: Request) => Promise<Response>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export class StorageAuthError extends RecoveryFailClosedError {
  override name = "StorageAuthError";
}
export class StorageUnavailableError extends RecoveryFailClosedError {
  override name = "StorageUnavailableError";
}
export class UnsupportedConditionalError extends RecoveryFailClosedError {
  override name = "UnsupportedConditionalError";
}

export function validatePath(path: string) {
  if (path.split("/").some((part) => part === "." || part === "..") || /[\x00-\x1f\\]/.test(path)) {
    throw new RecoveryFailClosedError("Invalid storage path");
  }
}

type Query = Record<string, string>;
type Options = { query?: Query; body?: string; headers?: Record<string, string>; allowMissing?: boolean };

export class S3Client {
  readonly #client: AwsClient;
  readonly #base: string;
  readonly #prefix: string;

  constructor(config: S3Options, private readonly runtime: StorageRuntime = {}) {
    this.#prefix = config.prefix ?? "";
    validatePath(this.#prefix);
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

  async request(method: "GET" | "PUT" | "DELETE", key: string | null, options: Options = {}) {
    const fullKey = this.#prefix + (key ?? "");
    validatePath(fullKey);
    const conditional = !!(options.headers?.["If-Match"] || options.headers?.["If-None-Match"]);
    const attempts = method === "GET" ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) {
        const ms = Math.floor((this.runtime.random ?? Math.random)() * 100 * 2 ** (attempt - 1));
        await (this.runtime.sleep ?? delay)(ms);
      }
      let request: Request;
      try {
        const path = key === null ? "" : "/" + fullKey.split("/").map(encodeURIComponent).join("/");
        const url = new URL(this.#base + path);
        for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
        const datetime = (this.runtime.now?.() ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
        request = await this.#client.sign(url, {
          method, body: options.body, aws: { datetime }, redirect: "error", signal: AbortSignal.timeout(15_000),
          headers: { ...options.headers, "x-amz-content-sha256": sha256Hex(options.body ?? "") },
        });
      } catch {
        throw new RecoveryFailClosedError("S3 request signing failed");
      }
      let response: Response;
      let bytes: ArrayBuffer;
      try {
        response = await (this.runtime.fetch ?? fetch)(request);
        bytes = await response.arrayBuffer();
      } catch {
        continue; // Never propagate provider errors, which may include the signed request.
      }
      const { status, headers } = response;
      if (status === 412) throw new PreconditionFailedError("S3 precondition failed");
      if (status === 401 || status === 403) throw new StorageAuthError("S3 authorization failed");
      if (status === 501 && conditional) throw new UnsupportedConditionalError("S3 conditional operation unsupported");
      if (status >= 500 || status === 429 || status === 408) continue;
      if (status === 404 && options.allowMissing) return { status, headers, body: "" };
      if (status !== 200 && !(method === "DELETE" && status === 204)) {
        throw new RecoveryFailClosedError(`Unexpected S3 status ${status}`);
      }
      try {
        const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        return { status, headers, body };
      } catch {
        throw new RecoveryFailClosedError("Invalid S3 object encoding");
      }
    }
    throw new StorageUnavailableError("S3 unavailable");
  }

  async list(prefix: string, versions: boolean): Promise<ListedObject[]> {
    const fullPrefix = this.#prefix + prefix;
    const query: Query = versions ? { versions: "", prefix: fullPrefix } : { "list-type": "2", prefix: fullPrefix };
    const seen = new Set<string>();
    const result: ListedObject[] = [];
    for (;;) {
      const { body } = await this.request("GET", null, { query });
      const { items, next } = parsePage(body, versions);
      for (const item of items) {
        if (!item.key.startsWith(fullPrefix)) throw new RecoveryFailClosedError("S3 listing outside prefix");
        result.push({ ...item, key: item.key.slice(this.#prefix.length) });
      }
      if (!next) return result;
      const cursor = JSON.stringify(next);
      if (seen.has(cursor)) throw new RecoveryFailClosedError("S3 pagination loop");
      seen.add(cursor);
      Object.assign(query, next);
    }
  }
}
