import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

/** The mode of a directory of the cache: only the user may enter it. */
const DIR_MODE = 0o700
/** The mode of a file of the cache: only the user may read it. */
const FILE_MODE = 0o600
/** Fallback age before unparseable `.tmp-*` siblings are removed (5 minutes). */
const ORPHAN_TEMP_FALLBACK_AGE_MS = 5 * 60 * 1000

/** Create a directory of the cache with a mode that keeps it private. */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  chmodSync(dir, DIR_MODE)
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH"
  }
}

/**
 * Remove orphaned `<file>.tmp-<pid>-...` staging files left behind by dead writers.
 * Live PIDs are always spared so concurrent writers never collide.
 */
export function sweepOrphanTempFiles(
  file: string,
  options: { readonly nowMs?: number; readonly isAlive?: (pid: number) => boolean } = {},
): number {
  const dir = dirname(file)
  const prefix = `${basename(file)}.tmp-`
  const nowMs = options.nowMs ?? Date.now()
  const aliveCheck = options.isAlive ?? isProcessAlive
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue
    const suffix = name.slice(prefix.length)
    const pidMatch = /^(\d+)(?:-|$)/.exec(suffix)
    const target = join(dir, name)
    if (pidMatch) {
      const pid = Number.parseInt(pidMatch[1]!, 10)
      if (aliveCheck(pid)) continue
    } else {
      try {
        if (nowMs - statSync(target).mtimeMs < ORPHAN_TEMP_FALLBACK_AGE_MS) continue
      } catch {
        continue
      }
    }
    try {
      rmSync(target, { force: true })
      removed += 1
    } catch {
      // Best-effort orphan sweep must never break the main write.
    }
  }
  return removed
}

/**
 * Write a file atomically: a reader sees either the old content or the new one.
 *
 * The outbox is the durable half of the cache - a write that is cut in half loses the
 * record of the work - so the content lands in a temporary file that is renamed over the
 * target. Failed writes unlink their temp file, and dead-PID orphan siblings are swept.
 */
export function writeJsonAtomic(file: string, value: unknown): void {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: FILE_MODE })
    renameSync(tmp, file)
    chmodSync(file, FILE_MODE)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
  sweepOrphanTempFiles(file)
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
