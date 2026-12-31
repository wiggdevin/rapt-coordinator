import type { StorageEnvironment } from "../../src/config/index.js";

export function requireStaging(env: StorageEnvironment, disabled: string) {
  if (disabled || env.RAPT_ENVIRONMENT !== "staging") throw new Error("Staging suite disabled");
}
