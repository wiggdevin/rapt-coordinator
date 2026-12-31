import { spawnSync } from "node:child_process";
import { z } from "zod";

// Each caller supplies only the settings needed by its child. Neither the
// runner environment nor child diagnostics may cross the process boundary.
const storage = ["RAPT_ENVIRONMENT", "RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
const scripts = {
  deletion: { settings: [...storage, "R2_BUCKET_MEDIA", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER"] },
  edge: { settings: [...storage, "R2_BUCKET_EDGE", "EDGE_MANIFEST_SIGNING_KEY"] },
} as const;

function invoke(task: keyof typeof scripts, input: object): unknown {
  const { settings } = scripts[task];
  const env: NodeJS.ProcessEnv = {};
  for (const key of settings) {
    const value = process.env[key];
    if (!value?.trim()) throw new Error("Missing child setting");
    env[key] = value;
  }
  if (env.RAPT_ENVIRONMENT !== "staging" || process.env.SUITE !== "all") throw new Error("Private drill disabled");
  const child = spawnSync(process.execPath, ["dist/drills/" + task + ".js"], {
    cwd: "rapt-private", env, input: JSON.stringify(input), encoding: "utf8",
    timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 65536, stdio: ["pipe", "pipe", "ignore"],
  });
  try {
    if (child.status !== 0) throw new Error();
    const reply = JSON.parse(child.stdout);
    if (JSON.stringify(reply) !== child.stdout.trim()) throw new Error();
    return reply;
  } catch {
    throw new Error("Private drill failed");
  }
}

// The worker owns both deltas. The print sandbox is contacted only by
// the worker, so the deletion child receives no print credential.
export async function callDeletion(input: { op: "prepare" | "begin" | "delete" | "cleanup" }) {
  const count = z.number().int().nonnegative().safe();
  const parsed = z.object({
    requests: z.object({ logA: count, postgres: count }).strict(), result: z.record(z.unknown()),
  }).strict().safeParse(invoke("deletion", input));
  if (!parsed.success) throw new Error("Private drill failed");
  return parsed.data;
}

export function privateDrill(task: "edge", input: object, counters: { edge?: number }): unknown {
  const reply = z.object({
    requests: z.number().int().positive().safe(), result: z.record(z.unknown()),
  }).strict().safeParse(invoke(task, input));
  if (!reply.success) throw new Error("Private drill failed");
  const total = (counters.edge ?? 0) + reply.data.requests;
  if (!Number.isSafeInteger(total)) throw new Error("Private drill failed");
  counters.edge = total;
  return reply.data.result;
}
