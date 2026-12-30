export class PrintHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number) {
    super(status ? `Print provider HTTP ${status}` : "Print provider timeout or network failure");
  }
}

function retryDelay(value: string | null) {
  if (!value) return undefined;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isSafeInteger(delay) ? Math.max(0, delay) : undefined;
}

export interface Transport {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function requestJson(config: Transport, url: string, headers: Record<string, string>, body?: object) {
  const signal = AbortSignal.timeout(config.timeoutMs ?? 20000);
  try {
    const response = await (config.fetchImpl ?? fetch)(url, {
      method: body ? "POST" : "GET", headers, redirect: "error", signal,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new PrintHttpError(response.status, retryDelay(response.headers.get("Retry-After")));
    }
    return await response.json() as unknown;
  } catch (error) {
    if (error instanceof PrintHttpError) throw error;
    throw new PrintHttpError(0);
  }
}
