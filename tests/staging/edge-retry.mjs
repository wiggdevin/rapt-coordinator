// Preloaded only in the private edge CLI. Its verifier treats every non-200
// as unavailable, so retry public 429s here, before the status is discarded.
import { writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const send = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const response = await send(input, init);
  if (response.status !== 429) return response;
  const req = new Request(input, init);
  const base = new URL(process.env.EDGE_PUBLIC_BASE_URL);
  if (req.method !== "GET" || new URL(req.url).origin !== base.origin || req.headers.has("authorization")) return response;
  const seconds = response.headers.get("retry-after") ?? "1";
  if (!/^\d+$/.test(seconds) || Number(seconds) > 2) return response;
  await response.body?.cancel();
  await sleep(Math.max(250, Number(seconds) * 1000), undefined, { signal: req.signal });
  // The CLI counts its original fetch. Count only the extra attempt here.
  writeSync(3, "R");
  return send(input, init);
};
