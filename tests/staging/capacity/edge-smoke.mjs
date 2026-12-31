import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { edge, stagingTarget } from "./edge.mjs";

const shards = Array.from({ length: 4 }, (_, i) => JSON.stringify({ editions: {}, index: i, padding: "x".repeat(24_000) }));
const hashes = shards.map(data => createHash("sha256").update(data).digest("hex"));
function manifest(generation, ttl = 60_000) {
  const payload = Buffer.from(JSON.stringify({
    v: 2, generation, shard_bits: 2, shards: hashes, expires_at: new Date(Date.now() + ttl).toISOString(),
  })).toString("base64url");
  return JSON.stringify({ payload, protected: "fixture", signature: "fixture" });
}
const head = manifest(2);
let previous = false;

const seen = new Set();
const server = createServer((req, res) => {
  const [, mode, version, file, key] = req.url.split("/");
  assert.equal(version, "v2");
  res.setHeader("cf-cache-status", "HIT");
  if (file === "head.json") {
    assert.equal(req.headers["cache-control"], "no-cache");
    if (mode === "expired") return res.end(manifest(2, -1000));
    if (mode === "regress") {
      if (previous) return res.end(manifest(1));
      previous = true;
    }
    return res.end(head);
  }
  const index = hashes.findIndex(hash => key === hash + ".json");
  assert.ok(index >= 0);
  seen.add(index);
  if (mode === "throttle" && index === 0) return res.writeHead(429).end();
  if (mode === "corrupt") return res.end(shards[index] + " ");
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
  const [ok, limited, bad, slow, partial, expired, regression] = await Promise.all(
    ["ok", "throttle", "corrupt", "slow", "truncate", "expired", "regress"].map(run));
  assert.equal(ok.completed, 100);
  assert.ok(ok.simulated && ok.harnessOnly && ok.metLimits && !ok.passed);
  assert.equal(ok.head.status[200], 100);
  assert.ok(ok.head.newConnections >= 10 && ok.head.newConnections < 100);
  assert.equal(ok.shard.cache.HIT, 100);
  assert.equal(seen.size, 4);
  assert.ok(limited.throttled > 0 && limited.shard.status[429] === limited.throttled);
  assert.ok(limited.skipped > 0 && !limited.metLimits);
  assert.equal(limited.completed + limited.skipped + limited.errors, 100);
  assert.equal(limited.pairMs.samples, limited.completed + limited.errors);
  assert.equal(expired.head.failedMs.samples, 100);
  assert.equal(expired.head.latencyMs.samples, 0);
  assert.ok(!regression.metLimits && regression.head.failedMs.samples > 0 && regression.completed > 0);
  assert.equal(bad.shard.latencyMs.samples, 0);
  assert.equal(bad.shard.failedMs.samples, 100);
  assert.equal(bad.pairMs.samples, 100);
  assert.equal(partial.shard.latencyMs.samples, 0);
  assert.equal(partial.shard.failedMs.samples + partial.shard.timedOutMs.samples, 100);
  assert.ok(!bad.metLimits && bad.completed === 0);
  assert.ok(!partial.metLimits && partial.completed === 0);
  assert.ok(slow.pairMs.p95 >= 200 && slow.shard.latencyMs.p95 >= 200 && !slow.metLimits);
  assert.ok(!JSON.stringify(ok).includes(url));
  await assert.rejects(edge(url, "https://external.invalid/head", true));
} finally {
  server.closeAllConnections();
  server.close();
}

const generated = new URL("https://bucket.example.invalid");
const address = { address: "192.0.2.1", family: 4 };
delete process.env.RAPT_ENVIRONMENT;
await assert.rejects(stagingTarget(generated, () => [address]));
process.env.RAPT_ENVIRONMENT = "staging";
await stagingTarget(generated, () => [address]);
for (const host of ["raptcards.com", "sub.RaptCards.com."]) {
  await assert.rejects(stagingTarget(new URL("https://" + host), () => [address]));
}
for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.1.1", "172.16.0.1", "192.168.0.1",
  "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
  await assert.rejects(stagingTarget(generated, () => [address, { address: ip, family: ip.includes(":") ? 6 : 4 }]));
}

const folder = await mkdtemp(tmpdir() + "/capacity-");
try {
  const report = folder + "/report.json";
  const program = fileURLToPath(new URL("./aggregate.mjs", import.meta.url));
  for (const passed of [true, false]) {
    const { status } = spawnSync(process.execPath, [program, report], { env: {
      ORDERS_REPORT: JSON.stringify({ orders: { simulated: true, passed: true } }),
      EDGE_REPORT: JSON.stringify({ edge: { simulated: false, passed, completed: 100_000, throttled: 0 } }),
    } });
    assert.equal(status, passed ? 0 : 1);
    const result = JSON.parse(await readFile(report));
    assert.equal(result.passed, passed);
    assert.equal(result.sustained_1500_per_hour, false);
    for (const key of ["real_print_vendor", "media_read", "signature_verification"]) {
      assert.ok(result.limitations.includes(key));
    }
  }
} finally {
  await rm(folder, { recursive: true });
}
