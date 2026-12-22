import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { git } from "../hooks/git-commands.js"

/**
 * Detection of projects that carry a rizzdeck (`rizzdeck/rizzdeck.json`) whose source files
 * changed without updating `rizzdeck/`.
 *
 * Shared by pre-commit validation (`validate_request`) and post-landing checks (`rattorney land`)
 * so agents hear about untouched project rizzdecks both before committing and at landing —
 * including when a `%DOC` commit already satisfied the documentation warning.
 */

/** One project with a rizzdeck whose source files changed without updating `rizzdeck/`. */
export interface UntouchedRizzdeck {
  /** Repo-relative project root containing `rizzdeck/rizzdeck.json`, or `"."` for repo root. */
  readonly projectDir: string
  /** Repo-relative path to `rizzdeck/rizzdeck.json`. */
  readonly manifestPath: string
  /** True when the project commits compiled `skills/` or `rizzplay/` outputs alongside its deck. */
  readonly hasCommittedOutputs: boolean
  /** Sorted repo-relative non-test, non-doc files that triggered the check. */
  readonly changedFiles: readonly string[]
}

/** Normalize a repository-relative path to forward slashes without a leading `./`. */
function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "")
}

/**
 * Whether a changed path represents product/config/workflow code that could make a project's
 * rizzdeck outdated — excluding docs, requirements, tests, and rizzdeck outputs themselves.
 */
