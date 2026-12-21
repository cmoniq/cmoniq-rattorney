/**
 * The markdown tables of the commit-msg gate (SRQ-RAT-149).
 *
 * The gate reads tables twice: it strips the columns that do not count as the text of an area,
 * and it compares the status cells of the rows of a requirement table. Both need the same
 * reading of a table, so it lives here.
 */

/** The lines of a text, each with its line ending. */
export function splitLinesKeepingEnds(text: string): string[] {
  if (!text) return []
  return text.match(/[^\n]*\n|[^\n]+/g) ?? []
}

/** Whether a line is a row of a markdown table. */
export function isTableRow(line: string): boolean {
  const stripped = line.trim()
  if (!stripped.startsWith("|")) return false
  let pipes = 0
  for (const ch of stripped) if (ch === "|") pipes++
  return pipes >= 2
}

/** Whether a line separates the header of a markdown table from its rows. */
export function isTableSeparator(line: string): boolean {
  const stripped = line.trim()
  return isTableRow(stripped) && /^[|\-: ]+$/.test(stripped)
}

/** Split one markdown table row into trimmed cells; an escaped pipe (`\|`) stays inside its cell. */
export function tableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "")
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim())
}

/** The indexes of the header cells whose name is in `names` (compared without case). */
export function matchingColumnIndices(header: readonly string[], names: ReadonlySet<string>): number[] {
  const indices: number[] = []
  for (let i = 0; i < header.length; i++) {
    if (names.has(header[i].toLowerCase())) indices.push(i)
  }
  return indices
}
