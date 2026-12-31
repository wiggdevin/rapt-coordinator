/**
 * What may be copied from a store into the output: safe integers in range,
 * timestamps in one fixed form, verified digests and values a schema limits to a
 * fixed list.
 */

const EARLIEST = Date.UTC(2000, 0, 1);
const LATEST = Date.UTC(2100, 0, 1);

/** A writer chooses these strings, down to how many digits they carry. Only the instant is printed. */
export function timestamp(value: string): string | null {
  const ms = Date.parse(value);
  return ms >= EARLIEST && ms < LATEST ? new Date(ms).toISOString() : null;
}

/** No counter, epoch or generation gets past this by counting. A bigger one was chosen, and is not printed. */
export const MAX_COUNTER = 999_999_999;

export function bounded(value: unknown, max = MAX_COUNTER): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}
