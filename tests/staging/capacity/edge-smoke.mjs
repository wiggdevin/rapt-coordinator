import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { edge } from "./edge.mjs";

const shards = Array.from({ length: 4 }, (_, i) => JSON.stringify({ editions: {}, index: i, padding: "x".repeat(24_000) }));
const hashes = shards.map(data => createHash("sha256").update(data).digest("hex"));
const payload = Buffer.from(JSON.stringify({
  v: 2, shard_bits: 2, shards: hashes, expires_at: new Date(Date.now() + 60_000).toISOString(),
})).toString("base64url");
const head = JSON.stringify({ payload, protected: "fixture", signature: "fixture" });

const seen = new Set();
const server = createServer((req, res) => {
  const [, mode, version, file, key] = req.url.split("/");
  assert.equal(version, "v2");
  res.setHeader("cf-cache-status", "HIT");
  if (file === "head.json") {
    assert.equal(req.headers["cache-control"], "no-cache");
    return res.end(head);
  }
  const index = hashes.findIndex(hash => key === hash + ".json");
  assert.ok(index >= 0);
  seen.add(index);
  if (mode === "throttle" && index === 0) return res.writeHead(429).end();
  if (mode === "corrupt") return res.end("{}");
  if (mode === "truncate") {
    res.writeHead(200, { "Content-Length": 200 });
    return res.end("short");
  }
  res.write(shards[index].slice(0, 10));
  setTimeout(() => res.end(shards[index].slice(10)), mode === "slow" ? 230 : 5);
});

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
try {
  const url = "http://127.0.0.1:" + server.address().port;
  const run = mode => edge(url, mode + "/v2/head.json", true);
  const [ok, limited, bad, slow, partial] = await Promise.all(["ok", "throttle", "corrupt", "slow", "truncate"].map(run));
  assert.equal(ok.completed, 100);
  assert.ok(ok.simulated && ok.harnessOnly && ok.metLimits && !ok.passed);
  assert.equal(ok.head.status[200], 100);
  assert.ok(ok.head.newConnections >= 10 && ok.head.newConnections < 100);
  assert.equal(ok.shard.cache.HIT, 100);
  assert.equal(seen.size, 4);
  assert.ok(limited.throttled > 0 && limited.shard.status[429] === limited.throttled);
  assert.ok(limited.completed < 100 && !limited.metLimits);
  assert.ok(!bad.metLimits && bad.completed === 0);
  assert.ok(!partial.metLimits && partial.completed === 0);
  assert.ok(slow.pairMs.p95 >= 200 && slow.shard.latencyMs.p95 >= 200 && !slow.metLimits);
  assert.ok(!JSON.stringify(ok).includes(url));
  await assert.rejects(edge(url, "https://external.invalid/head", true));
} finally {
  server.closeAllConnections();
  server.close();
}
