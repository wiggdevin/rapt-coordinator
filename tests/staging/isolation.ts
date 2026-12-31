import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readStorageConfig } from "../../src/config/index.js";
import { S3Client, StorageAuthError, StorageResponseError } from "../../src/storage/s3.js";
import { emptyPrefix, transport, removed } from "./stores.js";

export const isolationName = "drill-09-agent-isolation-negative";
const env = process.env;
type Store = keyof typeof removed;
const buckets = {
  logA: "R2_BUCKET_WAL", witnessB: "WITNESS_B_BUCKET", media: "R2_BUCKET_MEDIA", edgeStorage: "R2_BUCKET_EDGE",
} as const;

// Each operation gets one attempt. A subsequent refusal cannot repair a lost
// response, redirect or server failure on the original request.
function client(store: Store, role: "shop" | "agent" | "own", cleanup = false) {
  const b2 = store === "witnessB";
  const family = b2 ? "WITNESS_B" : "R2";
  const prefix = env.RAPT_STORE_PREFIX + "providers/" + isolationName + "/";
  const bucket = env[role === "own" ? "AGENT_" + family + "_BUCKET" : buckets[store]]!;
  const config = readStorageConfig({ ...env, RAPT_STORE_PREFIX: prefix, [b2 ? "WITNESS_B_BUCKET" : "R2_BUCKET_WAL"]: bucket });
  const target = b2 ? config.b2 : config.r2;
  const send = transport(store, undefined, cleanup);
  return new S3Client({
    endpoint: target.endpoint, region: target.region, prefix, bucket,
    accessKeyId: role === "shop" ? target.accessKeyId : env["AGENT_" + family + "_ACCESS_KEY_ID"]!,
    secretAccessKey: role === "shop" ? target.secretAccessKey : env["AGENT_" + family + "_SECRET_ACCESS_KEY"]!,
  }, cleanup ? send : {
    async fetch(request) {
      try {
        const reply = await send.fetch(new Request(request, { redirect: "manual" }));
        if (role !== "agent" && reply.ok) return reply;
        await reply.body?.cancel();
        if (role === "agent" && (reply.status === 401 || reply.status === 403)) {
          return new Response(null, { status: reply.status });
        }
      } catch { /* Never include the request or provider body in diagnostics. */ }
      throw new StorageResponseError("Inconclusive storage operation");
    },
  });
}

async function storage(store: Store, own: boolean) {
  const versions = store === "witnessB";
  const role = own ? "own" : "shop";
  const control = client(store, role);
  const body = randomUUID();
  const probe = "control";
  const list = () => control.list("", versions);
  assert.equal((await list()).length, 0);
  try {
    await control.request("PUT", probe, { body });
    const before = await list();
    assert(before.length === 1 && before[0]?.key === probe && !before[0].deleted);
    assert.equal((await control.request("GET", probe)).body, body);
    const versionId = before[0].versionId;
    if (versions) assert(versionId);
    const query = versionId ? { versionId } : undefined;
    if (!own) {
      const agent = client(store, "agent");
      await assert.rejects(agent.list("", versions), StorageAuthError);
      await assert.rejects(agent.request("GET", probe), StorageAuthError);
      await assert.rejects(agent.request("PUT", "new", { body: "probe" }), StorageAuthError);
      await assert.rejects(agent.request("DELETE", probe, { query }), StorageAuthError);
      assert.deepEqual(await list(), before);
      assert.equal((await control.request("GET", probe)).body, body);
    }
    await control.request("DELETE", probe, { query });
    removed[store]++;
    assert.equal((await list()).length, 0);
  } finally {
    await emptyPrefix(client(store, role, true), store);
  }
}

// Only the staging project's already active deployment may be named.
// The shop token is read-only in this drill.
async function vercel(project: string, token: string, action: "read" | "promote" | "rollback" = "read", deployment = "") {
  const path = action === "read" ? "v9/projects/" + project :
    (action === "promote" ? "v10" : "v1") + "/projects/" + project + "/" + action + "/" + deployment;
  const url = new URL("https://api.vercel.com/" + path);
  url.searchParams.set("teamId", env.VERCEL_TEAM_ID!);
  return transport("vercel").fetch(new Request(url, {
    method: action === "read" ? "GET" : "POST", headers: { authorization: "Bearer " + token },
    redirect: "manual", signal: AbortSignal.timeout(15_000),
  }));
}

async function projectRead(project: string, token: string) {
  const response = await vercel(project, token);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, project);
  return data.targets?.production?.id;
}

export async function isolation() {
  const project = env.VERCEL_PROJECT_ID!;
  const agent = env.AGENT_VERCEL_TOKEN!;
  await storage("logA", true);
  await storage("witnessB", true);
  await projectRead(env.AGENT_VERCEL_PROJECT_ID!, agent);
  const active = await projectRead(project, env.VERCEL_TOKEN!);
  assert.match(active, /^dpl_[a-zA-Z0-9_-]+$/);
  for (const store of Object.keys(buckets) as Store[]) await storage(store, false);
  for (const operation of ["read", "promote", "rollback"] as const) {
    const response = await vercel(project, agent, operation, active);
    await response.body?.cancel();
    assert([401, 403, 404].includes(response.status));
  }
  assert.equal(await projectRead(project, env.VERCEL_TOKEN!), active);
  return {
    agent_denied_log_a: true, agent_denied_witness_b: true, agent_denied_media: true,
    agent_denied_edge: true, agent_denied_vercel: true, authorized_controls_passed: true, evidence_redacted: true,
  };
}
