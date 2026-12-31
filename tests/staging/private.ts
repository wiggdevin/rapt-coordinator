import { spawnSync } from "node:child_process";
import { z } from "zod";

// Each caller supplies only the settings needed by its child. Neither the
// runner environment nor child diagnostics may cross the process boundary.
const storage = ["RAPT_ENVIRONMENT", "RAPT_STORE_PREFIX", "CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
const scripts = {
  deletion: { provider: "print", settings: [...storage, "R2_BUCKET_MEDIA", "PRODIGI_API_KEY", "PRODIGI_BASE_URL"] },
  edge: { provider: "edge", settings: ["CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_EDGE", "EDGE_PUBLIC_BASE_URL"] },
} as const;

export function privateDrill(task: keyof typeof scripts, input: object, counters: Partial<Record<"print" | "edge", number>>): unknown {
  const { provider, settings } = scripts[task];
  const env: NodeJS.ProcessEnv = {};
  for (const key of settings) {
    const value = process.env[key];
    if (!value?.trim()) throw new Error("Missing child setting");
    env[key] = value;
  }
  if (process.env.RAPT_ENVIRONMENT !== "staging" || process.env.SUITE !== "all") throw new Error("Private drill disabled");
  const child = spawnSync(process.execPath, ["dist/drills/" + task + ".js"], {
    cwd: "rapt-private", env, input: JSON.stringify(input), encoding: "utf8",
    timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 65536, stdio: ["pipe", "pipe", "ignore"],
  });
  try {
    if (child.status !== 0) throw new Error();
    const reply = z.object({
      requests: z.number().int().positive().safe(),
      result: z.record(z.unknown()),
    }).strict().parse(JSON.parse(child.stdout));
    const total = (counters[provider] ?? 0) + reply.requests;
    if (!Number.isSafeInteger(total)) throw new Error();
    counters[provider] = total;
    return reply.result;
  } catch {
    throw new Error("Private drill failed");
  }
}
