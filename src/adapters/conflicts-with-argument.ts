import { coerceJsonArray } from "./json-array.js"

/**
 * The entries of `conflictsWith` as text, or `undefined` when the caller left the field out.
 *
 * No entry is dropped here: one that names no task reaches the engine, which refuses the write and
 * names the entry (`SRQ-RAT-223`). An entry that vanished would let two conflicting tasks run at
 * the same time, although the caller believes that they are kept apart.
 */
export function readConflictsWith(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  const entries = coerceJsonArray<unknown>(value) ?? [value]
  return entries.map((entry) => (typeof entry === "string" && entry.trim() ? entry : JSON.stringify(entry)))
}
