import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { xdgStateHome } from "@cmoniq/cmoniq-config"
import type { RequirementQuery } from "../core/model.js"

const MS_PER_DAY = 24 * 60 * 60 * 1000
/** Days to retain idle per-session requirement-search files before pruning. */
export const REQUIREMENT_SEARCH_KEEP_DAYS = 7
/** Minimum interval between directory sweeps so frequent turns do not rescan on every write. */
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
const CLEANUP_MARKER = ".last_cleanup"

/**
 * The requirement searches of the turn of a session.
 *
 * Requirement-first rule: in a workspace whose requirements are registered in Reqcoon,
 * the agent looks at the requirements before it says what it understands. The searches of the
 * turn are the record of that looking - they replace the proof that only said "a search ran".
 *
 * The searches have to travel between two processes: the IDE that runs the session sees the
 * search, and the MCP server that serves the reading is another process. The file of the
 * state directory is the way across; the memory of the process answers for the face that
 * runs in it.
 */

/** The searches of the turn, per process. */
const memory = new Map<string, RequirementQuery[]>()

/** The default directory of the state of the turn - one file per session. */
export function defaultRequirementTurnDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.RATTORNEY_REQUIREMENT_SEARCH_DIR?.trim()
  if (explicit) return explicit
  return join(xdgStateHome(env), "rattorney", "requirement-search")
}

function stateFilePath(stateDir: string, session: string): string {
  const digest = createHash("sha1").update(session).digest("hex").slice(0, 20)
  return join(stateDir, `${digest}.json`)
}

/**
 * Record a requirement search of the turn of the session.
 *
 * A search that ran twice with the same query is one search with the count of the last run:
 * the count of the later run is the one that describes the state of the workspace.
 */
export function recordRequirementSearch(
  session: string,
  search: RequirementQuery,
  stateDir: string = defaultRequirementTurnDir(),
): void {
  const query = search.query.trim()
  if (!query) return
  const projects = normalizeProjects(search.projects)
  const known = requirementSearchesOfTurn(session, stateDir)
  const existing = known.findIndex((entry) => entry.query === query)
  const nextEntry: RequirementQuery = {
    query,
    matches: search.matches,
    ...(projects ? { projects } : {}),
  }
  const searches =
    existing >= 0
      ? known.map((entry, index) => (index === existing ? mergeSearchEntry(entry, nextEntry) : entry))
      : [...known, nextEntry]
  memory.set(session, searches)
  writeState(session, searches, stateDir)
}

function normalizeProjects(projects: readonly string[] | undefined): string[] | undefined {
  if (!projects || projects.length === 0) return undefined
  const clean = [...new Set(projects.map((p) => p.trim()).filter(Boolean))].sort()
  return clean.length > 0 ? clean : undefined
}

function mergeSearchEntry(previous: RequirementQuery, incoming: RequirementQuery): RequirementQuery {
  // If either call was workspace-wide (no project filter), keep the merged entry workspace-wide.
  const projects =
    previous.projects && incoming.projects
      ? normalizeProjects([...previous.projects, ...incoming.projects])
      : undefined
  return {
    query: incoming.query,
    matches: incoming.matches,
    ...(projects ? { projects } : {}),
  }
}

/** The searches of the turn of the session; an empty list when the turn holds none. */
export function requirementSearchesOfTurn(
  session: string,
  stateDir: string = defaultRequirementTurnDir(),
): RequirementQuery[] {
  const inMemory = memory.get(session)
  if (inMemory) return [...inMemory]
  try {
    const parsed = JSON.parse(readFileSync(stateFilePath(stateDir, session), "utf8")) as {
      searches?: unknown
    }
    if (!Array.isArray(parsed.searches)) return []
    return parsed.searches.filter(isRequirementQuery)
  } catch {
    // No state file, or a state file that cannot be read: the turn holds no search.
    return []
  }
}

