import type { CommitFormatConfig } from "./commit-msg-config.js"

/**
 * The fields of a structured commit header.
 *
 * The commit-msg gate validates a header, the landing reads one: it has to know which
 * project and which task a commit belongs to. Both read the grammar of the repository, so
 * the fields are parsed here, next to the gate that defines the same form.
 */
export interface HeaderFields {
  /** The area prefix of the commit, e.g. `%DOC`. */
  readonly prefix?: string
  /** The kind of the commit, e.g. `FEAT`. */
  readonly kind: string
  /** The project the commit names, e.g. `simon_ide`. */
  readonly project?: string
  /** The short task id the commit names, e.g. `t-3fa9c1`. */
  readonly task?: string
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Read the fields of a structured commit subject.
 *
 * Returns `undefined` when the subject carries no fields to read: a commit of a repository
 * that uses its own pattern has none, and a subject that is not a header of the configured
 * form has none either - the warning then stays quiet instead of guessing.
 */
export function parseHeaderFields(
  subject: string,
  config: CommitFormatConfig,
): HeaderFields | undefined {
  if (config.mode === "pattern") return undefined

  let rest = subject
  let prefix: string | undefined

  const percentPrefix = rest.match(
    new RegExp(`^(%[A-Za-z0-9_]+)${escapeRegExp(config.prefixSeparator)}`),
  )
  if (percentPrefix) {
    prefix = percentPrefix[1]
    rest = rest.slice(percentPrefix[0].length)
  } else {
    // The areas of the repository may name prefixes that do not start with a percent sign.
    for (const area of config.areas) {
      if (area.prefix.startsWith("%")) continue
      const full = `${area.prefix}${config.prefixSeparator}`
      if (rest.startsWith(full)) {
        prefix = area.prefix
        rest = rest.slice(full.length)
        break
      }
    }
  }

  const kindMatch = rest.match(/^\[([A-Za-z0-9_-]+)(!)?\]/)
  if (!kindMatch) return undefined
  const kind = kindMatch[1]
  rest = rest.slice(kindMatch[0].length)

  let project: string | undefined
  if (rest.startsWith(" <")) {
    const projectMatch = rest.match(/^ <([^>]*)>(.*)$/)
    if (!projectMatch) return undefined
    project = projectMatch[1].trim()
    rest = projectMatch[2]
  }

  if (rest.startsWith(" (")) {
    const requirementMatch = rest.match(/^ \(([^)]*)\)(.*)$/)
    if (!requirementMatch) return undefined
    rest = requirementMatch[2]
  }

  let task: string | undefined
  if (rest.startsWith(" {")) {
    const taskMatch = rest.match(/^ \{([^}]*)\}(.*)$/)
    if (!taskMatch) return undefined
    const candidate = taskMatch[1].trim()
    if (!new RegExp(`^(?:${config.taskIdPattern})$`).test(candidate)) return undefined
    task = candidate
    rest = taskMatch[2]
  }

  if (!rest.startsWith(": ")) return undefined

  return {
    ...(prefix ? { prefix } : {}),
    kind,
    ...(project ? { project } : {}),
    ...(task ? { task } : {}),
  }
}
