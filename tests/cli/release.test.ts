import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalEnvelope, VercelAliasRequest } from "../../src/contract/jan-v1-contract.js";
import {
  main,
  parseReleaseArgs,
  ReleaseCliError,
  runReleaseCli,
  verifyStagedApproval,
  type ReleaseEnvironment,
} from "../../src/cli/release.js";
import { createStoresFromEnv, type StorageEnvironment } from "../../src/config/index.js";
import type { PrimaryPublicationAdapter, VercelApiClient, VercelProjectSettlementInfo } from "../../src/coordinator/vercel.js";
import { TwoPhaseLedger } from "../../src/ledger/wal.js";
import { FakeS3, testEnv } from "../storage/fakes.js";

const COMMIT = "0e14df7eac489b91d2d2bb118de61bb4834f8431";
const PROJECT_ID = "prj_rapt_prod_test";
const BASE_NOW = new Date("2027-01-02T12:00:00.000Z");

function makeApproval(overrides: Partial<ApprovalEnvelope> = {}): ApprovalEnvelope {
  return {
    approval_id: "appr_001",
    edition_id: "ed_snow_globe_v1",
    release_epoch: 0,
    git_sha: COMMIT,
    deployment_id: "dpl_staged_new_001",
    env_config_digest: "a".repeat(64),
    bundle_sha256: "b".repeat(64),
    release_rev: 1,
    rights_rev: 1,
    receipt_id: "rcpt_001",
    proposer_id: "agent-release-bot",
    approver_id: "devin-owner",
    pre_signed_rollback_targets: ["dpl_prev_live_000"],
    nonce: "nonce-001",
    issued_at: "2027-01-02T11:30:00.000Z",
    expires_at: "2027-01-02T15:00:00.000Z",
    signature: "signed-webauthn-assertion",
    ...overrides,
  };
}

function makeStaged(overrides: Record<string, unknown> = {}) {
  return {
    commit: COMMIT,
    deploymentId: "dpl_staged_new_001",
    url: "https://raptcards-staged-001.vercel.app",
    orgId: "team_rapt_test",
    projectId: PROJECT_ID,
    prevUrl: "https://raptcards-prev-000.vercel.app",
    recordDbPending: false,
    ...overrides,
  };
}

class FakeVercel implements VercelApiClient {
  productionDeploymentId: string | null = "dpl_prev_live_000";
  lastAliasRequest: VercelAliasRequest | null = null;
  promoteCalls: string[] = [];
  rollbackCalls: string[] = [];
  private ts = 1_798_900_000_000;

  async promote(_projectId: string, deploymentId: string): Promise<{ status: number }> {
    this.promoteCalls.push(deploymentId);
    const from = this.productionDeploymentId;
    this.productionDeploymentId = deploymentId;
    this.lastAliasRequest = {
      fromDeploymentId: from,
      toDeploymentId: deploymentId,
      jobStatus: "succeeded",
      requestedAt: ++this.ts,
      type: "promote",
    };
    return { status: 201 };
  }

  async rollback(_projectId: string, deploymentId: string): Promise<{ status: number }> {
    this.rollbackCalls.push(deploymentId);
    const from = this.productionDeploymentId;
    this.productionDeploymentId = deploymentId;
    this.lastAliasRequest = {
      fromDeploymentId: from,
      toDeploymentId: deploymentId,
      jobStatus: "succeeded",
      requestedAt: ++this.ts,
      type: "rollback",
    };
    return { status: 201 };
  }

  async getSettlementInfo(): Promise<VercelProjectSettlementInfo> {
    return {
      productionDeploymentId: this.productionDeploymentId,
      lastAliasRequest: this.lastAliasRequest ? { ...this.lastAliasRequest } : null,
    };
  }
}

class FakePrimary implements PrimaryPublicationAdapter {
  activated = new Set<string>();
  revertedEpochs: number[] = [];