/** The searches of the turn are gone: a new message of the developer starts the question over. */
export function clearRequirementSearches(
  session: string,
  stateDir: string = defaultRequirementTurnDir(),
): void {
  memory.delete(session)
  try {
    rmSync(stateFilePath(stateDir, session), { force: true })
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * The number of matches of the search that just finished.
 *
 * The result of the call carries the count, but the event of the result does not carry the
 * query - the search that finished is the last one of the turn.
 */
export function recordRequirementMatches(
  session: string,
  matches: number,
  stateDir: string = defaultRequirementTurnDir(),
): void {
  const searches = requirementSearchesOfTurn(session, stateDir)
  const last = searches[searches.length - 1]
  if (!last) return
  memory.set(session, [...searches.slice(0, -1), { ...last, matches }])
  writeState(session, [...searches.slice(0, -1), { ...last, matches }], stateDir)
}

/** Remove idle per-session requirement-search state files older than `keepDays`, throttled via `.last_cleanup`. */
export function pruneStaleRequirementSearches(
  stateDir: string,
  options: { readonly nowMs?: number; readonly keepDays?: number; readonly intervalMs?: number; readonly excludeName?: string } = {},
): number {
  const nowMs = options.nowMs ?? Date.now()
  const keepDays = options.keepDays ?? REQUIREMENT_SEARCH_KEEP_DAYS
  const intervalMs = options.intervalMs ?? PRUNE_INTERVAL_MS
  if (keepDays <= 0) return 0
  const marker = join(stateDir, CLEANUP_MARKER)
  if (intervalMs > 0) {
    try {
      const last = Number.parseInt(readFileSync(marker, "utf8").trim(), 10)
      if (Number.isFinite(last) && nowMs - last < intervalMs) return 0
    } catch {
      // Missing or unreadable marker: proceed with sweep.
    }
  }
  let entries: string[]
  try {
    entries = readdirSync(stateDir)
  } catch {
    return 0
  }
  const cutoff = nowMs - keepDays * MS_PER_DAY
  let removed = 0
  for (const name of entries) {
    if (!name.endsWith(".json") || name === options.excludeName) continue
    const target = join(stateDir, name)
    try {
      if (statSync(target).mtimeMs < cutoff) {
        rmSync(target, { force: true })
        removed += 1
      }
    } catch {
      // Concurrent removal is benign.
    }
  }
  try {
    writeFileSync(marker, `${nowMs}\n`, "utf8")
  } catch {
    // Non-fatal: throttling marker is best-effort.
  }
  return removed
}

/** Write the searches of the turn; a state directory that cannot be written keeps them in memory. */
function writeState(session: string, searches: RequirementQuery[], stateDir: string): void {
  try {
    mkdirSync(stateDir, { recursive: true })
    const file = stateFilePath(stateDir, session)
    writeFileSync(
      file,
      JSON.stringify({ session, searches, at: new Date().toISOString() }),
      "utf8",
    )
    pruneStaleRequirementSearches(stateDir, { excludeName: basename(file) })
  } catch {
    // A state directory that cannot be written keeps the searches in memory.
  }
}

function isRequirementQuery(entry: unknown): entry is RequirementQuery {
  if (!entry || typeof entry !== "object") return false
  const value = entry as { query?: unknown; matches?: unknown; projects?: unknown }
  if (typeof value.query !== "string" || typeof value.matches !== "number") return false
  if (value.projects !== undefined) {
    if (!Array.isArray(value.projects) || !value.projects.every((p) => typeof p === "string")) {
      return false
    }
  }
  return true
}

/**
 * The number of matches a requirement search found, read from the result of the call.
 *
 * Two shapes answer: the command line writes "N/M match(es)", and the bridge of reqcoon
 * writes the hits as JSON. A result that carries no count is no count - the search ran, but
 * nothing says how many hits it had.
 */
export function readMatchCount(result: string): number | undefined {
  const cli = /(\d+)\/(\d+)\s+match\(es\)/.exec(result)
  if (cli) return Number(cli[2])
  return countOfAnswer(safeParse(result))
}

/** The hits of an answer of reqcoon, counted in the shape the answer carries them. */
function countOfAnswer(value: unknown): number | undefined {
  if (Array.isArray(value)) return value.length
  if (!value || typeof value !== "object") return undefined
  const answer = value as Record<string, unknown>
  // The total counts every match; the list holds only the matches the limit returned. The
  // command line counts the total too.
  if (typeof answer.total === "number") return answer.total
  for (const key of ["results", "items", "matches", "requirements"]) {
    const hits = answer[key]
    if (Array.isArray(hits)) return hits.length
  }
  const content = answer.content
  if (Array.isArray(content)) {
    for (const entry of content) {
      const text = (entry as { text?: unknown }).text
      if (typeof text !== "string") continue
      const count = countOfAnswer(safeParse(text))
      if (count !== undefined) return count
    }
  }
  if (answer.result !== undefined) return countOfAnswer(answer.result)
  return undefined
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
