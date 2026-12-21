/**
 * The rules of the input specification of rattorney (`.specify/input.md`, SRQ-RAT-143), each
 * defined once. The engine runs them, so the command line, the MCP server and the OpenCode
 * plugin refuse a value alike; a value already stored is never checked again.
 */

/** A Markdown checkbox at the start of a line: `- [ ]` or `- [x]`. */
const CHECKBOX_LINE = /^[ \t]*- \[[ xX]\]/m

/**
 * Why the body of a task breaks its rule, or undefined when it keeps it (or is not given).
 *
 * A checkbox in the body is a check nobody can record with its evidence: the checks of a task
 * are its verification, given with `--verify`.
 */
export function brokenBodyRule(body: string | undefined): string | undefined {
  const match = body === undefined ? null : CHECKBOX_LINE.exec(body)
  if (!match) return undefined
  return (
    `The body of a task holds no Markdown checkbox, and this one does: "${match[0].trim()}". ` +
    'Give each check with `--verify "<check>"` (the tools: `verification`), so it is recorded with its evidence.'
  )
}
