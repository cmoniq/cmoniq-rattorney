import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

/** The mode of a directory of the cache: only the user may enter it. */
const DIR_MODE = 0o700
/** The mode of a file of the cache: only the user may read it. */
const FILE_MODE = 0o600

/** Create a directory of the cache with a mode that keeps it private. */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  chmodSync(dir, DIR_MODE)
}

/**
 * Write a file atomically: a reader sees either the old content or the new one.
 *
 * The outbox is the durable half of the cache - a write that is cut in half loses the
 * record of the work - so the content lands in a temporary file that is renamed over the
 * target.
 */
export function writeJsonAtomic(file: string, value: unknown): void {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: FILE_MODE })
  renameSync(tmp, file)
  chmodSync(file, FILE_MODE)
}

/**
 * Read a JSON file of the cache.
 *
 * A file that cannot be parsed is a file that cannot be trusted: the caller decides what
 * an unreadable cache means, so the parse error does not travel from here.
 */
export function readJson<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return undefined
  }
}

/** Remove a file of the cache; a file that is not there is not an error. */
export function removeFile(file: string): void {
  rmSync(file, { force: true })
}

/**
 * Remove empty directories from `startDir` upward, stopping before `stopAt`.
 *
 * Keeps ephemeral worktree cache folders from accumulating forever once their outbox is
 * drained, while never removing any directory that still holds files.
 */
export function pruneEmptyDirs(startDir: string, stopAt: string): void {
  const boundary = resolve(stopAt)
  let current = resolve(startDir)
  while (current !== boundary && current.startsWith(`${boundary}/`)) {
    try {
      rmdirSync(current)
    } catch {
      return
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

/**
 * Recursively remove empty subdirectories bottom-up and remove `dir` itself if no files
 * remain inside it. Never deletes files or symlinks.
 */
export function pruneEmptyTree(dir: string): boolean {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  let hasEntries = false
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const removed = pruneEmptyTree(join(dir, entry.name))
      if (!removed) hasEntries = true
    } else {
      hasEntries = true
    }
  }
  if (hasEntries) return false
  try {
    rmdirSync(dir)
    return true
  } catch {
    return false
  }
}
