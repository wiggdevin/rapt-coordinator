import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { IncompatibleShellError } from "../../src/coordinator/vercel.js";
import { canonicalJson, sha256Hex } from "../../src/ledger/wal.js";
import { DrillCoordinator, shellFixture } from "./shell.js";
import { open } from "./stores.js";

export const offline = "drill-04-ops-offline-litmus";

export async function rollback() {
  const { ids, live, publish, restore, provider, project, token } = await shellFixture(offline);
  const original = await live();
  let failure: unknown;
  try {
    if (original === "a") await publish("b", "setup");
    assert.equal(await live(), "b");

    // Separate ledgers prevent the incompatible edition from being removed
    // or overwritten just to permit the second rollback. Neither has a primary.
    for (const minimum of ["2.0.0", "1.0.0"]) {
      const prefix = offline + (minimum === "2.0.0" ? "/incompatible" : "/emergency");
      const seed = open(prefix).ledger;
      const grant = {
        epoch: 1, op_id: "publish", op_type: "EDITION_POINTER_SET" as const,
        payload: {
          edition_id: "shell", bundle_sha256: sha256Hex("shell"), release_epoch: 1,
          publication_rev: 1, min_shell_version: minimum, approval_id: "approve-shell",
        },
      };
      const { entry } = await seed.proposeGrant(grant);
      assert((await seed.commitGrant({ epoch: 1, op_id: grant.op_id, ref_seq: entry.seq })).witnessed);
      const { ledger, logA } = open(prefix);
      const state = await ledger.audit();
      assert.equal(state.editions.get("shell")?.min_shell_version, minimum);
      assert.equal(state.witnessedSeq, 2);

      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const fields = {
        project_id: project, source_deployment_id: ids.get("b")!, target_deployment_id: ids.get("a")!,
        target_shell_version: "1.0.0", expected_epoch: 1, lease_generation: 1, primary_available: false,
        expires_at: new Date(Date.now() + 120_000).toISOString(), nonce: randomUUID(),
      };
      const signature = sign(null, Buffer.from(canonicalJson(fields)), privateKey).toString("base64");
      let reads = 0, promotions = 0, rollbacks = 0;
      const coordinator = new DrillCoordinator(project, {
        getSettlementInfo(...args) { reads++; return provider.getSettlementInfo(...args); },
        promote(...args) { promotions++; return provider.promote(...args); },
        rollback(...args) { rollbacks++; return provider.rollback(...args); },
      }, logA, ledger, () => new Date(), {
        verifyEmergencyAuthorization: async ({ signature, ...body }) =>
          verify(null, Buffer.from(canonicalJson(body)), publicKey, Buffer.from(signature, "base64")),
      });
      const run = () => coordinator.standaloneEmergencyRollback({
        authorization: { ...fields, signature }, holderId: "runner", tokenId: "staging", token,
        rollbackTargetDeploymentId: fields.target_deployment_id, rollbackTargetShellVersion: fields.target_shell_version,
        primaryDbRecovered: false, activeEditionMinShellVersions: [], pollIntervalMs: 750,
      });
      if (minimum === "2.0.0") {
        await assert.rejects(run(), IncompatibleShellError);
        assert.equal(reads + promotions + rollbacks, 0);
        assert.equal(await live(), "b");
        assert.equal((await open(prefix).ledger.audit()).logASeq, 2);
      } else {
        const result = await run();
        assert(reads > 0 && promotions === 0 && rollbacks > 0 && result.status === "rolled_back" && result.pointersPending);
        assert.equal(result.productionDeploymentId, fields.target_deployment_id);
        assert.equal(await live(), "a");
        const cold = await open(prefix).ledger.audit();
        assert(cold.epoch === 2 && cold.witnessedSeq === 3 && cold.logASeq === 3);
      }
      assert.equal(await coordinator.readLease(), null);
    }
    return { offline_rollback: true, incompatible_shell_refused: true };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await restore(original, failure);
  }
}
