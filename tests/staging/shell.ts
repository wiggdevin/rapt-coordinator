import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { VercelAliasRequestSchema } from "../../src/contract/jan-v1-contract.js";
import { SerializedShellCoordinator, SettlementFreezeError, type VercelApiClient } from "../../src/coordinator/vercel.js";
import { sha256Hex } from "../../src/ledger/wal.js";
import { open, requests, started } from "./stores.js";

export const shell = "drill-01-vercel-settlement";
const project = process.env.VERCEL_PROJECT_ID!;
const invalid = "invalid-drill-token";
const team = process.env.VERCEL_TEAM_ID!;
const token = process.env.VERCEL_TOKEN!;
type Version = "a" | "b";

// Only the API origin receives authorization. Never follow a redirect or
// include provider responses in diagnostics. Reserve time for restoration.
let restoring = false;
async function request(url: URL, method = "GET", auth?: string) {
  const remaining = started + (restoring ? 360_000 : 180_000) - Date.now();
  assert(remaining > 0 && requests.vercel < (restoring ? 500 : 250));
  requests.vercel++;
  return fetch(new Request(url, {
    method, redirect: "error", signal: AbortSignal.timeout(Math.min(remaining, 8000)),
    headers: auth ? { Authorization: "Bearer " + auth, "Content-Type": "application/json" } : {},
    body: method === "POST" ? "{}" : undefined,
  }));
}
function api(path: string, method = "GET", auth = token) {
  const url = new URL("https://api.vercel.com" + path);
  url.searchParams.set("teamId", team);
  return request(url, method, auth);
}
async function read(path: string) {
  const response = await api(path);
  assert(response.ok);
  return response.json();
}
async function version(host: string): Promise<Version> {
  assert.match(host, /^[a-z0-9-]+\.vercel\.app$/);
  const response = await request(new URL("https://" + host + "/version.json"));
  assert(response.ok);
  const value = await response.json();
  assert(value.drill === "shell" && ["a", "b"].includes(value.version));
  return value.version;
}

async function checkRefusal(response: Response) {
  assert(response.status === 401 || response.status === 403);
  assert((await response.json())?.error?.invalidToken === true);
}

export class DrillCoordinator extends SerializedShellCoordinator {
  override waitForPositiveSettlement(params: Parameters<SerializedShellCoordinator["waitForPositiveSettlement"]>[0]) {
    return super.waitForPositiveSettlement({ ...params, maxPolls: params.maxPolls ?? 60 });
  }
}

