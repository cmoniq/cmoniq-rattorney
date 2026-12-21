/**
 * The values of the configuration that the CLI writes.
 *
 * The table names every key of the store, the kind of its value and the values it accepts,
 * so a refusal can name the nearest key and the value it expects instead of only saying
 * that the input was wrong.
 */

/** The kind of a value of the store. */
export type ValueKind = "string" | "boolean" | "number" | "backend"

/** One key of the store that the CLI writes. */
export interface StoreValueSpec {
  /** The name of the key in the `store` object of `config.json`. */
  readonly key: string
  /** The kind of the value the key holds. */
  readonly kind: ValueKind
  /** The values the key accepts, when it accepts a fixed set. */
  readonly values?: readonly string[]
}

/** Every key of the store that the CLI writes. */
export const STORE_VALUES: readonly StoreValueSpec[] = [
  { key: "backend", kind: "backend", values: ["local", "remote", "couchdb"] },
  { key: "url", kind: "string" },
  { key: "username", kind: "string" },
  { key: "password", kind: "string" },
  { key: "requests_db", kind: "string" },
  { key: "approvals_db", kind: "string" },
  { key: "tasks_db", kind: "string" },
  { key: "incidents_db", kind: "string" },
  { key: "memories_db", kind: "string" },
  { key: "timeout_ms", kind: "number" },
  { key: "remote_url", kind: "string" },
  { key: "api_token", kind: "string" },
  { key: "local_path", kind: "string" },
  { key: "offline_cache", kind: "boolean" },
  { key: "cache_dir", kind: "string" },
]

/** The keys of the store, in the order the table names them. */
export const STORE_VALUE_KEYS: readonly string[] = STORE_VALUES.map((spec) => spec.key)

/** The spec of a key of the store, or `undefined` when the key is not one. */
export function storeValueSpec(key: string): StoreValueSpec | undefined {
  return STORE_VALUES.find((spec) => spec.key === key)
}

/**
 * The nearest key of the store to a name the caller typed.
 *
 * The nearest match is the key that shares the longest beginning with the name - the answer
 * that helps when a name holds one wrong letter.
 */
export function nearestStoreKey(name: string): string | undefined {
  let best: string | undefined
  let bestLength = 0
  for (const key of STORE_VALUE_KEYS) {
    let shared = 0
    while (shared < name.length && shared < key.length && name[shared] === key[shared]) shared++
    if (shared > bestLength) {
      best = key
      bestLength = shared
    }
  }
  return bestLength > 0 ? best : undefined
}

/** The outcome of the parsing of a value. */
export type ParsedValue =
  | { readonly ok: true; readonly value: string | boolean | number }
  | { readonly ok: false; readonly error: string }

/** Parse the value of a key of the store; a value that does not fit is a refusal, not a fallback. */
export function parseStoreValue(spec: StoreValueSpec, raw: string): ParsedValue {
  const value = raw.trim()
  if (spec.kind === "boolean") {
    const lowered = value.toLowerCase()
    if (["true", "on", "1", "yes"].includes(lowered)) return { ok: true, value: true }
    if (["false", "off", "0", "no"].includes(lowered)) return { ok: true, value: false }
    return { ok: false, error: `"${raw}" is not a boolean - use true or false.` }
  }
  if (spec.kind === "number") {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { ok: false, error: `"${raw}" is not a positive number.` }
    }
    return { ok: true, value: parsed }
  }
  if (spec.kind === "backend") {
    if (!spec.values?.includes(value)) {
      return { ok: false, error: `"${raw}" is not a backend - use ${spec.values?.join(", ")}.` }
    }
    return { ok: true, value }
  }
  if (!value) {
    return { ok: false, error: `The value of "${spec.key}" must not be empty.` }
  }
  return { ok: true, value }
}
