import { spawn } from "node:child_process";
import { z } from "zod";
import { recognisedEdgeReason } from "./edge-diagnostic.js";

// Each caller supplies only the settings needed by its child. Neither the
// runner environment nor raw child diagnostics may cross the process boundary.
const storage = ["RAPT_ENVIRONMENT", "RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
const scripts = {
  deletion: { provider: "print", settings: [...storage, "R2_BUCKET_MEDIA", "PRODIGI_API_KEY", "PRODIGI_BASE_URL"] },
  edge: { provider: "edge", settings: ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_EDGE", "EDGE_PUBLIC_BASE_URL"] },
} as const;

class EdgeChildFailure extends Error {
  constructor(readonly diagnostic: string) { super("Private drill failed"); }
}

export function edgeChildDiagnostic(error: unknown) {
  return error instanceof EdgeChildFailure ? error.diagnostic : undefined;
}

function edgeFailure(stderr: string, timedOut: boolean) {
  const prefix = "Edge drill failed: ";
  if (timedOut) return new EdgeChildFailure(prefix + "timed out after 60 seconds");
  const line = stderr.endsWith("\n") ? stderr.slice(0, -1) : stderr;
  const reason = line.slice(prefix.length);
  return new EdgeChildFailure(line.length <= 200 && line.startsWith(prefix) && recognisedEdgeReason(reason, scripts.edge.settings)
    ? prefix + reason : prefix + "unrecognised");
}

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
  } catch (error) {
    if (error instanceof EdgeChildFailure) throw error;
    throw new Error("Private drill failed");
  }
}

// The deadline covers the pipes as well as the direct process. A descendant
// holding stdout open must never turn an expired call into a valid result.
function runChild(task: keyof typeof scripts, env: NodeJS.ProcessEnv, input: string): Promise<{ stdout: string; retries: number }> {
  return new Promise((resolve, reject) => {
    const args = task === "edge" ? ["--import", new URL("./edge-retry.mjs", import.meta.url).href] : [];
    const edgePipe = task === "edge" ? "pipe" : "ignore";
    const child = spawn(process.execPath, [...args, "dist/drills/" + task + ".js"], {
      cwd: "rapt-private", env, detached: true, stdio: ["pipe", "pipe", edgePipe, edgePipe],
    });
    let done = false;
    let size = 0;
    let retries = 0;
    // Drain even oversized diagnostics. Retain at most 200 ASCII characters and the final LF.
    let stderr: string | undefined = "";
    child.stderr?.on("error", () => finish(false));
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr !== undefined) stderr = stderr.length + chunk.length <= 201 ? stderr + chunk.toString("utf8") : undefined;
    });
    const extra = child.stdio[3];
    extra?.on("error", () => finish(false));
    extra?.on("data", (bytes: Buffer) => {
      retries += bytes.length;
      if (retries > 4 || bytes.some(byte => byte !== 82)) finish(false);
    });
    const chunks: Buffer[] = [];
    const deadline = setTimeout(() => finish(false, true), 60_000);
    function finish(ok: boolean, timedOut = false) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") ok = false; }
      }
      child.stdin!.destroy();
      child.stdout!.destroy();
      child.stderr?.destroy();
      extra?.destroy();
      if (ok) resolve({ stdout: Buffer.concat(chunks).toString("utf8"), retries });
      else reject(task === "edge" ? edgeFailure(stderr ?? "", timedOut) : new Error("Private drill failed"));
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
