import { REDACTED, redactText } from "@cmoniq/cmoniq-logging"

/**
 * Display-only masking of secret-shaped values inside unified `git diff` output.
 *
 * Delegates all secret detection to `@cmoniq/cmoniq-logging`'s `redactText()` so rules stay in one
 * shared source (`redact-rules.tsv`) without ad-hoc regex duplication. Unified diff structure
 * (file headers, hunk ranges, and per-line `+`/`-`/` ` prefixes) is stripped before redaction and
 * restored afterwards so diff `+` markers never trigger false positives on dates or numbers, and
 * redaction is scoped per hunk so an unclosed PEM header never swallows subsequent hunks or files.
 */

const FILE_HEADER_PREFIX = "diff --git "
const HUNK_HEADER_PATTERN = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)(.*)$/
const MARKER_OPEN_CHAR = "\x1e"
const MARKER_CLOSE_CHAR = "\x1f"

interface DiffContentLine {
  readonly prefix: "+" | "-" | " "
  readonly content: string
}

export interface RedactedDiffResult {
  readonly diff: string
  readonly maskedCount: number
}

function isDiffContentPrefix(ch: string): ch is "+" | "-" | " " {
  return ch === "+" || ch === "-" || ch === " "
}

function countLiteral(text: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let pos = 0
  while ((pos = text.indexOf(needle, pos)) !== -1) {
    count += 1
    pos += needle.length
  }
  return count
}

function newlyMaskedSpanCount(raw: string, redacted: string): number {
  if (redacted === raw) return 0
  const delta = countLiteral(redacted, REDACTED) - countLiteral(raw, REDACTED)
  return delta > 0 ? delta : 1
}

function uniqueDelimiter(text: string, unit: string): string {
  let delimiter = unit
  while (text.includes(delimiter)) {
    delimiter += unit
  }
  return delimiter
}

/**
 * Redacts one contiguous run of hunk body lines while preserving each line's diff prefix.
 *
 * On the common 1-to-1 path (same line count before and after `redactText`), prefixes reattach
 * directly with zero extra passes. When a multi-line PEM private key collapses several lines into
 * one `[REDACTED]` line, unique non-word control markers locate the exact surviving line indices
 * so every remaining line keeps its original `+`/`-`/` ` prefix.
 */
function redactHunkContentLines(hunkLines: readonly DiffContentLine[]): {
  readonly lines: string[]
  readonly maskedCount: number
} {
  if (hunkLines.length === 0) return { lines: [], maskedCount: 0 }

  const joined = hunkLines.map((line) => line.content).join("\n")
  const redacted = redactText(joined)
  if (redacted === joined) {
    return {
      lines: hunkLines.map((line) => `${line.prefix}${line.content}`),
      maskedCount: 0,
    }
  }

  const maskedCount = newlyMaskedSpanCount(joined, redacted)
  const redactedLines = redacted.split("\n")
  if (redactedLines.length === hunkLines.length) {
    return {
      lines: redactedLines.map((content, index) => `${hunkLines[index]!.prefix}${content}`),
      maskedCount,
    }
  }

  const open = uniqueDelimiter(joined, MARKER_OPEN_CHAR)
  const close = uniqueDelimiter(joined, MARKER_CLOSE_CHAR)
  const tagged = hunkLines.map((line, index) => `${open}${index}${close}${line.content}`).join("\n")
  const taggedRedacted = redactText(tagged)
  const leadingMarker = new RegExp(`^${open}(\\d+)${close}`)
  const inlineMarker = new RegExp(`${open}\\d+${close}`, "g")

  const restored = taggedRedacted.split("\n").map((line) => {
    const match = leadingMarker.exec(line)
    if (!match) return line.replace(inlineMarker, "")
    const index = Number(match[1])
    const prefix = hunkLines[index]?.prefix ?? " "
    const content = line.slice(match[0].length).replace(inlineMarker, "")
    return `${prefix}${content}`
  })

  return { lines: restored, maskedCount }
}

/** Masks secret-shaped spans in unified `git diff` output without altering diff structure. */
export function redactUnifiedDiff(rawDiff: string): RedactedDiffResult {
  if (rawDiff === "") return { diff: "", maskedCount: 0 }

  const rawLines = rawDiff.split("\n")
  const output: string[] = []
  let pendingHunkLines: DiffContentLine[] = []
  let inHunk = false
  let maskedCount = 0

  const flushPending = (): void => {
    if (pendingHunkLines.length === 0) return
    const result = redactHunkContentLines(pendingHunkLines)
    output.push(...result.lines)
    maskedCount += result.maskedCount
    pendingHunkLines = []
  }

  for (const line of rawLines) {
    if (line.startsWith(FILE_HEADER_PREFIX)) {
      flushPending()
      inHunk = false
      output.push(line)
      continue
    }

    const hunkMatch = HUNK_HEADER_PATTERN.exec(line)
    if (hunkMatch) {
      flushPending()
      inHunk = true
      const rangeHeader = hunkMatch[1]!
      const trailingContext = hunkMatch[2] ?? ""
      if (trailingContext === "") {
        output.push(line)
      } else {
        const redactedContext = redactText(trailingContext)
        maskedCount += newlyMaskedSpanCount(trailingContext, redactedContext)
        output.push(`${rangeHeader}${redactedContext}`)
      }
      continue
    }

    if (inHunk && line.length > 0 && isDiffContentPrefix(line[0]!)) {
      pendingHunkLines.push({ prefix: line[0]!, content: line.slice(1) })
      continue
    }

    flushPending()
    output.push(line)
  }

  flushPending()
  return { diff: output.join("\n"), maskedCount }
}