export async function shellFixture(drill: string) {
  const info = async () => {
    const value = await read("/v9/projects/" + project + "?rollbackInfo=true");
    assert.equal(value.id, project);
    const target = value.targets.production;
    const alias = value.lastAliasRequest;
    return {
      productionDeploymentId: target.id as string,
      lastAliasRequest: alias ? VercelAliasRequestSchema.parse({ ...alias, requestedAt: Number(alias.requestedAt) }) : null,
    };
  };
  const { deployments } = await read("/v7/deployments?state=READY&target=production&limit=100&projectId=" + project);
  const ids = new Map<Version, string>();
  for (const deployment of deployments.sort((x: { created: number }, y: { created: number }) => y.created - x.created)) {
    const label = deployment.meta?.shellVersion;
    if ((label !== "a" && label !== "b") || ids.has(label)) continue;
    assert.equal(deployment.projectId, project);
    assert(Number.isSafeInteger(deployment.created));
    assert.match(deployment.uid, /^dpl_[a-zA-Z0-9]+$/);
    ids.set(label, deployment.uid);
  }
  assert.equal(new Set(ids.values()).size, 2);
  const { domains } = await read("/v9/projects/" + project + "/domains");
  const verified = domains.filter((domain: { verified: boolean }) => domain.verified === true);
  assert.equal(verified.length, 1);
  const address = verified[0].name;
  async function live() {
    for (let poll = 0; poll < 15; poll++) {
      const state = await info();
      const status = state.lastAliasRequest?.jobStatus;
      if (status !== "pending" && status !== "in-progress") {
        const served = await version(address);
        if (state.productionDeploymentId === ids.get(served)) return served;
      }
      await sleep(500);
    }
    throw new Error("Alias still unsettled");
  }

  const denied = new Error("Promotion refused");
  let conflicts = 0;
  const provider: VercelApiClient = {
    getSettlementInfo: info,
    async promote(id, target, auth) {
      assert.equal(id, project);
      const res = await api("/v10/projects/" + project + "/promote/" + target, "POST", auth);
      if (res.status === 409) conflicts++;
      if (auth === invalid) {
        await checkRefusal(res);
        throw denied;
      }
      await res.body?.cancel();
      return { status: res.status };
    },
    async rollback(id, target, auth) {
      assert.notEqual(drill, shell);
      assert.equal(id, project);
      assert.equal(target, ids.get("a"));
      const res = await api("/v1/projects/" + project + "/rollback/" + target, "POST", auth);
      await res.body?.cancel();
      return { status: res.status };
    },
  };

  // Each independent publication uses a disposable primary and a real
  // ledger. A frozen lease must never be released to make cleanup succeed.
  async function publish(target: Version, operation: string) {
    const prefix = drill + "/" + operation;
    const { ledger, logA } = open(prefix);
    const coordinator = new DrillCoordinator(project, provider, logA, ledger);
    const deployment = ids.get(target)!;
    const now = Date.now();
    let activated = false;
    let initial = true;
    const result = coordinator.executeForwardPublication({
      holderId: "runner", tokenId: "staging", token: operation === "denial" ? invalid : token,
      opId: operation, intentId: operation,
      minShellVersion: "1.0.0", publicationRev: 1, pollIntervalMs: 750,
      approval: {
        approval_id: operation, edition_id: "shell", release_epoch: 1, git_sha: process.env.GITHUB_SHA!,
        deployment_id: deployment, env_config_digest: sha256Hex(shell), bundle_sha256: sha256Hex(target),
        release_rev: 1, rights_rev: 1, receipt_id: operation, proposer_id: "fixture", approver_id: "runner",
        pre_signed_rollback_targets: [], nonce: operation, issued_at: new Date(now).toISOString(),
        expires_at: new Date(now + 600_000).toISOString(), signature: "fixture",
      },
      primary: {
        async validatePreconditions() {
          if (!initial) {
            // The public address may briefly lag a successful alias job.
            for (let attempt = 0; attempt < 6; attempt++) {
              if (await version(address).catch(() => undefined) === target) break;
              if (attempt === 5) assert.fail();
              await sleep(500);
            }
          }
          initial = false;
          return { ok: true };
        },
        async activatePointerAndConsumeApproval() { activated = true; },
        async isPointerActivatedAndApprovalConsumed() { return activated; },
        async revertEditionPointersBeforeShellRollback() { assert.fail(); },
      },
    });
    if (operation === "denial") {
      await assert.rejects(result, error => error === denied);
      assert.equal(await live(), "a");
      return;
    }
    if (operation === "conflict") {
      await assert.rejects(result, error => error instanceof SettlementFreezeError &&
        error.message.includes("repeatedly returned 409"));
      assert.equal(conflicts, 5);
      assert.equal(await live(), target);
      assert.equal((await coordinator.readLease())?.lease.intent.op_id, operation);
      assert(!activated);
      assert.equal((await open(prefix).ledger.audit()).logASeq, 0);
      assert.equal(await ledger.getDecision(operation), null);
      return;
    }
    const done = await result;
    assert.equal(done.productionDeploymentId, deployment);
    assert.equal(await live(), target);
    const state = await open(prefix).ledger.audit();
    assert.equal(state.witnessedSeq, done.ledgerSeq);
    assert.equal(state.editions.get("shell")?.approval_id, operation);
    assert.equal(await coordinator.readLease(), null);
  }

  async function restore(original: Version, failure?: unknown) {
    restoring = true;
    // Leave the final 20 seconds for a direct restore, even after a lost POST.
    async function waitForLatePost() {
      const remaining = started + 340_000 - Date.now();
      if (remaining > 0) await sleep(Math.min(10_000, remaining));
    }
    let waited = false;
    try {
      if (await live() !== original) await publish(original, "restore");
      // A POST with a lost response may still displace the restored alias.
      if (failure !== undefined) { await waitForLatePost(); waited = true; }
      assert.equal(await live(), original);
    } catch (restoreError) {
      // Storage can be unavailable after the forward POST. Only restore
      // this staging project's known baseline. A rescue never earns proof.
      if (!waited) await waitForLatePost();
      const baseline = ids.get(original)!;
      while (Date.now() < started + 360_000 && requests.vercel < 500) {
        try {
          const state = await info();
          if (state.productionDeploymentId !== baseline) {
            const { status } = await provider.promote(project, baseline, token);
            if (status === 201 && await live() === original) break;
          } else if (await live() === original) break;
        } catch { /* Re-read the target after a failed read or uncertain POST. */ }
        const remaining = started + 360_000 - Date.now();
        if (remaining > 0) await sleep(Math.min(500, remaining));
      }
      throw failure ?? restoreError;
    } finally { restoring = false; }
  }
  return { ids, live, publish, restore, provider, project, token };
}

export async function settlement() {
  const { live, publish, restore } = await shellFixture(shell);
  let failure: unknown;
  try {
    if (await live() === "b") await publish("a", "normalize");
    const readBack = await api("/v9/projects/" + project + "?rollbackInfo=true", "GET", invalid);
    await checkRefusal(readBack);
    // Take a valid baseline and lease, then pass the invalid token to the coordinator's POST.
    await publish("b", "denial");
    await publish("b", "forward");
    await publish("b", "conflict");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await restore("a", failure);
  }
  return { alias_settled: true, conflict_frozen: true, invalid_token_refused: true };
}
