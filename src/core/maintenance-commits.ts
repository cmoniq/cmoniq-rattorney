/**
 * Classification of project commits for opportunistic maintenance eligibility (SRQ-RAT-159).
 *
 * Maintenance passes are meant to catch real code, test, and runtime configuration drift.
 * Pure documentation, requirement-spec, changelog, visual-asset, and npm-manifest/lockfile
 * commits do not qualify a project for a new maintenance pass on their own.
 */

/** Commit-subject prefixes reserved for non-code documentation or requirement changes. */
export const NON_CODE_COMMIT_PREFIXES = ["%DOC ---", "%REQ ---"] as const

/** Lowercase file basenames treated as package metadata or prose rather than executable/test code. */
const NON_CODE_BASENAMES: ReadonlySet<string> = new Set([
  "changelog.md",
  "readme.md",
  "license",
  "llms.txt",
  "package.json",
  "package-lock.json",
])

/** Lowercase file extensions treated as documentation or static visual assets. */
const NON_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".ico",
])

/** Lowercase directory segments holding documentation, specs, assets, or compiled rizzplays. */
const NON_CODE_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  ".specify",
  ".reqcoon",
  "docs",
  "assets",
  "rizzplay",
])

/** Minimal commit shape inspected by maintenance eligibility filtering. */
export interface MaintenanceCommit {
  /** Single-line commit subject. */
  readonly subject: string
  /** Changed file paths relative to the project root. */
  readonly files: readonly string[]
}

/** Returns true when `relativePath` is documentation, visual asset, spec, or package metadata. */
export function isNonCodeMaintenancePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "").trim()
  if (normalized.length === 0) return true
  const segments = normalized.toLowerCase().split("/").filter(Boolean)
  if (segments.length === 0) return true
  const base = segments[segments.length - 1]!
  if (NON_CODE_BASENAMES.has(base)) return true
  for (let i = 0; i < segments.length - 1; i++) {
    if (NON_CODE_DIR_SEGMENTS.has(segments[i]!)) return true
  }
  const dot = base.lastIndexOf(".")
  if (dot !== -1 && NON_CODE_EXTENSIONS.has(base.slice(dot))) return true
  return false
}

/**
 * Returns true when a commit qualifies a project for opportunistic maintenance.
 *
 * A commit qualifies only when its header is not a pure `%DOC ---`/`%REQ ---` commit and at
 * least one changed path inside the project is code, a test, or runtime configuration.
 */
export function isMaintenanceRelevantCommit(commit: MaintenanceCommit): boolean {
  const subject = commit.subject.trimStart()
  if (NON_CODE_COMMIT_PREFIXES.some((prefix) => subject.startsWith(prefix))) return false
  if (commit.files.length === 0) return false
  return commit.files.some((path) => !isNonCodeMaintenancePath(path))
}
