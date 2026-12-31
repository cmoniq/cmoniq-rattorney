/** The fields the storage manages - they are not part of the identity of a record. */
const STORAGE_FIELDS = new Set(["_rev", "_id", "rev"])

/**
 * The canonical form of a record: the keys sorted, the storage fields gone.
 *
 * Two records are the same when their canonical forms are equal. The comparison is an
 * identity check and not a merge (offline-mode.md §10.2): it answers the one question the
 * board cannot answer for us - is the write that was refused already on the remote server?
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

/** Whether two records are the same document. */
export function isSameRecord(a: unknown, b: unknown): boolean {
  return canonicalize(a) === canonicalize(b)
}

/** Recursively sort the keys of a value so that two equal documents compare equal. */
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      if (STORAGE_FIELDS.has(key)) continue
      sorted[key] = sortValue(source[key])
    }
    return sorted
  }
  return value
}
