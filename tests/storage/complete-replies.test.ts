import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { readStorageConfig } from "../../src/config/index.js";
import { RecoveryFailClosedError, StorageResponseError, StorageUnavailableError } from "../../src/ledger/wal.js";
import { R2ObjectStore } from "../../src/storage/index.js";
import { testEnv } from "./fakes.js";

const config = readStorageConfig(testEnv()).r2;

it("requires a stable Node.js version in the supported ranges", () => {
  const versions = [
    ["22.18.0", false], ["22.22.3", false], ["22.23.0-rc.1", false], ["22.23.0", true],
    ["23.0.0", false], ["24.16.0", false], ["24.17.0-rc.1", false], ["24.17.0", true],
    ["25.0.0", false], ["26.1.0", false], ["26.2.0-rc", false], ["26.2.0", false], ["26.13.1", false],
    ["27.0.0-alpha.1", false], ["27.0.0", false],
  ] as const;
  for (const [node, supported] of versions) {
    vi.stubGlobal("process", { versions: { node } });
    try {
      const open = () => new R2ObjectStore(config);
      if (supported) expect(open, node).not.toThrow();
      else expect(open, node).toThrow(RecoveryFailClosedError);
    } finally { vi.unstubAllGlobals(); }
  }
});

it.each([undefined, {}, { versions: {} }, { versions: { node: 27 } },
  ...["22.23", "24.17.x", "024.17.0", "24.17.0.1", "24.17.0+build"].map(node => ({ versions: { node } })),
])("requires a complete runtime version (%#)", runtime => {
  vi.stubGlobal("process", runtime);
  try {
    expect(() => new R2ObjectStore(config)).toThrow(RecoveryFailClosedError);
  } finally { vi.unstubAllGlobals(); }
});

const replies = [
  { kind: "object", body: "{}", status: 200, expected: { body: "{}", etag: '"fixture"' } },
  { kind: "missing key", body: "<Error><Code>NoSuchKey</Code></Error>", status: 404, expected: null },
  { kind: "listing", body: "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>", status: 200, expected: [] },
];

