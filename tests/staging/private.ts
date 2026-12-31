import { spawn } from "node:child_process";
import { z } from "zod";
import { recognisedEdgeReason } from "./edge-diagnostic.js";

// Each caller supplies only the settings needed by its child. Neither the
// runner environment nor raw child diagnostics may cross the process boundary.
const storage = ["RAPT_ENVIRONMENT", "RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
const scripts = {
  deletion: { settings: [...storage, "R2_BUCKET_MEDIA", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER"] },
  edge: { provider: "edge", settings: ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_EDGE", "EDGE_PUBLIC_BASE_URL"] },
} as const;

class EdgeChildFailure extends Error {
  constructor(readonly diagnostic: string) { super("Private drill failed"); }
}

export function edgeChildDiagnostic(error: unknown) {
  return error instanceof EdgeChildFailure ? error.diagnostic : undefined;
}

type ChildFailure = "exit" | "terminated by signal" | "timed out after 60 seconds" | "stdout exceeded 64 KiB"
  | "too many 429 retries" | "could not stop process group" | "unrecognised";

function edgeFailure(stderr: string, failure: ChildFailure) {
  const prefix = "Edge drill failed: ";
  if (failure !== "exit") return new EdgeChildFailure(prefix + failure);
  if (!stderr) return new EdgeChildFailure(prefix + "ended without a reason");
  const text = stderr.endsWith("\n") ? stderr.slice(0, -1) : stderr;
  const start = text.lastIndexOf("\n") + 1;
  const line = text.slice(start);
  if (line.length > 200 || !line.startsWith(prefix) || !recognisedEdgeReason(line.slice(prefix.length), scripts.edge.settings)) {
    return new EdgeChildFailure(prefix + "unrecognised");
  }
  return new EdgeChildFailure(start ? prefix + "extra stderr before recognised reason" : line);
}

function childEnv(task: keyof typeof scripts) {
  const { settings } = scripts[task];
  const env: NodeJS.ProcessEnv = {};
  for (const key of settings) {
    const value = process.env[key];
    if (!value?.trim()) throw new Error("Missing child setting");
    env[key] = value;
  }
  if (process.env.RAPT_ENVIRONMENT !== "staging" || process.env.SUITE !== "all") throw new Error("Private drill disabled");
  return env;
}

// The worker owns both deltas. The print sandbox is contacted only by
// the worker, so the deletion child receives no print credential.
export async function callDeletion(input: {
  op: "prepare" | "begin" | "delete" | "cleanup"; orderId: string; generation: number;
}) {
  if (input.generation !== 1) throw new Error("Private drill failed");
  const count = z.number().int().nonnegative().safe();
  const env = childEnv("deletion");
  try {
    const { stdout } = await runChild("deletion", env, JSON.stringify(input));
    return z.object({
      requests: z.object({ logA: count, postgres: count }).strict(), result: z.record(z.unknown()),
    }).strict().parse(JSON.parse(stdout));
  } catch {
    throw new Error("Private drill failed");
  }
}

export async function privateDrill(task: "edge", input: object, counters: { edge?: number }): Promise<unknown> {
  const env = childEnv(task);
  const { provider } = scripts[task];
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
    // A 200-character reason plus the preceding and trailing LF is enough to
    // distinguish extra output without ever accepting a truncated line.
    let stderr = "";
    child.stderr?.on("error", () => finish("unrecognised"));
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-202);
    });
    const extra = child.stdio[3];
    extra?.on("error", () => finish("unrecognised"));
    extra?.on("data", (bytes: Buffer) => {
      retries += bytes.length;
      if (bytes.some(byte => byte !== 82)) finish("unrecognised");
      else if (retries > 4) finish("too many 429 retries");
    });
    const chunks: Buffer[] = [];
    const deadline = setTimeout(() => finish("timed out after 60 seconds"), 60_000);
    function finish(failure?: ChildFailure) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure = "could not stop process group"; }
      }
      child.stdin!.destroy();
      child.stdout!.destroy();
      child.stderr?.destroy();
      extra?.destroy();
      if (!failure) resolve({ stdout: Buffer.concat(chunks).toString("utf8"), retries });
      else reject(task === "edge" ? edgeFailure(stderr, failure) : new Error("Private drill failed"));
    }
    child.on("error", () => finish("unrecognised"));
    child.stdin!.on("error", () => finish("unrecognised"));
    child.stdout!.on("error", () => finish("unrecognised"));
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65536) finish("stdout exceeded 64 KiB");
      else chunks.push(chunk);
    });
    child.once("close", (code, signal) => {
      if (signal) finish("terminated by signal");
      else if (code !== 0 || size === 0) finish("exit");
      else finish();
    });
    child.stdin!.end(input);
  });
}
