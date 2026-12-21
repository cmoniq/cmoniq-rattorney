import type { CommitFormatConfig } from "./commit-msg-config.js"

/**
 * Commit-message header validation with pinpoint diagnostics (SRQ-RAT-149).
 *
 * Generalized from `commit_header.py` / `check_commit_msg.py`: supports both bring-your-own
 * regex patterns (`mode: "pattern"`) and declarative structured headers (`mode: "structured"`).
 */

export interface HeaderCheckResult {
  readonly ok: boolean
  readonly prefix?: string
  readonly reason?: string
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Whether the subject was composed by git itself (merge, revert, fixup/squash/amend). */
export function isComposedByGit(subject: string, config: CommitFormatConfig): boolean {
  return config.ignorePatterns.some((pattern) => new RegExp(pattern).test(subject))
}

/** Derive a human-readable expected header form from declarative config. */
export function expectedHeaderForm(config: CommitFormatConfig): string {
  if (config.expectedForm) return config.expectedForm
  if (config.mode === "pattern") return `Matches pattern: ${config.pattern}`
  const prefixPart = config.areas.length > 0 ? `[<prefix>${config.prefixSeparator}]` : ""
  const kindPart = config.allowBreaking ? "[<KIND>[!]]" : "[<KIND>]"
  const projectPart = config.requireProject ? " <project>" : "[ <project>]"
  const reqPart = config.requireRequirementId ? " (<REQ-IDs>)" : "[ (<REQ-IDs>)]"
  return `${prefixPart}${kindPart}${projectPart}${reqPart}[ {<short task id>}]: <summary>`
}

/** Derive one neutral example header from declarative config. */
export function exampleHeader(config: CommitFormatConfig): string {
  if (config.example) return config.example
  if (config.mode === "pattern") return `See pattern ${config.pattern}`
  const kind = config.kinds[0] ?? "FEAT"
  const project = config.projects[0] ?? "my-app"
  const projectPart = config.requireProject ? ` <${project}>` : ""
  const reqPart = config.requireRequirementId ? " (SRQ-APP-001)" : ""
  return `[${kind}]${projectPart}${reqPart}: describe the change`
}

/** Format a refusal message naming what failed, the expected form, an example, and optional docs. */
export function formatCommitMsgRefusal(
  subject: string,
  reason: string,
  config: CommitFormatConfig,
): string {
  const lines = [
    `REFUSED by rattorney commit-msg gate: ${reason}`,
    "",
    `  ${subject}`,
    "",
    "The header of the commit must follow:",
    "",
    `  ${expectedHeaderForm(config)}`,
    "",
    "for example:",
    "",
    `  ${exampleHeader(config)}`,
  ]
  if (config.docsReference) {
    lines.push("", `Rules reference: ${config.docsReference}`)
  }
  lines.push("")
  return lines.join("\n")
}

/** Extract a configured area prefix from the start of a commit subject in `pattern` mode. */
function extractConfiguredPrefix(subject: string, config: CommitFormatConfig): string | undefined {
  for (const area of config.areas) {
    if (subject.startsWith(`${area.prefix}${config.prefixSeparator}`)) {
      return area.prefix
    }
  }
  return undefined
}

/** Validate a commit subject in `structured` mode with pinpoint error messages. */
function checkStructuredHeader(subject: string, config: CommitFormatConfig): HeaderCheckResult {
  const allowedPrefixes = new Set(config.areas.map((area) => area.prefix))
  const allowedKinds = new Set(config.kinds)
  let rest = subject
  let prefix: string | undefined

  if (rest.startsWith("%")) {
    const sepEscaped = escapeRegExp(config.prefixSeparator)
    const match = rest.match(new RegExp(`^(%[A-Za-z0-9_]+)(${sepEscaped})?(.*)$`))
    if (!match) {
      return { ok: false, reason: "the prefix could not be parsed." }
    }
    const candidatePrefix = match[1]
    if (allowedPrefixes.size === 0 || !allowedPrefixes.has(candidatePrefix)) {
      const known = allowedPrefixes.size > 0 ? ` Allowed prefixes: ${[...allowedPrefixes].join(", ")}.` : ""
      return { ok: false, reason: `the prefix \`${candidatePrefix}\` is not a configured commit prefix.${known}` }
    }
    if (match[2] !== config.prefixSeparator) {
      return {
        ok: false,
        reason: `the prefix must be followed by the exact separator \`${config.prefixSeparator}\`.`,
      }
    }
    prefix = candidatePrefix
    rest = match[3]
  } else if (allowedPrefixes.size > 0) {
    // Support custom non-% prefixes (e.g. "DOC:" or "REQ") configured in `[[areas]]`.
    for (const candidate of allowedPrefixes) {
      if (candidate.startsWith("%")) continue
      const full = `${candidate}${config.prefixSeparator}`
      if (rest.startsWith(full)) {
        prefix = candidate
        rest = rest.slice(full.length)
        break
      }
    }
  }

  const kindMatch = rest.match(/^\[([A-Za-z0-9_-]+)(!)?\]/)
  if (!kindMatch) {
    const sample = config.kinds[0] ?? "FEAT"
    return { ok: false, reason: `the header does not begin with a kind in brackets, like \`[${sample}]\`.` }
  }
  const kind = kindMatch[1]
  const breaking = Boolean(kindMatch[2])
  if (allowedKinds.size > 0 && !allowedKinds.has(kind)) {
    return {
      ok: false,
      reason: `the kind \`${kind}\` is not allowed. Allowed kinds: ${config.kinds.join(", ")}.`,
    }
  }
  if (breaking && !config.allowBreaking) {
    return { ok: false, reason: "the breaking marker `!` is not enabled by this commit-format config." }
  }
  if (breaking && prefix && config.forbidBreakingWithPrefix) {
    return {
      ok: false,
      reason: "a commit with an area prefix cannot carry the breaking marker `!`.",
    }
  }
  rest = rest.slice(kindMatch[0].length)

  if (rest.startsWith(" <")) {
    const projMatch = rest.match(/^ <([^>]*)>(.*)$/)
    if (!projMatch || !projMatch[1].trim() || !/^[a-z0-9_-]+$/.test(projMatch[1])) {
      return { ok: false, reason: "the project must be a lowercase slug inside angle brackets, e.g. `<my-app>`." }
    }
    const project = projMatch[1]
    if (config.projects.length > 0 && !config.projects.includes(project)) {
      return {
        ok: false,
        reason: `the project <${project}> is not registered in ${config.source}. Registered projects: ${config.projects.join(", ")}.`,
      }
    }
    rest = projMatch[2]
  } else if (config.requireProject) {
    return { ok: false, reason: "the project is missing, or is not written in angle brackets." }
  }

  const reqTokenRe = new RegExp(`^(?:${config.requirementIdPattern})$`)
  if (rest.startsWith(" (")) {
    const reqMatch = rest.match(/^ \(([^)]*)\)(.*)$/)
    if (!reqMatch) {
      return { ok: false, reason: "the requirement list is missing its closing parenthesis." }
    }
    const ids = reqMatch[1].split(",").map((part) => part.trim())
    if (ids.length === 0 || !ids.every((id) => reqTokenRe.test(id))) {
      return {
        ok: false,
        reason: `every requirement id in parentheses must match \`${config.requirementIdPattern}\`.`,
      }
    }
    rest = reqMatch[2]
  } else if (config.requireRequirementId) {
    return {
      ok: false,
      reason: `the commit names no requirement: at least one requirement id matching \`${config.requirementIdPattern}\` is needed in parentheses.`,
    }
  }

  const taskTokenRe = new RegExp(`^(?:${config.taskIdPattern})$`)
  if (rest.startsWith(" {")) {
    const taskMatch = rest.match(/^ \{([^}]*)\}(.*)$/)
    if (!taskMatch || !taskTokenRe.test(taskMatch[1])) {
      return {
        ok: false,
        reason: `the task id in braces must match \`${config.taskIdPattern}\`.`,
      }
    }
    rest = taskMatch[2]
  }

  if (!rest.startsWith(": ") || !rest.slice(2).trim()) {
    return { ok: false, reason: "the header must end with `: <summary>`." }
  }

  return { ok: true, ...(prefix ? { prefix } : {}) }
}

/** Validate a commit subject line against a declarative `CommitFormatConfig`. */
export function checkCommitHeader(subject: string, config: CommitFormatConfig): HeaderCheckResult {
  if (config.mode === "pattern") {
    const re = new RegExp(config.pattern!)
    if (!re.test(subject)) {
      return { ok: false, reason: "the commit header does not match the configured pattern." }
    }
    const prefix = extractConfiguredPrefix(subject, config)
    return { ok: true, ...(prefix ? { prefix } : {}) }
  }
  return checkStructuredHeader(subject, config)
}
