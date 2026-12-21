import { readFileSync } from "node:fs"

/**
 * Minimal zero-dependency reader for legacy TOML files during one-shot `rattorney config migrate`.
 *
 * Runtime configs of both `rattorney` (t-70f55d) and `reqcoon` (t-5ffbae) are pure JSON.
 * This bridge supports only legacy `.toml` migration (`[table]`, `[[array]]`, dotted headers,
 * strings, booleans, numbers, and single/multi-line arrays) so `rattorney` carries no TOML
 * runtime dependency.
 */
export function readTomlFile(file: string): Record<string, unknown> {
  return parseLegacyToml(readFileSync(file, "utf8"))
}

function parseLegacyToml(raw: string): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  let target: Record<string, unknown> = root
  const lines = raw.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = stripComment(lines[i]!).trim()
    i++
    if (!line) continue

    const arrTable = line.match(/^\[\[([a-zA-Z0-9_.-]+)\]\]$/)
    if (arrTable) {
      const parts = arrTable[1]!.split(".")
      const parent = ensureTable(root, parts.slice(0, -1))
      const key = parts[parts.length - 1]!
      if (!Array.isArray(parent[key])) parent[key] = []
      const item: Record<string, unknown> = {}
      ;(parent[key] as unknown[]).push(item)
      target = item
      continue
    }

    const table = line.match(/^\[([a-zA-Z0-9_.-]+)\]$/)
    if (table) {
      target = ensureTable(root, table[1]!.split("."))
      continue
    }

    const eq = line.indexOf("=")
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    let valRaw = line.slice(eq + 1).trim()
    if (valRaw.startsWith("[") && !hasClosingBracket(valRaw)) {
      while (i < lines.length && !hasClosingBracket(valRaw)) {
        valRaw += " " + stripComment(lines[i]!).trim()
        i++
      }
    }
    target[key] = parseTomlValue(valRaw)
  }
  return root
}

function ensureTable(root: Record<string, unknown>, parts: readonly string[]): Record<string, unknown> {
  let target = root
  for (const part of parts) {
    const existing = target[part]
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      target[part] = {}
    }
    target = target[part] as Record<string, unknown>
  }
  return target
}

function stripComment(line: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let idx = 0; idx < line.length; idx++) {
    const ch = line[idx]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === "\\" && inDouble) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, idx)
  }
  return line
}

function hasClosingBracket(text: string): boolean {
  let inSingle = false
  let inDouble = false
  let escaped = false
  let depth = 0
  for (let idx = 0; idx < text.length; idx++) {
    const ch = text[idx]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === "\\" && inDouble) {
      escaped = true
      continue
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    if (!inSingle && !inDouble) {
      if (ch === "[") depth++
      else if (ch === "]") {
        depth--
        if (depth === 0) return true
      }
    }
  }
  return false
}

function parseTomlValue(raw: string): unknown {
  const s = raw.trim()
  if (s === "true") return true
  if (s === "false") return false
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s)
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s)
      } catch {
        return s.slice(1, -1)
      }
    }
    return s.slice(1, -1)
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    const items: unknown[] = []
    let buf = ""
    let inSingle = false
    let inDouble = false
    let escaped = false
    for (let idx = 0; idx < inner.length; idx++) {
      const ch = inner[idx]!
      if (escaped) {
        buf += ch
        escaped = false
        continue
      }
      if (ch === "\\" && inDouble) {
        buf += ch
        escaped = true
        continue
      }
      if (ch === "'" && !inDouble) inSingle = !inSingle
      else if (ch === '"' && !inSingle) inDouble = !inDouble
      if (ch === "," && !inSingle && !inDouble) {
        if (buf.trim()) items.push(parseTomlValue(buf))
        buf = ""
      } else {
        buf += ch
      }
    }
    if (buf.trim()) items.push(parseTomlValue(buf))
    return items
  }
  return s
}
