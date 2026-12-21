import { closeSync, openSync, statSync, unlinkSync, writeSync } from "node:fs"
import { join } from "node:path"
import { ensureDir } from "./files.js"

/** Age after which an unreleased sync lock file is treated as abandoned by a crashed process. */
const STALE_LOCK_MS = 60_000

/**
 * Acquire an advisory file lock for automatic offline-cache sync.
 *
 * Uses atomic `O_CREAT | O_EXCL` (`wx`) so two concurrent processes (for example, the
 * OpenCode server and a CLI hook) never replay the same outbox entries simultaneously.
 * Returns a release callback when acquired, or `undefined` if another active sync holds it.
 */
export function tryAcquireSyncLock(
  snapshotDir: string,
  now: () => Date = () => new Date(),
): (() => void) | undefined {
  ensureDir(snapshotDir)
  const lockPath = join(snapshotDir, ".sync.lock")
  const tryCreate = (): (() => void) | undefined => {
    const fd = openSync(lockPath, "wx", 0o600)
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, at: now().toISOString() }), 0, "utf8")
    } finally {
      closeSync(fd)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      try {
        unlinkSync(lockPath)
      } catch {
        // Already removed.
      }
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return tryCreate()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== "EEXIST") return undefined
      try {
        const ageMs = now().getTime() - statSync(lockPath).mtimeMs
        if (ageMs >= STALE_LOCK_MS) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      return undefined
    }
  }
  return undefined
}
