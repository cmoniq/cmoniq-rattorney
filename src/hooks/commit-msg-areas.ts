import type { CommitAreaRule, GeneratedBlockRule } from "./commit-msg-config.js"
import { isTableRow, isTableSeparator, matchingColumnIndices, splitLinesKeepingEnds, tableCells } from "./markdown-tables.js"
import { DEFAULT_STATUS_COLUMNS, duplicateRequirementIds, nextFreeRequirementId } from "./requirement-ids.js"

/**
 * Bidirectional path-area enforcement and neutral-text stripping for `commit-msg` (SRQ-RAT-149).
 *
 * Generalized from `commit_header.py` / `check_commit_msg.py`:
 * - A prefixed commit may change only files in its area.
 * - An unprefixed commit may change no file in any configured area.
 * - Configured table columns (e.g. Verification/State) and generated blocks are neutral text
 *   so code commits may update them, while prefixed commits must not alter existing rows' ignored columns.
 */

export interface FileChange {
  readonly path: string
  readonly before: string
  readonly after: string
}

const globCache = new Map<string, RegExp>()

/** Compile a glob pattern (`*`, `**`, `?`) into an anchored regular expression. */
export function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern)
  if (cached) return cached
  const parts: string[] = []
  let i = 0
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      parts.push("(?:.*/)?")
      i += 3
    } else if (pattern.startsWith("**", i)) {
      parts.push(".*")
      i += 2
    } else if (pattern[i] === "*") {
      parts.push("[^/]*")
      i += 1
    } else if (pattern[i] === "?") {
      parts.push("[^/]")
      i += 1
    } else {
      parts.push(pattern[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      i += 1
    }
  }
  const re = new RegExp(`^${parts.join("")}$`)
  globCache.set(pattern, re)
  return re
}

/** Find the first configured area matching `path`, or `undefined` if none matches. */
export function areaOfPath(path: string, areas: readonly CommitAreaRule[]): CommitAreaRule | undefined {
  for (const area of areas) {
    for (const pattern of area.paths) {
      if (globToRegExp(pattern).test(path)) return area
    }
  }
  return undefined
}

/** Strip program-generated blocks delimited by `rule.start` and `rule.end`. */
export function stripGeneratedBlocks(text: string, rule: GeneratedBlockRule): string {
  const kept: string[] = []
  let inside = false
  for (const line of splitLinesKeepingEnds(text)) {
    if (inside) {
      if (line.includes(rule.end)) inside = false
      continue
    }
    if (line.includes(rule.start)) {
      if (!line.includes(rule.end)) inside = true
      continue
    }
    kept.push(line)
  }
  return kept.join("")
}

function rowWithoutColumns(line: string, drop: ReadonlySet<number>): string {
  const cells = tableCells(line)
  const kept = cells.filter((_, idx) => !drop.has(idx))
  const ending = line.endsWith("\n") ? "\n" : ""
  return `|${kept.join("|")}|${ending}`
}

/** Strip configured columns (case-insensitive) from markdown tables. */
export function stripTableColumns(text: string, columnNames: readonly string[]): string {
  const nameSet = new Set(columnNames.map((name) => name.toLowerCase()))
  const lines = splitLinesKeepingEnds(text)
  const kept: string[] = []
  let drop = new Set<number>()
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      drop = new Set(matchingColumnIndices(tableCells(line), nameSet))
      kept.push(line)
      i += 2
      continue
    }
    if (drop.size > 0 && isTableRow(line)) {
      kept.push(rowWithoutColumns(line, drop))
    } else if (!isTableRow(line)) {
      drop = new Set()
      kept.push(line)
    } else {
      kept.push(line)
    }
    i += 1
  }
  return kept.join("")
}

/** Collect configured column values per row id (first cell) for rows matching header width. */
export function tableColumnsByRow(text: string, columnNames: readonly string[]): Map<string, string[]> {
  const nameSet = new Set(columnNames.map((name) => name.toLowerCase()))
  const lines = text.split(/\r?\n/)
  const byRow = new Map<string, string[]>()
  let cols: number[] = []
  let width = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = tableCells(line)
      cols = matchingColumnIndices(header, nameSet)
      width = header.length
      i += 2
      continue
    }
    if (!isTableRow(line)) {
      cols = []
      width = 0
    } else if (cols.length > 0) {
      const cells = tableCells(line)
      if (cells.length === width) {
        byRow.set(cells[0], cols.map((col) => cells[col]))
      }
    }
    i += 1
  }
  return byRow
}

