import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/**
 * The exclude file of a repository.
 *
 * The paths that a worktree holds outside of git - the copied secrets, the linked
 * directories - are written into the exclude file of the repository, so that they never show
 * up as untracked files.
 */

/**
 * Write the paths into the exclude file of a repository.
 *
 * The answer is the paths that were not in the file yet. The file is created when it does not
 * exist, and a path that is already there is not written twice.
 */
export function appendExcludePaths(excludeFile: string, paths: readonly string[]): string[] {
  if (paths.length === 0) return []
  const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : ""
  const lines = existing.split("\n").map((line) => line.trim())
  const missing = paths.filter((path) => !lines.includes(path))
  if (missing.length === 0) return []
  const prefix = existing.length === 0 || existing.endsWith("\n") ? "" : "\n"
  writeFileSync(excludeFile, `${existing}${prefix}${missing.join("\n")}\n`, "utf8")
  return missing
}

/** The exclude file of a repository, created when it does not exist. */
export function ensureExcludeFile(excludeFile: string): string {
  if (!existsSync(excludeFile)) {
    mkdirSync(dirname(excludeFile), { recursive: true })
    writeFileSync(excludeFile, "", "utf8")
  }
  return excludeFile
}
