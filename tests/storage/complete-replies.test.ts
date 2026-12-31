import { once } from "node:events";
import { createServer } from "node:net";
import { expect, it, vi } from "vitest";
import { readStorageConfig } from "../../src/config/index.js";
import { StorageUnavailableError } from "../../src/ledger/wal.js";
import { R2ObjectStore } from "../../src/storage/index.js";
import { testEnv } from "./fakes.js";

const config = readStorageConfig(testEnv()).r2;

it.each(["22.18.0", "22.22.3", "23.11.1", "24.16.0", "25.9.0", "26.1.0"])(
  "requires a runtime that refuses early storage replies (%s)", node => {
    vi.stubGlobal("process", { versions: { node } });
    try {
      expect(() => new R2ObjectStore(config)).toThrow("Unsupported Node.js version");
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
  let reply = complete;
  let requests = 0;
  const server = createServer(socket => socket.once("data", () => {
    requests++;
    socket.end(`HTTP/1.1 ${status} Test\r\nConnection: close\r\nETag: "fixture"\r\n${reply}`);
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
  } finally {
    server.close();
    await once(server, "close");
  }
});
