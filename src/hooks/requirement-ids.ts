import { isTableRow, isTableSeparator, matchingColumnIndices, splitLinesKeepingEnds, tableCells } from "./markdown-tables.js"

/**
 * The ids of the requirements of a requirement file (SRQ-RAT-149).
 *
 * An id names one requirement. Two rows or two use cases under one id are two requirements that a
 * link, a reader and the gate itself cannot tell apart, so the id is refused. The Python gate of
 * the workspace (`commit_header.py`) is the reference of this port.
 */

/** The id of a requirement: PRQ, EPI, UC, SRQ or TST, a stem in capitals, and a number. */
const REQUIREMENT_ID = /^((?:PRQ|EPI|UC|SRQ|TST)-[A-Z]+-)(\d+)$/

/** The heading of one use case: its id, a dash and its title. */
const USE_CASE_HEADING = /^## (UC-[A-Z]+-\d+) — /

/** The status columns that make a table a table of requirements when an area names none. */
export const DEFAULT_STATUS_COLUMNS: readonly string[] = ["verification", "state"]

export interface RequirementRow {
  /** The number of the line of the row, counted from one. */
  readonly line: number
  readonly cells: string[]
}

export interface DuplicateRequirementId {
  readonly id: string
  /** The lines of the rows and of the headings that carry the id, counted from one. */
  readonly lines: number[]
}

/**
 * The rows of the requirement tables of a text: the line of the row and its cells.
 *
 * A requirement table is a table whose header names a status column. A row with more or fewer
 * cells than its header (an unescaped pipe in its text) is left out: its cells cannot be read.
 */
export function requirementRows(text: string, statusColumns: readonly string[]): RequirementRow[] {
  const names = new Set(statusColumns.map((name) => name.toLowerCase()))
  const lines = splitLinesKeepingEnds(text)
  const rows: RequirementRow[] = []
  let columns: number[] = []
  let width = 0
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (isTableRow(line) && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      const header = tableCells(line)
      columns = matchingColumnIndices(header, names)
      width = header.length
      index += 2
      continue
    }
    if (!isTableRow(line)) {
      columns = []
      width = 0
    } else if (columns.length > 0) {
      const cells = tableCells(line)
      if (cells.length === width) rows.push({ line: index + 1, cells })
    }
    index += 1
  }
  return rows
}

/**
 * The ids that name more than one row of the requirement tables or more than one use case.
 *
 * A heading that groups several use cases (`## UC-X-002 and UC-X-003`) names none of them. A
 * first cell that is not shaped as an id (a name, an empty cell) names no requirement either.
 */
export function duplicateRequirementIds(
  text: string,
  statusColumns: readonly string[],
): DuplicateRequirementId[] {
  const linesById = new Map<string, number[]>()
  const name = (id: string, line: number): void => {
    const lines = linesById.get(id)
    if (lines) lines.push(line)
    else linesById.set(id, [line])
  }
  for (const row of requirementRows(text, statusColumns)) {
    if (REQUIREMENT_ID.test(row.cells[0])) name(row.cells[0], row.line)
  }
  const lines = splitLinesKeepingEnds(text)
  for (let index = 0; index < lines.length; index++) {
    const heading = USE_CASE_HEADING.exec(lines[index])
    if (heading) name(heading[1], index + 1)
  }
  return [...linesById.entries()]
    .filter(([, lines]) => lines.length > 1)
    .map(([id, lines]) => ({ id, lines }))
}

/** The id after the highest id of the text that shares the stem of the given id. */
export function nextFreeRequirementId(text: string, taken: string): string {
  const match = REQUIREMENT_ID.exec(taken)
  if (!match) return taken
  const stem = match[1]
  const digits = match[2]
  const pattern = new RegExp(`(?<![\\w-])${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)\\b`, "g")
  const numbers = [...text.matchAll(pattern)].map((hit) => Number(hit[1]))
  const next = (numbers.length > 0 ? Math.max(...numbers) : Number(digits)) + 1
  return `${stem}${String(next).padStart(digits.length, "0")}`
}
