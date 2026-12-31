/**
 * What may be copied from a store into the output: safe integers, timestamps in
 * one fixed form, verified digests and values a schema limits to a fixed list.
 */

const EARLIEST = Date.UTC(2000, 0, 1);
const LATEST = Date.UTC(2100, 0, 1);

/** A writer chooses these strings, down to how many digits they carry. Only the instant is printed. */
export function timestamp(value: string): string | null {
  const ms = Date.parse(value);
  return ms >= EARLIEST && ms < LATEST ? new Date(ms).toISOString() : null;
}
