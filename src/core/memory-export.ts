/**
 * The export of the memory store into a folder of Markdown files.
 *
 * The store is the home of a memory; a folder is what another program can read. The export
 * writes every memory as `<id>.md` with its body **verbatim** — the same bytes the store holds —
 * and a catalog (`index.json`) that names every memory with its title, its tags and its day.
 *
 * The export is a copy, not a projection: nothing writes back into the store, and the folder it
 * produces can be deleted without losing a memory.
 */

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { MemoryEngine } from "./memory-engine.js"
import type { MemoryKind } from "./memory-model.js"

export interface MemoryExportEntry {
  id: string
  title: string
  kind?: MemoryKind
  tags: string[]
  created: string
}

export interface MemoryExportResult {
  /** The folder the memories were written to. */
  outDir: string
  /** The files that were written, relative to the folder. */
  files: string[]
  /** How many memories the catalog names. */
  catalogEntries: number
}

/**
 * Write every memory of the store into a folder.
 *
 * The body of a memory is written as it is stored: an export that reformatts the Markdown would
 * deliver a different document than the one the store holds.
 */
export async function exportMemoriesToDir(
  engine: MemoryEngine,
  outDir: string,
): Promise<MemoryExportResult> {
  const docs = await engine.list({ includeSuperseded: true })
  mkdirSync(outDir, { recursive: true })

  const files: string[] = []
  const catalog: MemoryExportEntry[] = []
  for (const doc of docs) {
    const memory = doc.value
    const name = `${memory.id}.md`
    writeFileSync(join(outDir, name), memory.body, "utf8")
    files.push(name)
    catalog.push({
      id: memory.id,
      title: memory.title,
      ...(memory.kind !== undefined ? { kind: memory.kind } : {}),
      tags: memory.tags,
      created: memory.date,
    })
  }

  writeFileSync(
    join(outDir, "index.json"),
    `${JSON.stringify({ memories: catalog }, null, 2)}\n`,
    "utf8",
  )
  files.push("index.json")

  return { outDir, files, catalogEntries: catalog.length }
}