it.each(replies)("refuses a storage reply that ends early ($kind)", async ({ kind, body, status, expected }) => {
  const size = Buffer.byteLength(body);
  const chunked = "Transfer-Encoding: chunked\r\n\r\n";
  const chunk = size.toString(16) + "\r\n" + body + "\r\n";
  const complete = chunked + chunk + "0\r\n\r\n";
  let reply: string | Buffer = complete;
  let requests = 0;
  const server = createServer(socket => socket.once("data", () => {
    requests++;
    socket.write(`HTTP/1.1 ${status} Test\r\nConnection: close\r\nETag: "fixture"\r\n`);
    socket.end(reply);
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const store = new R2ObjectStore(config, {
      fetch: request => fetch(`http://127.0.0.1:${address.port}/`, { signal: request.signal }),
      sleep: async () => {},
    });
    const read = () => kind === "listing" ? store.list("") : store.get("item");
    await expect(read()).resolves.toEqual(expected);
    expect(requests).toBe(1);
    for (reply of [
      `Content-Length: ${size + 1}\r\n\r\n${body}`,
      chunked + (size + 1).toString(16) + "\r\n" + body,
      chunked + chunk,
    ]) {
      requests = 0;
      await expect(read()).rejects.toBeInstanceOf(StorageUnavailableError);
      expect(requests).toBe(3);
    }
    if (status === 200) {
      const encoded = gzipSync(body);
      reply = Buffer.concat([
        Buffer.from(`Content-Encoding: gzip\r\nContent-Length: ${encoded.length}\r\n\r\n`), encoded,
      ]);
      requests = 0;
      await expect(read()).rejects.toBeInstanceOf(StorageResponseError);
      expect(requests).toBe(1);
    }
  } finally {
    server.close();
    await once(server, "close");
  }
});

it.each([
  { kind: "object", body: "λ", length: "1" },
  { kind: "empty object", body: null, length: "1" },
  { kind: "listing", body: "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>", length: "100" },
])("retries the $kind until the declared byte count matches", async ({ kind, body, length }) => {
  let attempts = 0;
  const store = new R2ObjectStore(config, {
    sleep: async () => {},
    fetch: async () => new Response(body, { headers: {
      etag: '"fixture"', "content-length": attempts++ < 2 ? length : String(Buffer.byteLength(body ?? "")),
    } }),
  });
  if (kind === "listing") await expect(store.list("")).resolves.toEqual([]);
  else await expect(store.get("key")).resolves.toMatchObject({ body: body ?? "" });
  expect(attempts).toBe(3);
});

it("reports a persistent length mismatch as an outage for identity reads", async () => {
  const fetch = vi.fn(async () => new Response("{}", {
    headers: { etag: '"fixture"', "content-length": "3", "content-encoding": "Identity" },
  }));
  const store = new R2ObjectStore(config, { fetch, sleep: async () => {} });
  await expect(store.get("key")).rejects.toBeInstanceOf(StorageUnavailableError);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("cancels a non-identity read before consuming it", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel, pull: controller => controller.close() }, { highWaterMark: 0 });
  const fetch = vi.fn(async () => new Response(body, { headers: { "content-encoding": "br" } }));
  const store = new R2ObjectStore(config, { fetch });
  await expect(store.get("key")).rejects.toBeInstanceOf(StorageResponseError);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("uses HTTP/1.1 when the TLS server offers both HTTP versions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "loopback-tls-"));
  let key: string, cert: string;
  try {
    // Files, as OpenSSL, LibreSSL and sandboxes disagree on how to write a key to stdout.
    const { status } = spawnSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(dir, "key"), "-out", join(dir, "cert"),
    ]);
    if (status !== 0) throw new Error("Could not generate the loopback certificate");
    key = readFileSync(join(dir, "key"), "utf8");
    cert = readFileSync(join(dir, "cert"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const versions: string[] = [];
  const server = createSecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
    versions.push(request.httpVersion);
    response.setHeader("etag", '"fixture"');
    response.end("{}");
  });
  const sockets = new Set<Socket>();
  server.on("connection", socket => sockets.add(socket));
  const previous = getCACertificates();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    setDefaultCACertificates([cert]);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const { bucket, region, accessKeyId, secretAccessKey } = config;
    const store = new R2ObjectStore({
      endpoint: `https://127.0.0.1:${address.port}`, bucket, region, accessKeyId, secretAccessKey,
    });
    await expect(store.get("item")).resolves.toMatchObject({ body: "{}" });
    expect(versions).toEqual(["1.1"]);
  } finally {
    setDefaultCACertificates(previous);
    server.close();
    for (const socket of sockets) socket.destroy();
    await once(server, "close");
  }
});

it.each([404, 503])("preserves status handling for %i with encoded error headers", async status => {
  const fetch = vi.fn(async () => new Response("<Error><Code>NoSuchKey</Code></Error>", {
    status, headers: { "content-length": "99", "content-encoding": "gzip" },
  }));
  const store = new R2ObjectStore(config, { fetch, sleep: async () => {} });
  if (status === 404) await expect(store.get("item")).resolves.toBeNull();
  else await expect(store.get("item")).rejects.toBeInstanceOf(StorageUnavailableError);
  expect(fetch).toHaveBeenCalledTimes(status === 404 ? 1 : 3);
});

it("accepts a write receipt with a stated length", async () => {
  const fetch = vi.fn(async () => new Response(null, { headers: { etag: '"fixture"', "content-length": "2" } }));
  const store = new R2ObjectStore(config, { fetch });
  await expect(store.putIfAbsent("item", "{}")).resolves.toEqual({ body: "{}", etag: '"fixture"' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("requires decimal digits for the stated read length", async () => {
  const fetch = vi.fn(async () => new Response("{}", { headers: { etag: '"fixture"', "content-length": "2.0" } }));
  const store = new R2ObjectStore(config, { fetch, sleep: async () => {} });
  await expect(store.get("item")).rejects.toBeInstanceOf(StorageUnavailableError);
  expect(fetch).toHaveBeenCalledTimes(3);
});