/**
 * Row IDs present in both `before` and `after` whose ignored columns changed.
 *
 * An id that names two rows in either text is left out: its rows cannot be told apart, so a
 * comparison under that id would compare two different requirements. The gate refuses the
 * duplicate on its own (`findDuplicateIdProblems`).
 */
export function changedIgnoredColumnRows(
  before: string,
  after: string,
  columnNames: readonly string[],
): string[] {
  const prev = tableColumnsByRow(before, columnNames)
  const next = tableColumnsByRow(after, columnNames)
  const ambiguous = new Set([
    ...duplicateRequirementIds(before, columnNames).map((duplicate) => duplicate.id),
    ...duplicateRequirementIds(after, columnNames).map((duplicate) => duplicate.id),
  ])
  const changed: string[] = []
  for (const [rowId, cells] of next.entries()) {
    if (ambiguous.has(rowId)) continue
    const oldCells = prev.get(rowId)
    if (!oldCells) continue
    if (oldCells.length !== cells.length || oldCells.some((val, idx) => val !== cells[idx])) {
      changed.push(rowId)
    }
  }
  return changed
}

/** Strip area-neutral parts (ignored table columns and generated blocks) from file text. */
export function neutralAreaText(text: string, area: CommitAreaRule | undefined): string {
  if (!area) return text
  let out = text
  if (area.ignoreTableColumns && area.ignoreTableColumns.length > 0) {
    out = stripTableColumns(out, area.ignoreTableColumns)
  }
  if (area.generatedBlock) {
    out = stripGeneratedBlocks(out, area.generatedBlock)
  }
  return out
}

/** Check changed files against configured area-prefix rules in both directions. */
export function findAreaProblems(
  changes: readonly FileChange[],
  areas: readonly CommitAreaRule[],
  prefix: string | undefined,
): string[] {
  if (areas.length === 0) return []
  const problems: string[] = []
  const expectedArea = prefix ? areas.find((area) => area.prefix === prefix) : undefined

  for (const { path, before, after } of changes) {
    const area = areaOfPath(path, areas)
    if (
      prefix &&
      area &&
      area.prefix === prefix &&
      area.forbidExistingIgnoredColumnEdits &&
      area.ignoreTableColumns &&
      area.ignoreTableColumns.length > 0
    ) {
      const rows = changedIgnoredColumnRows(before, after, area.ignoreTableColumns)
      if (rows.length > 0) {
        problems.push(
          `${path}: ignored table columns (${area.ignoreTableColumns.join(", ")}) changed on existing row(s) ${rows.join(", ")} — commit status-cell updates without the ${prefix} prefix`,
        )
      }
    }
    if (neutralAreaText(before, area) === neutralAreaText(after, area)) {
      continue
    }
    if (!prefix) {
      if (area) {
        problems.push(`${path} belongs to the ${area.name} area (${area.prefix}), and the commit has no prefix`)
      }
    } else if (!area || area.prefix !== prefix) {
      const areaLabel = expectedArea ? expectedArea.name : prefix
      problems.push(`${path} is not in the ${areaLabel} area, and the commit carries prefix ${prefix}`)
    }
  }
  return problems
}

/** The name of the area of the requirement files; their ids are the ids of the requirements. */
const REQUIREMENT_AREA = "requirement"

/**
 * The ids that name two requirements in a requirement file of the commit, one line each.
 *
 * Every requirement file the commit changes is read as it will be committed, so a commit that
 * touches a file with a duplicate must resolve it - whoever wrote the duplicate.
 */
export function findDuplicateIdProblems(
  changes: readonly FileChange[],
  areas: readonly CommitAreaRule[],
): string[] {
  const problems: string[] = []
  for (const { path, after } of changes) {
    const area = areaOfPath(path, areas)
    if (!area || area.name.toLowerCase() !== REQUIREMENT_AREA) continue
    const statusColumns =
      area.ignoreTableColumns && area.ignoreTableColumns.length > 0
        ? area.ignoreTableColumns
        : DEFAULT_STATUS_COLUMNS
    for (const duplicate of duplicateRequirementIds(after, statusColumns)) {
      const lines = duplicate.lines.join(", ")
      problems.push(
        `${path}: ${duplicate.id} names ${duplicate.lines.length} requirements (lines ${lines}); the next free id is ${nextFreeRequirementId(after, duplicate.id)}`,
      )
    }
  }
  return problems
}
