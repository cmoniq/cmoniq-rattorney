/**
 * A JSON-schema validator of the handful of keywords the tool schemas use.
 *
 * The schemas of the tools are data, and the test needs to know what a host does with them:
 * the host validates the arguments against the schema before the tool runs. The keywords are
 * `type`, `properties`, `required`, `items`, `enum`, `maxLength` and `pattern` - no more.
 */

type Schema = Record<string, unknown>

/** True when the schema refuses the value. */
export function schemaRefuses(schema: unknown, value: unknown): boolean {
  return !accepts(schema, value)
}

/** True when the value is a plain object (and not an array or null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** True when the value has the type the schema names. */
function hasType(type: string, value: unknown): boolean {
  if (type === "object") return isPlainObject(value)
  if (type === "array") return Array.isArray(value)
  if (type === "null") return value === null
  return typeof value === type
}

/** True when the value satisfies the schema. */
function accepts(schema: unknown, value: unknown): boolean {
  if (!isPlainObject(schema)) return true
  const declared = schema.type
  if (declared !== undefined) {
    const types = Array.isArray(declared) ? declared : [declared]
    if (!types.some((type) => hasType(String(type), value))) return false
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) return false
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    if (!value.every((entry) => accepts(schema.items, entry))) return false
  }
  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {}
    for (const key of Object.keys(value)) {
      if (!(key in properties)) {
        if (schema.additionalProperties === false) return false
        continue
      }
      if (!accepts(properties[key], value[key])) return false
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required as string[]) {
        if (!(key in value)) return false
      }
    }
  }
  return true
}

/** Every `pattern` and every `maxLength` of a schema, with the path it stands at. */
export function constraintsOf(
  schema: unknown,
  path = "",
): Array<{ path: string; pattern?: string; maxLength?: number }> {
  const found: Array<{ path: string; pattern?: string; maxLength?: number }> = []
  const walk = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${at}[${index}]`))
      return
    }
    if (!isPlainObject(node)) return
    const schemaNode = node as Schema
    if (schemaNode.pattern !== undefined || schemaNode.maxLength !== undefined) {
      found.push({
        path: at,
        ...(typeof schemaNode.pattern === "string" ? { pattern: schemaNode.pattern } : {}),
        ...(typeof schemaNode.maxLength === "number" ? { maxLength: schemaNode.maxLength } : {}),
      })
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "pattern" || key === "maxLength") continue
      walk(value, at === "" ? key : `${at}.${key}`)
    }
  }
  walk(schema, path)
  return found
}
