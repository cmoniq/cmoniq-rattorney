/**
 * Reading the metadata out of a memory's Markdown.
 *
 * A memory is stored as the Markdown it was written as - byte for byte. The title, the date and
 * the tags are *derived* from that Markdown so that a query can use them; they never replace it.
 *
 * Three shapes are read, each one weaker than the previous: the YAML front matter, the
 * `**Tags:**` line, and the first heading. Whatever is missing is taken from the id.
 */

import { isMemoryKind, memoryDateFromId, type MemoryKind } from "./memory-model.js"

export interface MemoryMetadata {
  title: string
  date: string
  kind?: MemoryKind
  tags: string[]
}

/**
 * The front matter of a Markdown file, as the handful of keys this repository uses.
 *
 * The parser is deliberately small: `key: value`, `key: [a, b]` and a `key:` followed by
 * `- item` lines. Anything it does not understand is ignored rather than guessed.
 */
function parseFrontMatter(text: string): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  if (!text.startsWith("---")) return result
  const end = text.indexOf("\n---", 3)
  if (end < 0) return result
  const block = text.slice(3, end)
  let currentKey = ""
  for (const line of block.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const item = /^-\s+(.*)$/.exec(trimmed)
    if (item && currentKey) {
      result[currentKey].push(unquote(item[1]))
      continue
    }
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed)
    if (!pair) continue
    currentKey = pair[1].toLowerCase()
    const raw = pair[2].trim()
    if (!raw) {
      result[currentKey] = []
      continue
    }
    const list = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw
    result[currentKey] = list
      .split(",")
      .map((entry) => unquote(entry))
      .filter((entry) => entry.length > 0)
  }
  return result
}

function unquote(value: string): string {
  return value.trim().replace(/^["']/, "").replace(/["']$/, "").trim()
}

/** The `**Tags:** a, b` line of a memory that has no front matter. */
function tagsFromLine(text: string): string[] {
  for (const line of text.split("\n")) {
    const stripped = line.trim()
    if (!stripped.startsWith("**Tags:**")) continue
    return stripped
      .slice("**Tags:**".length)
      .split(",")
      .map((tag) => unquote(tag.replace(/\*/g, "").replace(/`/g, "")))
      .filter((tag) => tag.length > 0)
  }
  return []
}

/** The `**Created:** 2026-04-20` line of a memory that has no front matter. */
function dateFromLine(text: string): string {
  for (const line of text.split("\n")) {
    const stripped = line.trim()
    if (!stripped.startsWith("**Created:**")) continue
    return stripped.slice("**Created:**".length).replace(/[*`]/g, "").trim()
  }
  return ""
}

/** The first heading of the memory, or an empty string. */
function titleFromHeading(text: string): string {
  for (const line of text.split("\n")) {
    const stripped = line.trim()
    if (stripped.startsWith("# Memory:")) return stripped.slice("# Memory:".length).trim()
    if (stripped.startsWith("# ")) return stripped.slice(2).trim()
  }
  return ""
}

/**
 * The title, the date and the tags of a memory, derived from its Markdown and its id.
 *
 * The id is the last resort: a memory without a title is titled by its id, and a memory without a
 * date takes the date of its id. Neither is a guess about the content - it is what the record
 * knows about itself.
 */
export function parseMemoryMetadata(body: string, id: string): MemoryMetadata {
  const front = parseFrontMatter(body)
  const title = front.title?.[0] ?? titleFromHeading(body) ?? ""
  const date = front.date?.[0] || dateFromLine(body) || memoryDateFromId(id)
  const rawKind = front.kind?.[0]?.trim().toLowerCase()
  const kind = rawKind !== undefined && isMemoryKind(rawKind) ? rawKind : undefined
  const tags = front.tags?.length ? front.tags : tagsFromLine(body)
  return {
    title: title || id,
    date: date || "",
    ...(kind !== undefined ? { kind } : {}),
    tags,
  }
}