  async validatePreconditions() {
    return { ok: true };
  }
  async activatePointerAndConsumeApproval(params: { approvalId: string }) {
    this.activated.add(params.approvalId);
  }
  async isPointerActivatedAndApprovalConsumed(approvalId: string) {
    return this.activated.has(approvalId);
  }
  async revertEditionPointersBeforeShellRollback(newEpoch: number) {
    this.revertedEpochs.push(newEpoch);
  }
}

function makeStores() {
  const pair = generateKeyPairSync("ed25519");
  const s3 = new FakeS3();
  const storageEnv: StorageEnvironment = {
    ...testEnv(),
    WAL_CHECKPOINT_PUBLIC_KEY_PEM: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    WAL_CHECKPOINT_PRIVATE_KEY_PEM: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const direct = createStoresFromEnv(storageEnv, { fetch: s3.fetch });
  return {
    s3,
    storageEnv,
    storageRuntime: { fetch: s3.fetch },
    ...direct,
  };
}

describe("release CLI", () => {
  let dir: string;
  let stagedPath: string;
  let approvalPath: string;
  let verifierModulePath: string;
  const baseEnv: ReleaseEnvironment = { VERCEL_TOKEN: "vercel_secret_test_token_999" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rapt-release-cli-"));
    stagedPath = join(dir, "staged.json");
    approvalPath = join(dir, "approval.json");
    verifierModulePath = join(dir, "verifier.mjs");
    writeFileSync(stagedPath, JSON.stringify(makeStaged()));
    writeFileSync(approvalPath, JSON.stringify(makeApproval()));
    writeFileSync(
      verifierModulePath,
      "export function createAuthVerifier() {\n" +
      "  return {\n" +
      "    expectedApproval: 'signed-webauthn-assertion',\n" +
      "    expectedTarget: 'signed-retarget',\n" +
      "    async verifyApprovalSignature(a) { return a.signature === this.expectedApproval; },\n" +
      "    async verifyTakeoverTargetAuthorization(a) { return a.signature === this.expectedTarget; },\n" +
      "  };\n" +
      "}\n",
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("verifies matching staged manifest and approval envelope", () => {
    const out = verifyStagedApproval({
      staged: makeStaged(),
      approval: makeApproval(),
      minShellVersion: "1.2.0",
      publicationRev: 2,
      now: () => BASE_NOW,
    });
    expect(out.staged.deploymentId).toBe("dpl_staged_new_001");
    expect(out.approval.approval_id).toBe("appr_001");
    expect(out.publicationRev).toBe(2);
  });

  it("rejects mismatched deploymentId, mismatched commit, expired approval, and invalid SemVer", () => {
    expect(() =>
      verifyStagedApproval({
        staged: makeStaged({ deploymentId: "dpl_other" }),
        approval: makeApproval(),
        minShellVersion: "1.0.0",
        publicationRev: 1,
        now: () => BASE_NOW,
      }),
    ).toThrow("deploymentId does not match");

    expect(() =>
      verifyStagedApproval({
        staged: makeStaged({ commit: "1".repeat(40) }),
        approval: makeApproval(),
        minShellVersion: "1.0.0",
        publicationRev: 1,
        now: () => BASE_NOW,
      }),
    ).toThrow("must exactly match 40-character approval git_sha");

    expect(() =>
      verifyStagedApproval({
        staged: makeStaged(),
        approval: makeApproval({ expires_at: "2027-01-02T11:59:59.000Z" }),
        minShellVersion: "1.0.0",
        publicationRev: 1,
        now: () => BASE_NOW,
      }),
    ).toThrow("expired");

    expect(() =>
      verifyStagedApproval({
        staged: makeStaged(),
        approval: makeApproval(),
        minShellVersion: "v1.0",
        publicationRev: 1,
        now: () => BASE_NOW,
      }),
    ).toThrow("SemVer");
  });

  it("fails closed on unknown, duplicate, conflicting, or missing flag values and redacts positional args", async () => {
    const baseRollback = [
      "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
      "--target-shell-version", "1.0.0", "--holder", "op", "--token-id", "tok",
      "--primary-recovered", "false", "--approval", approvalPath,
    ];
    expect(() => parseReleaseArgs(["status", "--project", PROJECT_ID, "--token", "secret"])).toThrow("VERCEL_TOKEN");
    expect(() => parseReleaseArgs(["status", "--project", PROJECT_ID, "--token=secret"])).toThrow("VERCEL_TOKEN");
    expect(() => parseReleaseArgs([...baseRollback, "--active-min-versions", "2.0.0"])).toThrow("Unknown or unsupported flag");
    expect(() => parseReleaseArgs([...baseRollback, "--active-min-version", "1.0.0", "--dry-run", "--execute"])).toThrow("Cannot combine --execute and --dry-run");
    expect(() => parseReleaseArgs([...baseRollback, "--active-min-version", "1.0.0", "--holder", "op2"])).toThrow("Duplicate flag --holder");
    expect(() => parseReleaseArgs([...baseRollback, "--no-active-primary-editions", "--active-min-version", "1.0.0"])).toThrow("Cannot combine");
    expect(() => parseReleaseArgs(baseRollback)).toThrow("Provide --active-min-version");
    expect(() => parseReleaseArgs(["promote", "--staged", "--approval", approvalPath])).toThrow("Missing value for --staged");
    expect(() => parseReleaseArgs([
      "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
      "--target-shell-version", "1.0.0", "--holder", "op", "--token-id", "tok",
      "--primary-recovered", "false", "--no-active-primary-editions",
    ])).toThrow("requires signed target authorization");

    const errs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) => void errs.push(String(line)));
    await main(["status", "secret-positional-marker-xyz"]);
    expect(process.exitCode).toBe(1);
    expect(errs.join("\n")).not.toContain("secret-positional-marker-xyz");
  });

  it("runs verify-staged offline without any token or storage", async () => {
    const res = await runReleaseCli(
      ["verify-staged", "--staged", stagedPath, "--approval", approvalPath, "--min-shell-version", "1.0.0", "--publication-rev", "1"],
      { env: {}, now: () => BASE_NOW },
    );
    expect(res).toMatchObject({
      ok: true,
      command: "verify-staged",
      projectId: PROJECT_ID,
      deploymentId: "dpl_staged_new_001",
      approvalId: "appr_001",
    });
  });

  it("reads status strictly read-only through guardTransport and excludes withdrawn editions from activeEditions", async () => {
    const stores = makeStores();
    const ledger = new TwoPhaseLedger(stores.logA, stores.witnessB, {
      cipher: stores.cipher,
      checkpoints: stores.checkpoints,
    });
    const prop = await ledger.proposeGrant({
      epoch: 0,
      op_id: "op-ed-1",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "ed_withdrawn",
        bundle_sha256: "b".repeat(64),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 0,
        approval_id: "appr_old",
      },
    });
    await ledger.commitGrant({ epoch: 0, op_id: "op-ed-1", ref_seq: prop.entry.seq });
    await ledger.recordRestriction({
      epoch: 0,
      op_id: "op-withdraw-1",
      op_type: "WITHDRAW_EDITION",
      payload: { edition_id: "ed_withdrawn" },
    });
    const beforeCount = stores.s3.requests.length;

    const vercel = new FakeVercel();
    const res = await runReleaseCli(["status", "--staged", stagedPath], {
      env: { ...stores.storageEnv, ...baseEnv },
      vercel,
      storageRuntime: stores.storageRuntime,
      now: () => BASE_NOW,
    });
    expect(res).toMatchObject({
      ok: true,
      command: "status",
      projectId: PROJECT_ID,
      productionDeploymentId: "dpl_prev_live_000",
      lease: null,
      ledger: { activeEditions: 0, withdrawnEditions: 1 },
    });
    expect(vercel.promoteCalls).toEqual([]);
    expect(vercel.rollbackCalls).toEqual([]);
    const statusRequests = stores.s3.requests.slice(beforeCount);
    expect(statusRequests.length).toBeGreaterThan(0);
    expect(statusRequests.every((r) => r.method === "GET")).toBe(true);
  });

  it("defaults promote to GET-only dry-run and executes full serialized promotion with --execute", async () => {
    const stores = makeStores();
    const vercel = new FakeVercel();
    const primary = new FakePrimary();
    const env = { ...stores.storageEnv, ...baseEnv };
    const baseArgs = [
      "promote",
      "--staged", stagedPath,
      "--approval", approvalPath,
      "--min-shell-version", "1.0.0",
      "--publication-rev", "1",
      "--holder", "operator-1",
      "--token-id", "tok-prod-1",
      "--poll-interval-ms", "0",
      "--retry-backoff-ms", "0",
    ];

    const dry = await runReleaseCli(baseArgs, {
      env,
      vercel,
      primary,
      storageRuntime: stores.storageRuntime,
      now: () => BASE_NOW,
    });
    expect(dry).toMatchObject({
      ok: true,
      mode: "dry-run",
      currentProductionDeploymentId: "dpl_prev_live_000",
      targetDeploymentId: "dpl_staged_new_001",
    });
    expect(vercel.promoteCalls).toEqual([]);
    expect(primary.activated.size).toBe(0);
    expect(stores.s3.requests.every((r) => r.method === "GET")).toBe(true);

    const live = await runReleaseCli([...baseArgs, "--auth-verifier-module", verifierModulePath, "--execute"], {
      env,
      vercel,
      primary,
      storageRuntime: stores.storageRuntime,
      now: () => BASE_NOW,
    });
    expect(live).toMatchObject({
      ok: true,
      mode: "execute",
      status: "LIVE_VERIFIED",
      productionDeploymentId: "dpl_staged_new_001",
    });
    expect(vercel.promoteCalls).toEqual(["dpl_staged_new_001"]);
    expect(primary.activated.has("appr_001")).toBe(true);

    // Promote without verifier must fail closed on --execute
    await expect(
      runReleaseCli([...baseArgs, "--execute"], {
        env,
        vercel,
        primary,
        storageRuntime: stores.storageRuntime,
        now: () => BASE_NOW,
      }),
    ).rejects.toThrow("auth verifier");

    const ledger = new TwoPhaseLedger(stores.logA, stores.witnessB, {
      cipher: stores.cipher,
      checkpoints: stores.checkpoints,
    });
    const state = await ledger.reconstruct();
    expect(state.editions.get("ed_snow_globe_v1")?.bundle_sha256).toBe("b".repeat(64));

    // Rollback dry-run and execute must both catch --no-active-primary-editions contradiction and min_shell_version violation
    for (const extra of [[], ["--execute"]]) {
      await expect(
        runReleaseCli(
          [
            "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
            "--target-shell-version", "1.0.0", "--holder", "op", "--token-id", "tok",
            "--primary-recovered", "true", "--no-active-primary-editions",
            "--approval", approvalPath, "--auth-verifier-module", verifierModulePath, ...extra,
          ],
          { env, vercel, primary, storageRuntime: stores.storageRuntime, now: () => BASE_NOW },
        ),
      ).rejects.toThrow("Contradictory compatibility evidence");
    }

    const prop2 = await ledger.proposeGrant({
      epoch: 0,
      op_id: "op-ed-200",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "ed_requires_v2",
        bundle_sha256: "c".repeat(64),
        min_shell_version: "2.0.0",
        publication_rev: 2,
        release_epoch: 0,
        approval_id: "appr_v2",
      },
    });
    await ledger.commitGrant({ epoch: 0, op_id: "op-ed-200", ref_seq: prop2.entry.seq });
    for (const extra of [[], ["--execute"]]) {
      await expect(
        runReleaseCli(
          [
            "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
            "--target-shell-version", "1.0.0", "--holder", "op", "--token-id", "tok",
            "--primary-recovered", "true", "--active-min-version", "1.0.0",
            "--approval", approvalPath, "--auth-verifier-module", verifierModulePath, ...extra,
          ],
          { env, vercel, primary, storageRuntime: stores.storageRuntime, now: () => BASE_NOW },
        ),
      ).rejects.toThrow("older than an active ledger edition minimum");
    }
    expect(vercel.rollbackCalls).toEqual([]);
  });

  it("refuses rollback target absent from pre_signed_rollback_targets and requires auth verifier on execute", async () => {
    const stores = makeStores();
    const vercel = new FakeVercel();
    const primary = new FakePrimary();
    const env = { ...stores.storageEnv, ...baseEnv };

    await expect(
      runReleaseCli(
        [
          "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_unapproved_999",
          "--target-shell-version", "1.0.0", "--holder", "op", "--token-id", "tok",
          "--primary-recovered", "true", "--active-min-version", "1.0.0", "--approval", approvalPath,
        ],
        { env, vercel, primary, storageRuntime: stores.storageRuntime, now: () => BASE_NOW },
      ),
    ).rejects.toThrow("pre_signed_rollback_targets");

    await expect(
      runReleaseCli(
        [
          "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
          "--target-shell-version", "1.0.0", "--holder", "op", "--token-id", "tok",
          "--primary-recovered", "true", "--active-min-version", "1.0.0", "--approval", approvalPath, "--execute",
        ],
        { env, vercel, primary, storageRuntime: stores.storageRuntime, now: () => BASE_NOW },
      ),
    ).rejects.toThrow("auth verifier");

    const expiredApprovalPath = join(dir, "expired-approval.json");
    writeFileSync(
      expiredApprovalPath,
      JSON.stringify(makeApproval({ issued_at: "2026-12-01T11:30:00.000Z", expires_at: "2026-12-01T15:00:00.000Z" })),
    );
    await expect(
      runReleaseCli(
        [
          "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
          "--target-shell-version", "1.0.0", "--holder", "op", "--token-id", "tok",
          "--primary-recovered", "true", "--active-min-version", "1.0.0",
          "--approval", expiredApprovalPath, "--auth-verifier-module", verifierModulePath,
        ],
        { env, vercel, primary, storageRuntime: stores.storageRuntime, now: () => BASE_NOW },
      ),
    ).rejects.toThrow("expired");
  });

  it("supports verified takeover rollback and reports exit code 2 when blocked on pending primary activation", async () => {
    const stores = makeStores();
    const vercel = new FakeVercel();
    const primary = new FakePrimary();
    const env = { ...stores.storageEnv, ...baseEnv };
    const ledger = new TwoPhaseLedger(stores.logA, stores.witnessB, {
      cipher: stores.cipher,
      checkpoints: stores.checkpoints,
    });

    const { SerializedShellCoordinator } = await import("../../src/coordinator/vercel.js");
    const crashed = new SerializedShellCoordinator(PROJECT_ID, vercel, stores.logA, ledger, () => BASE_NOW);
    const baseline = await vercel.getSettlementInfo();
    await crashed.acquireLease({
      holderId: "crashed-publisher",
      tokenId: "tok-old",
      intent: {
        intent_id: "intent-crashed-1",
        op_id: "op-crashed-1",
        publication_rev: 1,
        expected_epoch: 0,
        action: "PROMOTE",
        prev_deployment_id: "dpl_prev_live_000",
        target_deployment_id: "dpl_bad_live_002",
        prev_last_alias_request: baseline.lastAliasRequest,
        started_at: BASE_NOW.toISOString(),
      },
    });
    await vercel.promote(PROJECT_ID, "dpl_bad_live_002");

    // First verify blocked_pending_primary_activation returns ok: false & exit code 2
    const prop = await ledger.proposeGrant({
      epoch: 0,
      op_id: "op-crashed-1",
      op_type: "EDITION_POINTER_SET",
      payload: {
        edition_id: "ed_snow_globe_v1",
        bundle_sha256: "b".repeat(64),
        min_shell_version: "1.0.0",
        publication_rev: 1,
        release_epoch: 0,
        approval_id: "appr_pending_001",
      },
    });
    await ledger.commitGrant({ epoch: 0, op_id: "op-crashed-1", ref_seq: prop.entry.seq });

    const outLines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => void outLines.push(String(line)));
    await main(
      [
        "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
        "--target-shell-version", "1.0.0", "--holder", "takeover-op", "--token-id", "tok-new",
        "--primary-recovered", "true", "--active-min-version", "1.0.0",
        "--approval", approvalPath, "--auth-verifier-module", verifierModulePath,
        "--poll-interval-ms", "0", "--retry-backoff-ms", "0", "--execute",
      ],
      { env, vercel, primary, storageRuntime: stores.storageRuntime, now: () => BASE_NOW },
    );
    expect(process.exitCode).toBe(2);
    expect(JSON.parse(outLines[0]!)).toMatchObject({
      ok: false,
      status: "blocked_pending_primary_activation",
    });

    // Now test clean takeover rollback (no COMMIT on op-crashed-2) via loaded --auth-verifier-module
    const stores2 = makeStores();
    const vercel2 = new FakeVercel();
    const primary2 = new FakePrimary();
    const env2 = { ...stores2.storageEnv, ...baseEnv };
    const ledger2 = new TwoPhaseLedger(stores2.logA, stores2.witnessB, {
      cipher: stores2.cipher,
      checkpoints: stores2.checkpoints,
    });
    const crashed2 = new SerializedShellCoordinator(PROJECT_ID, vercel2, stores2.logA, ledger2, () => BASE_NOW);
    const baseline2 = await vercel2.getSettlementInfo();
    await crashed2.acquireLease({
      holderId: "crashed-publisher",
      tokenId: "tok-old",
      intent: {
        intent_id: "intent-crashed-2",
        op_id: "op-crashed-2",
        publication_rev: 1,
        expected_epoch: 0,
        action: "PROMOTE",
        prev_deployment_id: "dpl_prev_live_000",
        target_deployment_id: "dpl_bad_live_002",
        prev_last_alias_request: baseline2.lastAliasRequest,
        started_at: BASE_NOW.toISOString(),
      },
    });
    await vercel2.promote(PROJECT_ID, "dpl_bad_live_002");

    const beforeDry = stores2.s3.requests.length;
    const dry = await runReleaseCli(
      [
        "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
        "--target-shell-version", "1.0.0", "--holder", "takeover-op", "--token-id", "tok-new",
        "--primary-recovered", "true", "--active-min-version", "1.0.0",
        "--approval", approvalPath, "--auth-verifier-module", verifierModulePath,
        "--poll-interval-ms", "0", "--retry-backoff-ms", "0",
      ],
      { env: env2, vercel: vercel2, primary: primary2, storageRuntime: stores2.storageRuntime, now: () => BASE_NOW },
    );
    expect(dry).toMatchObject({ ok: true, mode: "dry-run", leaseHeld: true, approvalSignatureVerified: true });
    expect(stores2.s3.requests.slice(beforeDry).every((r) => r.method === "GET")).toBe(true);
    expect(vercel2.rollbackCalls).toEqual([]);

    const live = await runReleaseCli(
      [
        "rollback", "--project", PROJECT_ID, "--target-deployment", "dpl_prev_live_000",
        "--target-shell-version", "1.0.0", "--holder", "takeover-op", "--token-id", "tok-new",
        "--primary-recovered", "true", "--active-min-version", "1.0.0",
        "--approval", approvalPath, "--auth-verifier-module", verifierModulePath,
        "--poll-interval-ms", "0", "--retry-backoff-ms", "0", "--execute",
      ],
      { env: env2, vercel: vercel2, primary: primary2, storageRuntime: stores2.storageRuntime, now: () => BASE_NOW },
    );
    expect(live).toMatchObject({
      ok: true,
      mode: "execute",
      status: "rolled_back",
      newEpoch: 1,
      productionDeploymentId: "dpl_prev_live_000",
    });
    expect(vercel2.rollbackCalls).toEqual(["dpl_prev_live_000"]);
    expect(primary2.revertedEpochs).toEqual([1]);
  });
});
