import { existsSync } from "node:fs"
import { join } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import { REPO_DOCUMENTATION_FILE } from "../charter/repo-config.js"

/**
 * The configuration of the missing-documentation warning (SRQ-RAT-165).
 *
 * A repository that uses the commit syntax says in its own configuration which kinds of
 * commit change the behaviour of the product, which prefix marks a commit as documentation,
 * and where the documentation of the repository lives. The warning of a landing reads this
 * file; the commit-msg gate reads the commit-format configuration, which describes the
 * syntax of every commit.
 */
export interface DocumentationConfig {
  /** The file the configuration was read from. */
  readonly source: string
  /** The kinds of commit that change the behaviour of the product. */
  readonly kinds: readonly string[]
  /** The prefix that marks a commit as documentation. */
  readonly prefix: string
  /** The paths the documentation of the repository lives in. */
  readonly paths: readonly string[]
}

export class DocumentationConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DocumentationConfigError"
  }
}

function readStringArray(raw: unknown, field: string, source: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && item.trim() !== "")) {
    throw new DocumentationConfigError(`"${field}" in ${source} must be an array of non-empty strings.`)
  }
  return raw as string[]
}

/** Read the documentation configuration of a repository, with the reasons a file is refused. */
export function parseDocumentationConfig(raw: unknown, source: string): DocumentationConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DocumentationConfigError(`"${source}" must be a JSON object.`)
  }
  const obj = raw as Record<string, unknown>

  const kinds = readStringArray(obj.kinds, "kinds", source)
  if (!kinds || kinds.length === 0) {
    throw new DocumentationConfigError(
      `"${source}" needs "kinds": the kinds of commit that change the behaviour of the product.`,
    )
  }

  const prefix = typeof obj.prefix === "string" ? obj.prefix.trim() : ""
  if (!prefix) {
    throw new DocumentationConfigError(
      `"${source}" needs "prefix": the prefix that marks a commit as documentation.`,
    )
  }

  const paths = readStringArray(obj.paths, "paths", source)
  if (!paths || paths.length === 0) {
    throw new DocumentationConfigError(
      `"${source}" needs "paths": the paths the documentation of the repository lives in.`,
    )
  }

  return { source, kinds, prefix, paths }
}

/**
 * Load the documentation configuration of a repository.
 *
 * Returns `undefined` when the repository declares none: a repository that does not use the
 * commit syntax has no documentation warning.
 */
export function loadDocumentationConfig(repoRoot: string): DocumentationConfig | undefined {
  const file = join(repoRoot, REPO_DOCUMENTATION_FILE)
  if (!existsSync(file)) return undefined
  let raw: unknown
  try {
    raw = readJsonConfig(file)
  } catch (err) {
    throw new DocumentationConfigError(
      `Could not parse ${file}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return parseDocumentationConfig(raw, file)
}
