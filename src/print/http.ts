export type FailureCode = "validation" | "configuration" | "invalid_response" | "response_too_large"
  | "vendor_attention" | "reconcile_horizon_exceeded" | "missing_dispatcher" | "unknown_status"
  | "callback_pending" | "artwork_expiring" | "uncertain_create" | "uncertain_cancel"
  | "unresolved_acceptance" | "invalid_callback" | "callback_throttled" | "order_mismatch";

export class PrintFailure extends Error {
  constructor(readonly code: FailureCode) { super(code); }
}

export class PrintHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number,
    readonly nonJson = false, readonly missingEntity = false, readonly inProgress = false) {
    super(status ? `Print provider HTTP ${status}` : "Print provider timeout or network failure");
  }
}

/** Keep confirmation status and delay available for held orders and shared cooldowns. */
export class UncertainCancel extends PrintFailure {
  constructor(readonly confirmation: PrintHttpError) { super("uncertain_cancel"); }
}

export function unreadableReply(error: unknown) {
  return error instanceof PrintFailure && ["invalid_response", "unknown_status", "response_too_large"].includes(error.code);
}

export function failure(error: unknown, retryCount: number) {
  if (error instanceof PrintHttpError) {
    const { status, nonJson } = error;
    const retry = status === 0 || status === 429 || (status === 409 && error.inProgress) ||
      (status >= 500 && status < 600 && !(status === 500 && nonJson && retryCount > 0));
    return { code: status ? `http_${status}` : "timeout", retry };
  }
  if (error instanceof PrintFailure) return { code: error.code, retry: ["uncertain_create", "uncertain_cancel", "callback_pending"].includes(error.code) };
  return { code: "internal", retry: true };
}

export function retryDelay(value: string | null) {
  if (!value) return undefined;
  const input = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(input)) {
    // Distinguish literal zero from a positive fraction that underflows Number.
    if (!/[1-9]/.test(input)) return undefined;
    return Math.min(3600000, Math.max(1000, Math.ceil(Number(input)) * 1000));
  }
  // Date.parse alone accepts arbitrary numbers and dotted strings as local dates.
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(input))
    return undefined;
  const date = new Date(input);
  if (date.toUTCString() !== input) return undefined;
  const delta = date.getTime() - Date.now();
  return delta > 0 ? Math.min(3600000, Math.max(1000, delta)) : undefined;
}

export interface Transport {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface PrintRequest {
  signal?: AbortSignal;
  beforeRequest?: () => Promise<void>;
  dispatch?<T>(start: () => Promise<T>): Promise<T>;
  generation?: number;
  beforeSubmit?: () => Promise<boolean>;
}

const MAX_BODY = 1024 * 1024;

async function readBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.length;
    if (bytes > MAX_BODY) {
      void reader.cancel().catch(() => {});
      if (!response.ok) return undefined;
      throw new PrintFailure("response_too_large");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  try { return JSON.parse(text + decoder.decode()); } catch { return undefined; }
}

export class SubmissionRefused extends Error {}

export async function requestJson(config: Transport, url: string, headers: Record<string, string>,
  body?: object, context?: PrintRequest, create = false) {
  context?.signal?.throwIfAborted();
  await context?.beforeRequest?.();
  if (create && context?.beforeSubmit && !await context.beforeSubmit()) throw new SubmissionRefused();
  const start = () => sendJson(config, url, headers, body, context, create);
  return context?.dispatch ? context.dispatch(start) : start();
}

async function sendJson(config: Transport, url: string, headers: Record<string, string>,
  body: object | undefined, context: PrintRequest | undefined, create: boolean) {
  context?.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(config.timeoutMs ?? (create ? 95000 : 20000));
  // Once sent, let a mutation finish so we can still journal its vendor ID.
  const signal = !body && context?.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
  try {
    const response = await (config.fetchImpl ?? fetch)(url, {
      method: body ? "POST" : "GET", headers, redirect: "manual", signal,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await readBody(response);
    if (!response.ok) {
      const outcome = data && typeof data === "object" && "outcome" in data && typeof data.outcome === "string"
        ? data.outcome.toLowerCase() : undefined;
      throw new PrintHttpError(response.status, retryDelay(response.headers.get("Retry-After")), data === undefined,
        outcome === "entitynotfound", outcome === "inprogress");
    }
    if (data === undefined) throw new PrintFailure("invalid_response");
    return data;
  } catch (error) {
    if (create && error instanceof PrintFailure) throw new PrintFailure("uncertain_create");
    if (error instanceof PrintHttpError || error instanceof PrintFailure) throw error;
    throw new PrintHttpError(0);
  }
}

export function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new PrintFailure("invalid_response");
  return result.data;
}
