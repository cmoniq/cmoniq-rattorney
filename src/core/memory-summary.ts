/**
 * The compact rendering of a memory.
 *
 * A listing carries the summaries only: the body of four hundred memories would fill the
 * context window of an agent and leave no room for the work. The body waits for `get_memory`.
 */

import type { Memory, MemoryKind } from "./memory-model.js"

export interface MemorySummary {
  id: string
  title: string
  date: string
  kind?: MemoryKind
  tags: string[]
  /** The first lines of the body - enough to recognize the memory, not enough to read it. */
  excerpt: string
  supersedes?: string[]
}

/** The first `lines` lines of the body, with the front matter and the headings left out. */
export function memoryExcerpt(body: string, lines = 3): string {
  const out: string[] = []
  let inFrontMatter = body.startsWith("---")
  for (const line of body.split("\n")) {
    if (inFrontMatter) {
      if (line.trim() === "---") inFrontMatter = false
      continue
    }
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed.startsWith("#")) continue
    if (trimmed.startsWith("**Tags:**") || trimmed.startsWith("**Created:**")) continue
    out.push(trimmed)
    if (out.length >= lines) break
  }
  return out.join(" ")
}

export function summarizeMemory(memory: Memory, excerptLines = 3): MemorySummary {
  return {
    id: memory.id,
    title: memory.title,
    date: memory.date,
    ...(memory.kind !== undefined ? { kind: memory.kind } : {}),
    tags: memory.tags,
    excerpt: memoryExcerpt(memory.body, excerptLines),
    ...(memory.supersedes?.length ? { supersedes: memory.supersedes } : {}),
  }
}
