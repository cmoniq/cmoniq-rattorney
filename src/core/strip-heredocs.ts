/**
 * Strip closed heredoc bodies so multiline `<<'EOF'` payloads are judged by their command lines
 * alone rather than letting body lines (such as Python `>` comparisons) impersonate shell syntax.
 */

/** Whether a shell command contains command substitution (`...` or `$(...)`) outside single quotes. */
export function hasCommandSubstitution(command: string): boolean {
  const withoutSingleQuotes = command.replace(/'[^']*'/g, "''")
  return withoutSingleQuotes.includes("`") || withoutSingleQuotes.includes("$(")
}

/** The body of a heredoc; the shell expands it unless its delimiter was quoted. */
export interface HeredocBody {
  readonly quoted: boolean
  readonly text: string
}

interface PendingHeredoc {
  readonly delimiter: string
  readonly stripTabs: boolean
  readonly quoted: boolean
}

/** Extract heredoc openers on one shell command line outside single/double quotes. */
function extractLineHeredocs(line: string): { ok: true; specs: PendingHeredoc[] } | { ok: false } {
  const specs: PendingHeredoc[] = []
  let quote = ""
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        i++
        continue
      }
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "\\" && i + 1 < line.length) {
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (line.startsWith("<<<", i)) {
      // A here-string carries its text on the line itself.
      i += 2
      continue
    }
    if (ch === "<" && line[i + 1] === "<") {
      const rest = line.slice(i + 2)
      const match = rest.match(/^(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))/)
      if (!match) return { ok: false }
      specs.push({
        stripTabs: Boolean(match[1]),
        delimiter: match[2] ?? match[3] ?? match[4],
        quoted: Boolean(match[2] ?? match[3]),
      })
      i += 1 + match[0].length
    }
  }
  return { ok: true, specs }
}

/**
 * Strip closed heredoc bodies from a shell command, keeping only the command lines.
 * Unclosed heredocs fail closed; when `failOnUnquotedSubst` is true (default), command
 * substitutions inside unquoted heredoc bodies also fail closed.
 */
export function stripClosedHeredocs(
  command: string,
  options: { readonly failOnUnquotedSubst?: boolean } = {},
): { ok: true; headerOnly: string; bodies: readonly HeredocBody[] } | { ok: false } {
  if (!command.includes("<<")) return { ok: true, headerOnly: command, bodies: [] }
  const failOnUnquotedSubst = options.failOnUnquotedSubst ?? true
  const lines = command.split(/\r?\n/)
  const kept: string[] = []
  const bodies: HeredocBody[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const extracted = extractLineHeredocs(line)
    if (!extracted.ok) return { ok: false }
    kept.push(line)
    i++
    for (const hd of extracted.specs) {
      let closed = false
      const body: string[] = []
      while (i < lines.length) {
        const bodyLine = lines[i]
        i++
        const candidate = hd.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine
        if (candidate === hd.delimiter) {
          closed = true
          break
        }
        if (failOnUnquotedSubst && !hd.quoted && hasCommandSubstitution(bodyLine)) return { ok: false }
        body.push(candidate)
      }
      if (!closed) return { ok: false }
      bodies.push({ quoted: hd.quoted, text: body.join("\n") })
    }
  }
  return { ok: true, headerOnly: kept.join("\n"), bodies }
}