export function isRizzdeckRelevantSourcePath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath)
  if (!normalized) return false
  if (/(?:^|\/)(?:rizzdeck|skills|rizzplay)\//.test(normalized)) return false
  if (/^05_documentation\//.test(normalized) || /(?:^|\/)docs\//.test(normalized)) return false
  if (/(?:^|\/)(?:\.specify|\.reqcoon)\//.test(normalized)) return false
  if (/(?:^|\/)(?:test|tests|__tests__)\//.test(normalized)) return false
  if (/(?:^|\/)(?:test_[^/]+|[^/]+\.(?:test|spec)\.[^/]+)$/i.test(normalized)) return false
  if (/\.mdx?$/i.test(normalized)) return false
  if (/(?:^|\/)(?:package-lock\.json|\.gitignore|LICENSE(?:\.[^/]+)?)$/i.test(normalized)) return false
  return true
}

/**
 * Walk upward from a changed file to `repoRoot` looking for `rizzdeck/rizzdeck.json`.
 *
 * Returns the repo-relative directory (`"."` when at `repoRoot`), or `undefined` when the file
 * does not belong to any project with a rizzdeck.
 */
export function findOwningRizzdeckDir(repoRoot: string, relPath: string): string | undefined {
  const normalized = normalizeRelPath(relPath)
  if (!normalized) return undefined

  let current = dirname(normalized)
  if (current === ".") current = ""

  for (;;) {
    const candidate = current ? join(repoRoot, current, "rizzdeck", "rizzdeck.json") : join(repoRoot, "rizzdeck", "rizzdeck.json")
    if (existsSync(candidate)) {
      return current || "."
    }
    if (!current) return undefined
    const parent = dirname(current)
    current = parent === "." || parent === current ? "" : parent
  }
}

/** Whether `relPath` lies inside `<projectDir>/rizzdeck/`. */
export function pathTouchesRizzdeck(relPath: string, projectDir: string): boolean {
  const normalized = normalizeRelPath(relPath)
  const prefix = projectDir === "." ? "rizzdeck/" : `${projectDir}/rizzdeck/`
  return normalized.startsWith(prefix)
}

/**
 * Return every project with `rizzdeck/rizzdeck.json` whose relevant source files appear in
 * `candidatePaths` while none of `coveredPaths` touches that project's `rizzdeck/`.
 */
export function findUntouchedRizzdecks(
  repoRoot: string,
  candidatePaths: readonly string[],
  coveredPaths: readonly string[] = candidatePaths,
): UntouchedRizzdeck[] {
  const filesByProject = new Map<string, Set<string>>()

  for (const rawPath of candidatePaths) {
    const relPath = normalizeRelPath(rawPath)
    if (!isRizzdeckRelevantSourcePath(relPath)) continue
    const projectDir = findOwningRizzdeckDir(repoRoot, relPath)
    if (!projectDir) continue
    const files = filesByProject.get(projectDir) ?? new Set<string>()
    files.add(relPath)
    filesByProject.set(projectDir, files)
  }

  const untouched: UntouchedRizzdeck[] = []
  for (const projectDir of [...filesByProject.keys()].sort()) {
    const isCovered = coveredPaths.some((path) => pathTouchesRizzdeck(path, projectDir))
    if (isCovered) continue
    const absProject = projectDir === "." ? repoRoot : join(repoRoot, projectDir)
    const hasCommittedOutputs =
      existsSync(join(absProject, "skills")) || existsSync(join(absProject, "rizzplay"))
    const manifestPath =
      projectDir === "." ? "rizzdeck/rizzdeck.json" : `${projectDir}/rizzdeck/rizzdeck.json`
    untouched.push({
      projectDir,
      manifestPath,
      hasCommittedOutputs,
      changedFiles: [...filesByProject.get(projectDir)!].sort(),
    })
  }
  return untouched
}

/**
 * Best-effort list of paths already committed on the current branch relative to `origin/main`
 * (falling back to `main`). Returns empty on error or when no base ref exists.
 */
export function branchCommittedPaths(repoRoot: string): string[] {
  for (const baseRef of ["origin/main", "main"]) {
    try {
      git(repoRoot, ["rev-parse", "--verify", "--quiet", baseRef])
      const output = git(repoRoot, ["diff", "--name-only", `${baseRef}..HEAD`])
      return output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "")
    } catch {
      // Try next candidate base ref.
    }
  }
  return []
}

/** Human-readable compile hint for one untouched rizzdeck project. */
function compileHintOf(entry: UntouchedRizzdeck): string {
  if (!entry.hasCommittedOutputs) return ""
  const location = entry.projectDir === "." ? "the repository root" : entry.projectDir
  return ` and run \`rizzler compile\` in ${location}`
}

/**
 * Concise pre-commit note returned alongside `validate_request` approval when validated paths
 * change source files in a project whose `rizzdeck/` was not updated yet.
 */
export function formatValidationRizzdeckNote(untouched: readonly UntouchedRizzdeck[]): string {
  if (untouched.length === 0) return ""
  const items = untouched.map((entry) => {
    const label = entry.projectDir === "." ? "this repository" : entry.projectDir
    return `${label} (${entry.manifestPath}${compileHintOf(entry)})`
  })
  return (
    `Rizzdeck check: ${items.join(", ")} has a rizzdeck not updated on this branch. ` +
    `Check whether any slice or trigger is outdated or incomplete before committing; ` +
    `if nothing agent-facing changed, nothing is to be done.`
  )
}

/**
 * Non-blocking post-landing warning for projects with `rizzdeck/rizzdeck.json` whose behaviour
 * commits changed source files without touching `rizzdeck/`.
 */
export function formatLandingRizzdeckWarning(untouched: readonly UntouchedRizzdeck[]): string {
  if (untouched.length === 0) return ""
  return untouched
    .map((entry) => {
      const label = entry.projectDir === "." ? "this repository" : entry.projectDir
      return [
        `The landing changed files in ${label}, which carries a rizzdeck (${entry.manifestPath}), and no commit updated its rizzdeck/.`,
        `Check whether any slice or trigger in ${entry.projectDir === "." ? "rizzdeck/" : `${entry.projectDir}/rizzdeck/`} is now outdated or incomplete. ` +
          `Only then update it${compileHintOf(entry)} and commit it (without the documentation prefix). ` +
          `Do not edit the rizzdeck only to answer this warning: when nothing agent-facing changed, nothing is to be done.`,
      ].join("\n")
    })
    .join("\n")
}
