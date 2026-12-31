import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readStorageConfig } from "../../src/config/index.js";
import { S3Client, StorageAuthError, StorageResponseError } from "../../src/storage/s3.js";
import { emptyPrefix, transport, removed, resetResponse, started } from "./stores.js";

export const isolationName = "drill-09-agent-isolation-negative";
const env = process.env;
type Store = keyof typeof buckets;
const buckets = {
  logA: "R2_BUCKET_WAL", witnessB: "WITNESS_B_BUCKET", media: "R2_BUCKET_MEDIA", edgeStorage: "R2_BUCKET_EDGE",
} as const;

export function isolationConfigured() {
  const missing = [
    "AGENT_R2_ACCESS_KEY_ID", "AGENT_R2_SECRET_ACCESS_KEY", "AGENT_R2_BUCKET",
    "AGENT_WITNESS_B_ACCESS_KEY_ID", "AGENT_WITNESS_B_SECRET_ACCESS_KEY", "AGENT_WITNESS_B_BUCKET",
    "AGENT_VERCEL_TOKEN", "AGENT_VERCEL_PROJECT_ID", buckets.media, buckets.edgeStorage,
  ].filter(key => !env[key]?.trim());
  for (const key of missing) console.error("Provider drill failed: " + isolationName + " missing " + key);
  return missing.length === 0;
}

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
          resetResponse();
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
    await emptyPrefix(client(store, role, true), store, started + 480_000);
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
    method: action === "read" ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: action === "read" ? undefined : "{}",
    redirect: "manual", signal: AbortSignal.timeout(15_000),
  }));
}

async function projectRead(project: string, token: string) {
  const response = await vercel(project, token);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.id, project);
  const active = data.targets?.production?.id;
  assert.match(active, /^dpl_[a-zA-Z0-9_-]+$/);
  return active as string;
}

// Confirm the routes on a project where the agent has deploy rights. Both
// actions target the active version and must return the provider's no-op errors.
async function agentControls(expected?: string) {
  await storage("logA", true);
  await storage("witnessB", true);
  const project = env.AGENT_VERCEL_PROJECT_ID!;
  const agent = env.AGENT_VERCEL_TOKEN!;
  const active = await projectRead(project, agent);
  if (expected) assert.equal(active, expected);
  for (const [action, status, code] of [
    ["promote", 409, "conflict"], ["rollback", 422, "unprocessable_entity"],
  ] as const) {
    const response = await vercel(project, agent, action, active);
    assert.equal(response.status, status);
    assert.equal((await response.json()).error?.code, code);
    resetResponse();
  }
  assert.equal(await projectRead(project, agent), active);
  return active;
}

export async function isolation() {
  const project = env.VERCEL_PROJECT_ID!;
  const agent = env.AGENT_VERCEL_TOKEN!;
  const own = await agentControls();
  const active = await projectRead(project, env.VERCEL_TOKEN!);
  for (const store of Object.keys(buckets) as Store[]) await storage(store, false);
  for (const operation of ["read", "promote", "rollback"] as const) {
    const response = await vercel(project, agent, operation, active);
    await response.body?.cancel();
    assert([401, 403, 404].includes(response.status));
    resetResponse();
  }
  assert.equal(await projectRead(project, env.VERCEL_TOKEN!), active);
  await agentControls(own);
  return {
    agent_denied_log_a: true, agent_denied_witness_b: true, agent_denied_media: true,
    agent_denied_edge: true, agent_denied_vercel: true, authorized_controls_passed: true, evidence_redacted: true,
  };
}
