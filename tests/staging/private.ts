import { spawn } from "node:child_process";
import { z } from "zod";

// Each caller supplies only the settings needed by its child. Neither the
// runner environment nor child diagnostics may cross the process boundary.
const storage = ["RAPT_ENVIRONMENT", "RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
const scripts = {
  deletion: { settings: [...storage, "R2_BUCKET_MEDIA", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER"] },
  edge: { settings: [...storage, "R2_BUCKET_EDGE", "EDGE_MANIFEST_SIGNING_KEY"] },
} as const;

async function invoke(task: keyof typeof scripts, input: object): Promise<unknown> {
  const { settings } = scripts[task];
  const env: NodeJS.ProcessEnv = {};
  for (const key of settings) {
    const value = process.env[key];
    if (!value?.trim()) throw new Error("Missing child setting");
    env[key] = value;
  }
  if (env.RAPT_ENVIRONMENT !== "staging" || process.env.SUITE !== "all") throw new Error("Private drill disabled");
  try {
    return JSON.parse(await runChild(task, env, JSON.stringify(input)));
  } catch {
    throw new Error("Private drill failed");
  }
}

// The worker owns both deltas. The print sandbox is contacted only by
// the worker, so the deletion child receives no print credential.
export async function callDeletion(input: {
  op: "prepare" | "begin" | "delete" | "cleanup"; orderId: string; generation: number;
}) {
  if (input.generation !== 1) throw new Error("Private drill failed");
  const count = z.number().int().nonnegative().safe();
  const reply = await invoke("deletion", input);
  const parsed = z.object({
    requests: z.object({ logA: count, postgres: count }).strict(), result: z.record(z.unknown()),
  }).strict().safeParse(reply);
  if (!parsed.success) throw new Error("Private drill failed");
  return reply;
}

export async function privateDrill(task: "edge", input: object, counters: { edge?: number }): Promise<unknown> {
  const reply = z.object({
    requests: z.number().int().positive().safe(), result: z.record(z.unknown()),
  }).strict().safeParse(await invoke(task, input));
  if (!reply.success) throw new Error("Private drill failed");
  const total = (counters.edge ?? 0) + reply.data.requests;
  if (!Number.isSafeInteger(total)) throw new Error("Private drill failed");
  counters.edge = total;
  return reply.data.result;
}

// The deadline covers the pipes as well as the direct process. A descendant
// holding stdout open must never turn an expired call into a valid result.
function runChild(task: keyof typeof scripts, env: NodeJS.ProcessEnv, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["dist/drills/" + task + ".js"], {
      cwd: "rapt-private", env, detached: true, stdio: ["pipe", "pipe", "ignore"],
    });
    let done = false;
    let size = 0;
    const chunks: Buffer[] = [];
    const deadline = setTimeout(() => finish(false), 60_000);
    function finish(ok: boolean) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") ok = false; }
      }
      child.stdin.destroy();
      child.stdout.destroy();
      if (ok) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error("Private drill failed"));
    }
    child.on("error", () => finish(false));
    child.stdin.on("error", () => finish(false));
    child.stdout.on("error", () => finish(false));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65536) finish(false);
      else chunks.push(chunk);
    });
    child.once("close", (code, signal) => finish(code === 0 && signal === null));
    child.stdin.end(input);
  });
}
