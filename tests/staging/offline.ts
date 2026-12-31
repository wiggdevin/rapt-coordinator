import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { IncompatibleShellError, SerializedShellCoordinator } from "../../src/coordinator/vercel.js";
import { canonicalJson } from "../../src/ledger/wal.js";
import { shellFixture } from "./shell.js";
import { open } from "./stores.js";

export const offline = "drill-04-ops-offline-litmus";

export async function rollback() {
  const { ids, live, publish, restore, provider, project, token } = await shellFixture(offline);
  const original = await live();
  try {
    if (original === "a") await publish("b", "setup");
    assert.equal(await live(), "b");

    // The setup publication has its own ledger. The emergency coordinator
    // starts with no approvals or decisions and no primary adapter.
    const { ledger, logA } = open(offline + "/emergency");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const fields = {
      project_id: project, source_deployment_id: ids.get("b")!, target_deployment_id: ids.get("a")!,
      target_shell_version: "1.0.0", expected_epoch: 0, lease_generation: 1, primary_available: false,
      expires_at: new Date(Date.now() + 120_000).toISOString(), nonce: randomUUID(),
    };
    const signature = sign(null, Buffer.from(canonicalJson(fields)), privateKey).toString("base64");
    let attempts = 0;
    const coordinator = new SerializedShellCoordinator(project, {
      ...provider,
      async rollback(...args) {
        attempts++;
        return provider.rollback(...args);
      },
    }, logA, ledger, () => new Date(), {
      verifyEmergencyAuthorization: async ({ signature, ...body }) =>
        verify(null, Buffer.from(canonicalJson(body)), publicKey, Buffer.from(signature, "base64")),
    });
    const run = (minimum: string) => coordinator.standaloneEmergencyRollback({
      authorization: { ...fields, signature }, holderId: "runner", tokenId: "staging", token,
      rollbackTargetDeploymentId: fields.target_deployment_id, rollbackTargetShellVersion: fields.target_shell_version,
      primaryDbRecovered: false, activeEditionMinShellVersions: [minimum], pollIntervalMs: 750,
    });
    await assert.rejects(run("2.0.0"), IncompatibleShellError);
    assert.equal(attempts, 0);
    assert.equal(await coordinator.readLease(), null);
    assert.equal(await live(), "b");

    const result = await run("1.0.0");
    assert(attempts > 0 && result.status === "rolled_back");
    assert.equal(result.productionDeploymentId, fields.target_deployment_id);
    assert.equal(await live(), "a");
    const cold = await open(offline + "/emergency").ledger.audit();
    assert(cold.epoch === 1 && cold.witnessedSeq === 1 && cold.logASeq === 1);
    assert.equal(await coordinator.readLease(), null);
    return { offline_rollback: true, incompatible_shell_refused: true };
  } finally {
    await restore(original);
  }
}
