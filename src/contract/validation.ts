import { z } from "zod";

const reserved = new Set(["__proto__", "constructor", "prototype"]);

// Inspect the input before Zod can strip reserved keys while constructing the output.
export function boundedRecord<T extends z.ZodTypeAny>(value: T, limit: number) {
  return z.custom<Record<string, z.input<T>>>(input => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return false;
    const proto = Object.getPrototypeOf(input);
    const keys = Object.keys(input);
    return (proto === Object.prototype || proto === null) && keys.length <= limit &&
      keys.every(key => key.length > 0 && key.length <= 512 && !reserved.has(key));
  }, "Invalid record").pipe(z.record(value));
}

function validPayload(value: unknown, depth: number): boolean {
  if (depth > 32) return false;
  if (typeof value === "string") return value.length <= 65536;
  if (typeof value === "number") return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (Array.isArray(value)) return value.length <= 10000 && value.every(item => validPayload(item, depth + 1));
  if (value === null || typeof value !== "object") return value === null || typeof value === "boolean";
  const proto = Object.getPrototypeOf(value);
  const keys = Object.keys(value);
  return (proto === Object.prototype || proto === null) && keys.length <= 10000 &&
    keys.every(key => key.length > 0 && key.length <= 512 && !reserved.has(key) &&
      validPayload((value as Record<string, unknown>)[key], depth + 1));
}

export const Payload = boundedRecord(z.unknown(), 10000).refine(value => validPayload(value, 0), "Invalid payload");
