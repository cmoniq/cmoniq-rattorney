/**
 * The engine of the memory object class.
 *
 * The rules that make a memory a memory live here, not in the store and not in the caller:
 *
 * - the body is the Markdown **verbatim** - the engine never rewrites it;
 * - a memory is **created, never updated** - the store refuses a second write of the same id;
 * - a wrong memory is **superseded by a new one**, which names the old one in `supersedes`;
 * - a memory is **findable** - it has a title, a date and tags.
 */

import { parseMemoryMetadata } from "./memory-markdown.js"
import { reportWrittenRecord } from "../logging/outcome-line.js"
import {
  MEMORY_SCHEMA_VERSION,
  makeMemoryId,
  type Memory,
  type MemoryFilter,
} from "./memory-model.js"
import type { Store, StoredDoc } from "../store/types.js"

export interface AddMemoryInput {
  /** The id of the memory. Derived from the title and the date when it is not given. */
  id?: string
  /** The headline. Read out of the body when it is not given. */
  title?: string
  /** The day the memory was written (YYYY-MM-DD). */
  date?: string
  /** The tags that make the memory findable. Read out of the body when they are not given. */
  tags?: string[]
  /** The Markdown of the memory, verbatim. */
  body: string
  /** The ids of the memories this one supersedes. */
  supersedes?: string[]
}

export interface MemoryQuery extends MemoryFilter {
  /** A free-text search over the title, the tags and the body. */
  query?: string
}

/**
 * The day a date names, normalized to `YYYY-MM-DD`.
 *
 * The value is accepted as a string or as a number: the index of the corpus wrote the day as
 * `20261127` in some entries and as `"2026-11-27"` in others, and a date is not worth a failed
 * import.
 */
export function normalizeDate(value: string | number | undefined | null): string {
  const trimmed = String(value ?? "").trim()
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  return trimmed
}

export class MemoryEngine {
  constructor(
    private readonly store: Store,
    /** The clock of the engine. Injected so that the tests are deterministic. */
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Create a memory.
   *
   * The body is stored as it was given. A second memory with the same id is refused by the
   * store - the caller supersedes instead of overwriting.
   */
  async add(input: AddMemoryInput): Promise<Memory> {
    if (!input.body || !input.body.trim()) {
      throw new Error("A memory needs a body: it is the Markdown that is kept, verbatim.")
    }
    const probeId = input.id?.trim() ?? ""
    const meta = parseMemoryMetadata(input.body, probeId)
    const date = normalizeDate(input.date ?? meta.date ?? this.today())
    const title = (input.title ?? meta.title).trim()
    if (!title) {
      throw new Error(
        "A memory needs a title: it is what a later session finds it by. Write a heading, or pass a title.",
      )
    }
    const id = probeId || makeMemoryId(title, date)
    const tags = (input.tags?.length ? input.tags : meta.tags).map((tag) => tag.trim()).filter(Boolean)
    const memory: Memory = {
      id,
      schemaVersion: MEMORY_SCHEMA_VERSION,
      type: "memory",
      title,
      date,
      tags,
      body: input.body,
      ...(input.supersedes?.length ? { supersedes: input.supersedes } : {}),
      createdAt: this.now().toISOString(),
    }
    await this.store.putMemory(memory)
    reportWrittenRecord(memory.id)
    return memory
  }

  /** Read one memory with the revision that guards the next write. */
  async get(id: string): Promise<StoredDoc<Memory> | undefined> {
    return this.store.getMemory(id)
  }

  /** The memories matching the filter, oldest first. */
  async list(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]> {
    return this.store.listMemories(filter)
  }

  /**
   * The memories that match the query.
   *
   * The search runs over the whole corpus: the body of a memory is the text that is searched
   * for, and a substring match is the only search a CouchDB without a view can answer.
   */
  async search(query: MemoryQuery): Promise<StoredDoc<Memory>[]> {
    const docs = await this.store.listMemories({
      ...(query.tags?.length ? { tags: query.tags } : {}),
      ...(query.since ? { since: query.since } : {}),
      ...(query.until ? { until: query.until } : {}),
      ...(query.supersedes ? { supersedes: query.supersedes } : {}),
    })
    const needle = query.query?.trim().toLowerCase()
    if (!needle) return docs
    return docs.filter((doc) => {
      const memory = doc.value
      if (memory.title.toLowerCase().includes(needle)) return true
      if (memory.tags.some((tag) => tag.toLowerCase().includes(needle))) return true
      return memory.body.toLowerCase().includes(needle)
    })
  }

  private today(): string {
    return this.now().toISOString().slice(0, 10)
  }
}
