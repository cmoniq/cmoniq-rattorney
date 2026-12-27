/**
 * The memory object class.
 *
 * A memory is a record of something learned that a later session needs: a decision with its
 * reason, a mechanism that was understood wrongly, a rule that was learned the hard way.
 *
 * The rule that decides what a memory is:
 *
 * - a memory is a **state from the past** - the references it names need not resolve any more;
 * - a memory is **true, dated, specific and findable**;
 * - a **wrong** memory is superseded by a *new* one and is never rewritten.
 *
 * The store therefore creates a memory and never updates it. Supersession is a link from the new
 * memory to the old one (`supersedes`), so the chain stays machine-readable while the old
 * document keeps its bytes.
 */

export const MEMORY_SCHEMA_VERSION = 1

/** The closed set of retrospective knowledge kinds a memory may carry. */
export const MEMORY_KINDS = ["decision", "mechanism", "preference", "episode"] as const

/** What kind of retrospective knowledge a memory records. */
export type MemoryKind = (typeof MEMORY_KINDS)[number]

/** Whether a string is one of the allowed retrospective memory kinds. */
export function isMemoryKind(value: string): value is MemoryKind {
  return (MEMORY_KINDS as readonly string[]).includes(value)
}

/** Error thrown when a caller supplies an unknown or non-string retrospective memory kind. */
export class InvalidMemoryKindError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidMemoryKindError"
  }
}

/** Validate and normalize an explicit memory kind; refuse unknown or blank values loudly. */
export function parseMemoryKind(raw: string | undefined): MemoryKind | undefined {
  if (raw === undefined) return undefined
  const normalized = raw.trim().toLowerCase()
  if (!isMemoryKind(normalized)) {
    throw new InvalidMemoryKindError(
      `Unknown memory kind "${raw}". Allowed kinds: ${MEMORY_KINDS.join(", ")}.`,
    )
  }
  return normalized
}

export interface Memory {
  /** The id of the memory, e.g. `mem_2026-11-28_the-rule-that-was-learned`. */
  id: string
  schemaVersion: number
  type: "memory"
  /** The headline: what the memory is about, in a few words. */
  title: string
  /** The day the memory was written (YYYY-MM-DD). */
  date: string
  /** Optional retrospective kind: decision, mechanism, preference, or episode. */
  kind?: MemoryKind
  /** The tags that make the memory findable. */
  tags: string[]
  /** The Markdown of the memory, verbatim. Never rewritten. */
  body: string
  /** The ids of the memories this one supersedes. */
  supersedes?: string[]
  createdAt: string
}

/** The filters a recall narrows the corpus with. */
export interface MemoryFilter {
  /** Every tag of the filter has to be on the memory. */
  tags?: string[]
  /** Match only memories carrying this retrospective kind. */
  kind?: MemoryKind
  /** The lower bound of the date, inclusive. */
  since?: string
  /** The upper bound of the date, inclusive. */
  until?: string
  /** The memory has to supersede this id. */
  supersedes?: string
  /** Include memories superseded by a newer record (default false in MemoryEngine). */
  includeSuperseded?: boolean
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
}

/** The id of a memory: the date it was written and a slug of its title. */
export function makeMemoryId(title: string, date: string): string {
  return `mem_${date}_${slugify(title)}`
}

/**
 * The date a memory id carries.
 *
 * Two shapes are in use: `mem_2026-11-28_<slug>` and `mem_20261128_<slug>`. An id that carries
 * no date gives an empty string - the caller decides what to do with that.
 */
export function memoryDateFromId(id: string): string {
  const parts = id.split("_")
  if (parts.length < 2 || !parts[0].startsWith("mem")) return ""
  const stamp = parts[1]
  if (stamp.length === 10 && stamp[4] === "-" && stamp[7] === "-") return stamp
  if (stamp.length === 8 && /^\d+$/.test(stamp)) return `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`
  return ""
}
