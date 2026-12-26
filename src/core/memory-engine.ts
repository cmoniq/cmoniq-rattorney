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

/** Minimum letter count for a digit-free query word to participate in word-level memory matching. */
const MIN_SEARCH_WORD_LETTERS = 3

/** Default cap on non-phrase (word-only) matches when the caller passes no explicit limit. */
export const DEFAULT_WORD_MATCH_LIMIT = 20

export interface MemoryQuery extends MemoryFilter {
  /** A free-text search over the title, the tags and the body. */
  query?: string
  /** Optional explicit cap cutting the ordered answer list. */
  limit?: number
}

export interface MemorySearchResult {
  /** Ranked memories shown after applying the explicit limit or default non-phrase cap. */
  readonly memories: StoredDoc<Memory>[]
  /** Total number of matching memories before capping or limiting. */
  readonly total: number
  /** Number of memories that held the whole query as one piece of text. */
  readonly phraseMatches: number
  /** Number of matching memories left out of `memories`. */
  readonly omitted: number
}

/** Extract distinct, case-folded query words with at least 3 letters or a digit. */
function extractSearchWords(query: string): string[] {
  const tokens = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const seen = new Set<string>()
  const words: string[] = []
  for (const token of tokens) {
    if (!/\p{N}/u.test(token) && token.length < MIN_SEARCH_WORD_LETTERS) continue
    if (seen.has(token)) continue
    seen.add(token)
    words.push(token)
  }
  return words
}

/** Order memories newest first by date, then creation timestamp, then id for determinism. */
function compareMemoryNewestFirst(a: Memory, b: Memory): number {
  const byDate = b.date.localeCompare(a.date)
  if (byDate !== 0) return byDate
  const byCreated = b.createdAt.localeCompare(a.createdAt)
  if (byCreated !== 0) return byCreated
  return b.id.localeCompare(a.id)
}

/** Human-readable note describing how many matching memories were left out. */
export function memorySearchOmittedNote(result: MemorySearchResult): string {
  return `${result.omitted} more memories matched and were left out (${result.memories.length} of ${result.total} shown; pass limit or narrow the query to see more).`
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
   * Search memories with ranking and omission metadata.
   *
   * Ordering:
   * 1. Memories containing the whole query as one piece of text, newest first (SRQ-RAT-086).
   * 2. Remaining memories containing distinct query words (at least 3 letters or holding a
   *    digit, case-insensitive), ordered by distinct word hits descending, then newest first.
   *
   * An explicit `limit` cuts the ordered list. Without a limit, every whole-phrase match and
   * at most {@link DEFAULT_WORD_MATCH_LIMIT} word-only matches are returned.
   */
  async searchDetailed(query: MemoryQuery): Promise<MemorySearchResult> {
    const docs = await this.store.listMemories({
      ...(query.tags?.length ? { tags: query.tags } : {}),
      ...(query.since ? { since: query.since } : {}),
      ...(query.until ? { until: query.until } : {}),
      ...(query.supersedes ? { supersedes: query.supersedes } : {}),
    })
    const explicitLimit =
      query.limit !== undefined && Number.isFinite(query.limit) && query.limit > 0
        ? Math.floor(query.limit)
        : undefined
    const needle = query.query?.trim().toLowerCase()
    if (!needle) {
      const shown = explicitLimit !== undefined ? docs.slice(0, explicitLimit) : docs
      return {
        memories: shown,
        total: docs.length,
        phraseMatches: 0,
        omitted: docs.length - shown.length,
      }
    }

    const words = extractSearchWords(needle)
    const phraseDocs: StoredDoc<Memory>[] = []
    const wordDocs: Array<{ readonly doc: StoredDoc<Memory>; readonly hits: number }> = []

    for (const doc of docs) {
      const memory = doc.value
      const lowerTitle = memory.title.toLowerCase()
      const lowerTags = memory.tags.map((tag) => tag.toLowerCase())
      const lowerBody = memory.body.toLowerCase()
      const hasText = (text: string): boolean =>
        lowerTitle.includes(text) || lowerTags.some((tag) => tag.includes(text)) || lowerBody.includes(text)

      if (hasText(needle)) {
        phraseDocs.push(doc)
        continue
      }
      if (words.length === 0) continue
      let hits = 0
      for (const word of words) {
        if (hasText(word)) hits++
      }
      if (hits > 0) wordDocs.push({ doc, hits })
    }

    phraseDocs.sort((a, b) => compareMemoryNewestFirst(a.value, b.value))
    wordDocs.sort((a, b) => {
      if (b.hits !== a.hits) return b.hits - a.hits
      return compareMemoryNewestFirst(a.doc.value, b.doc.value)
    })

    const orderedWords = wordDocs.map((entry) => entry.doc)
    const ordered = [...phraseDocs, ...orderedWords]
    const shown =
      explicitLimit !== undefined
        ? ordered.slice(0, explicitLimit)
        : [...phraseDocs, ...orderedWords.slice(0, DEFAULT_WORD_MATCH_LIMIT)]

    return {
      memories: shown,
      total: ordered.length,
      phraseMatches: phraseDocs.length,
      omitted: ordered.length - shown.length,
    }
  }

  /**
   * The memories that match the query, ordered by whole-phrase then distinct word hits.
   */
  async search(query: MemoryQuery): Promise<StoredDoc<Memory>[]> {
    return (await this.searchDetailed(query)).memories
  }

  private today(): string {
    return this.now().toISOString().slice(0, 10)
  }
}
