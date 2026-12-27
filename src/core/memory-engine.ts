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
import { reportInputRefusals } from "../logging/input-refusal.js"
import { InvalidTagError, normalizeTagsInput } from "./tags.js"
import {
  MEMORY_SCHEMA_VERSION,
  makeMemoryId,
  parseMemoryKind,
  type Memory,
  type MemoryFilter,
  type MemoryKind,
} from "./memory-model.js"
import { matchesMemory } from "../store/offline/filters.js"
import type { Store, StoredDoc } from "../store/types.js"

export interface AddMemoryInput {
  /** The id of the memory. Derived from the title and the date when it is not given. */
  id?: string
  /** The headline. Read out of the body when it is not given. */
  title?: string
  /** The day the memory was written (YYYY-MM-DD). */
  date?: string
  /** Optional retrospective kind: decision, mechanism, preference, or episode. */
  kind?: MemoryKind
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

/** Return the first defined string that carries non-whitespace text. */
function firstNonEmpty(...values: ReadonlyArray<string | undefined>): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** Collect every memory id named in any memory's `supersedes` list. */
export function collectSupersededIds(docs: readonly StoredDoc<Memory>[]): Set<string> {
  const superseded = new Set<string>()
  for (const doc of docs) {
    for (const oldId of doc.value.supersedes ?? []) {
      superseded.add(oldId)
    }
  }
  return superseded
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
    const date = normalizeDate(firstNonEmpty(input.date, meta.date, this.today()))
    const title = firstNonEmpty(input.title, meta.title) ?? ""
    if (!title) {
      throw new Error(
        "A memory needs a title: it is what a later session finds it by. Write a heading, or pass a title.",
      )
    }
    const kind = input.kind !== undefined ? parseMemoryKind(input.kind) : meta.kind
    const id = probeId || makeMemoryId(title, date)
    const rawTags = input.tags !== undefined ? input.tags : meta.tags
    const checkedTags = normalizeTagsInput(rawTags, "tags")
    if (!checkedTags.ok) {
      reportInputRefusals(checkedTags.violations)
      throw new InvalidTagError(`Invalid memory tags:\n${checkedTags.detail}`, checkedTags.violations)
    }
    const tags = checkedTags.tags
    const memory: Memory = {
      id,
      schemaVersion: MEMORY_SCHEMA_VERSION,
      type: "memory",
      title,
      date,
      ...(kind !== undefined ? { kind } : {}),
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

  /**
   * The memories matching the filter, oldest first.
   *
   * Memories superseded by a newer record are omitted by default so recall favors current
   * knowledge; pass `includeSuperseded: true` to inspect historical superseded records.
   */
  async list(filter?: MemoryFilter): Promise<StoredDoc<Memory>[]> {
    const validatedKind = filter?.kind !== undefined ? parseMemoryKind(filter.kind) : undefined
    const normalizedFilter: MemoryFilter | undefined = filter
      ? {
          ...filter,
          ...(validatedKind !== undefined ? { kind: validatedKind } : {}),
        }
      : undefined
    if (normalizedFilter?.includeSuperseded === true) {
      const storeFilter: MemoryFilter = {
        ...(normalizedFilter.tags?.length ? { tags: normalizedFilter.tags } : {}),
        ...(normalizedFilter.kind !== undefined ? { kind: normalizedFilter.kind } : {}),
        ...(normalizedFilter.since ? { since: normalizedFilter.since } : {}),
        ...(normalizedFilter.until ? { until: normalizedFilter.until } : {}),
        ...(normalizedFilter.supersedes ? { supersedes: normalizedFilter.supersedes } : {}),
      }
      const docs = await this.store.listMemories(storeFilter)
      // Re-check in engine so filters (such as `kind`) hold even against an older remote server.
      return docs.filter((doc) => matchesMemory(doc.value, normalizedFilter))
    }
    // Load the full set once so a superseding memory with different tags/kind still hides
    // the older record it replaces.
    const allDocs = await this.store.listMemories()
    const supersededIds = collectSupersededIds(allDocs)
    return allDocs.filter(
      (doc) => !supersededIds.has(doc.value.id) && matchesMemory(doc.value, normalizedFilter),
    )
  }

  /**
   * Search memories with ranking and omission metadata.
   *
   * Ordering:
   * 1. Memories containing the whole query as one piece of text, newest first (SRQ-RAT-086).
   * 2. Remaining memories containing distinct query words (at least 3 letters or holding a
   *    digit, case-insensitive), ordered by distinct word hits descending, then newest first.
   *
   * Superseded memories are omitted by default unless `includeSuperseded: true` is passed.
   * An explicit `limit` cuts the ordered list. Without a limit, every whole-phrase match and
   * at most {@link DEFAULT_WORD_MATCH_LIMIT} word-only matches are returned.
   */
  async searchDetailed(query: MemoryQuery): Promise<MemorySearchResult> {
    const docs = await this.list({
      ...(query.tags?.length ? { tags: query.tags } : {}),
      ...(query.kind !== undefined ? { kind: query.kind } : {}),
      ...(query.since ? { since: query.since } : {}),
      ...(query.until ? { until: query.until } : {}),
      ...(query.supersedes ? { supersedes: query.supersedes } : {}),
      ...(query.includeSuperseded === true ? { includeSuperseded: true } : {}),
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
