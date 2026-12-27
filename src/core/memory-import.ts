/**
 * The import of a Markdown corpus into the memory store.
 *
 * The corpus was a folder of Markdown files, one memory per file. The store keeps the Markdown
 * of a memory **verbatim** - the body of the document is the body of the memory, byte for byte -
 * so the import copies the file and derives the metadata that makes a memory findable.
 *
 * The metadata is read from the strongest source that has it:
 *
 * 1. the index (`index.json`) - the catalog that was maintained with the corpus;
 * 2. the YAML front matter of the file;
 * 3. the `**Tags:**` line and the first heading of the file;
 * 4. the name of the file.
 *
 * The import is idempotent: a memory that is already in the store is skipped, not written
 * twice. The store refuses a second write of the same id - that is the rule, not a detail of
 * this script.
 */

import { readFileSync, readdirSync, statSync } from "node:fs"
import { basename, join, relative } from "node:path"
import { parseMemoryMetadata } from "./memory-markdown.js"
import { isMemoryKind, memoryDateFromId, type Memory, type MemoryKind } from "./memory-model.js"
import { normalizeDate, type MemoryEngine } from "./memory-engine.js"
import { ConflictError } from "../store/types.js"

export interface MemoryIndexEntry {
  id: string
  title?: string
  kind?: string
  tags?: string[]
  /** The day the memory was written. The index wrote it as a number in some entries. */
  created?: string | number
}

export interface MemoryImportOptions {
  /** The folder that holds the Markdown files. */
  dir: string
  /** The index that carries the titles, the tags and the dates. */
  indexPath?: string
  /** Import the `README.md` of the folder too. It describes the folder, not a memory. */
  includeReadme?: boolean
  /** Report what would be imported without writing anything. */
  dryRun?: boolean
}

export interface MemoryImportResult {
  /** The ids that were written (or that a dry run would have written). */
  imported: string[]
  /** The ids that were left alone, with the reason. */
  skipped: { id: string; reason: string }[]
  /** The ids whose import failed, with the reason. */
  failed: { id: string; reason: string }[]
  /** How many Markdown files were found. */
  found: number
}

/** Every Markdown file under the folder, sorted by path. */
export function findMemoryFiles(dir: string, includeReadme = false): string[] {
  const out: string[] = []
  const walk = (current: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(current)
    } catch {
      return
    }
    for (const entry of entries.sort()) {
      const path = join(current, entry)
      const stats = statSync(path)
      if (stats.isDirectory()) {
        walk(path)
        continue
      }
      if (!entry.endsWith(".md")) continue
      if (!includeReadme && entry.toLowerCase() === "readme.md") continue
      out.push(path)
    }
  }
  walk(dir)
  return out
}

/** The index of a corpus, read from its `index.json`. */
export function readMemoryIndex(indexPath: string): MemoryIndexEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(indexPath, "utf8"))
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== "object") return []
  const memories = (parsed as { memories?: unknown }).memories
  if (!Array.isArray(memories)) return []
  return memories.filter(
    (entry): entry is MemoryIndexEntry =>
      !!entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string",
  )
}

/** The memory a corpus file becomes: the body verbatim, the metadata derived. */
export function memoryFromFile(
  path: string,
  id: string,
  index: MemoryIndexEntry[],
): { id: string; title: string; date: string; kind?: MemoryKind; tags: string[]; body: string } {
  const body = readFileSync(path, "utf8")
  const entry = index.find((candidate) => candidate.id === id)
  // The metadata is parsed without an id, so that the fallback to the id stays visible.
  const meta = parseMemoryMetadata(body, "")
  const title = String(entry?.title ?? "").trim() || meta.title.trim() || id
  const date = normalizeDate(String(entry?.created ?? "").trim() || meta.date.trim() || memoryDateFromId(id))
  const rawEntryKind = typeof entry?.kind === "string" ? entry.kind.trim().toLowerCase() : undefined
  const kind = rawEntryKind !== undefined && isMemoryKind(rawEntryKind) ? rawEntryKind : meta.kind
  const tags = entry?.tags?.length
    ? entry.tags.map((tag) => String(tag).trim()).filter(Boolean)
    : meta.tags
  return { id, title, date, ...(kind !== undefined ? { kind } : {}), tags, body }
}

/**
 * Import the corpus.
 *
 * The result counts every file: what was written, what was left alone and what failed. A
 * failure is never silent - a corpus that is half imported is a corpus that has to be finished.
 */
export async function importMemoryCorpus(
  engine: MemoryEngine,
  options: MemoryImportOptions,
): Promise<MemoryImportResult> {
  const files = findMemoryFiles(options.dir, options.includeReadme)
  const index = options.indexPath ? readMemoryIndex(options.indexPath) : []
  const result: MemoryImportResult = { imported: [], skipped: [], failed: [], found: files.length }

  for (const path of files) {
    const id = basename(path).replace(/\.md$/i, "")
    try {
      const memory = memoryFromFile(path, id, index)
      if (options.dryRun) {
        result.imported.push(memory.id)
        continue
      }
      const written = await engine.add(memory)
      result.imported.push(written.id)
    } catch (err) {
      if (err instanceof ConflictError) {
        result.skipped.push({ id, reason: "already in the store" })
        continue
      }
      result.failed.push({
        id,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return result
}

/** The relative path of a corpus file - used in the report of an import. */
export function corpusRelative(dir: string, path: string): string {
  return relative(dir, path)
}

/** The memory a corpus file becomes - the type the engine writes. */
export type CorpusMemory = Pick<Memory, "id" | "title" | "date" | "tags" | "body">
