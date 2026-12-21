/**
 * The list an argument carries, whatever shape the transport delivered it in.
 *
 * The reader lives here, apart from the adapter that first needed it, because every
 * interface that names a list reads it: a copy of this function in two callers is a
 * function that is changed in one place and missed in the other.
 */

/**
 * Coerce a tool argument that should carry a list into a list.
 *
 * The transport between a tool-calling model and the plugin does not always deliver a
 * list as a list. Four shapes were observed in the wild, and every one of them means
 * the same thing to the engine:
 *
 * | Shape | Example |
 * |---|---|
 * | a real array | `[{ "requested-action": "..." }]` |
 * | a JSON string | `"[{ \"requested-action\": \"...\" }]"` |
 * | an object keyed by the index | `{ "0": { "requested-action": "..." } }` |
 * | the single element itself | `{ "requested-action": "..." }` |
 *
 * A reading that is dropped is a gate that blocks every change of the session, so the
 * adapter reads the shapes it is given instead of insisting on one of them. A JSON
 * string that still holds a string after one parse is parsed again: some transports
 * deliver the argument one JSON level deeper than the schema expects.
 */
export function coerceJsonArray<T>(value: unknown): T[] | undefined {
  if (Array.isArray(value)) return value as T[]
  if (typeof value === "string") {
    let text = value.trim()
    // The parse repeats while the value is still a string: some transports deliver the
    // argument one JSON level deeper than the schema expects.
    for (let depth = 0; depth < 3; depth++) {
      if (!text.startsWith("[") && !text.startsWith("{") && !text.startsWith('"')) return undefined
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return undefined
      }
      if (Array.isArray(parsed)) return parsed as T[]
      if (typeof parsed === "string") {
        text = parsed.trim()
        continue
      }
      return coerceJsonArray<T>(parsed)
    }
    return undefined
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj)
    if (keys.length === 0) return undefined
    // An object keyed by the index is an array that lost its array on the way.
    if (keys.every((key) => /^\d+$/.test(key))) {
      return keys.sort((a, b) => Number(a) - Number(b)).map((key) => obj[key]) as T[]
    }
    return [value as T]
  }
  return undefined
}
