import { spawn } from "node:child_process";
import { z } from "zod";

// Each caller supplies only the settings needed by its child. Neither the
// runner environment nor child diagnostics may cross the process boundary.
const storage = ["RAPT_ENVIRONMENT", "RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
const scripts = {
  deletion: { provider: "print", settings: [...storage, "R2_BUCKET_MEDIA", "PRODIGI_API_KEY", "PRODIGI_BASE_URL"] },
  edge: { provider: "edge", settings: ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_EDGE", "EDGE_PUBLIC_BASE_URL"] },
} as const;

export async function privateDrill(task: keyof typeof scripts, input: object, counters: Partial<Record<"print" | "edge", number>>): Promise<unknown> {
  const { provider, settings } = scripts[task];
  const env: NodeJS.ProcessEnv = {};
  for (const key of settings) {
    const value = process.env[key];
    if (!value?.trim()) throw new Error("Missing child setting");
    env[key] = value;
  }
  if (process.env.RAPT_ENVIRONMENT !== "staging" || process.env.SUITE !== "all") throw new Error("Private drill disabled");
  try {
    const { stdout, retries } = await runChild(task, env, JSON.stringify(input));
    const reply = z.object({
      requests: z.number().int().positive().safe(),
      result: z.record(z.unknown()),
    }).strict().parse(JSON.parse(stdout));
    const total = (counters[provider] ?? 0) + reply.requests + retries;
    if (!Number.isSafeInteger(total)) throw new Error();
    counters[provider] = total;
    return reply.result;
  } catch {
    throw new Error("Private drill failed");
  }
}

// The deadline covers the pipes as well as the direct process. A descendant
// holding stdout open must never turn an expired call into a valid result.
function runChild(task: keyof typeof scripts, env: NodeJS.ProcessEnv, input: string): Promise<{ stdout: string; retries: number }> {
  return new Promise((resolve, reject) => {
    const args = task === "edge" ? ["--import", new URL("./edge-retry.mjs", import.meta.url).href] : [];
    const child = spawn(process.execPath, [...args, "dist/drills/" + task + ".js"], {
      cwd: "rapt-private", env, detached: true, stdio: ["pipe", "pipe", "ignore", task === "edge" ? "pipe" : "ignore"],
    });
    let done = false;
    let size = 0;
    let retries = 0;
    const extra = child.stdio[3];
    extra?.on("error", () => finish(false));
    extra?.on("data", (bytes: Buffer) => {
      retries += bytes.length;
      if (retries > 4 || bytes.some(byte => byte !== 82)) finish(false);
    });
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
      child.stdin!.destroy();
      child.stdout!.destroy();
      extra?.destroy();
      if (ok) resolve({ stdout: Buffer.concat(chunks).toString("utf8"), retries });
      else reject(new Error("Private drill failed"));
    }
    child.on("error", () => finish(false));
    child.stdin!.on("error", () => finish(false));
    child.stdout!.on("error", () => finish(false));
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65536) finish(false);
      else chunks.push(chunk);
    });
    child.once("close", (code, signal) => finish(code === 0 && signal === null));
    child.stdin!.end(input);
  });
}
