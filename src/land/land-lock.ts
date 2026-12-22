import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"
import { gitCommonDir } from "../hooks/git-checkout.js"

/**
 * Repo-wide advisory lock serializing concurrent `rattorney land` runs across worktrees.
 *
 * Lives in `<git-common-dir>/rattorney-land.lock` so every linked worktree of a repository
 * shares one lock. Wraps fetch -> rebase -> ledger -> push -> primary sync -> in-lock `after`
 * hooks so two parallel sessions never race on `origin/main` or primary `main`; `after_unlocked`
 * hooks and remote CI pipeline waiting run after the lock is released.
 */

/** Lock file name inside the shared git common directory. */
export const LAND_LOCK_FILE = "rattorney-land.lock"
/** Default maximum wait for a concurrent landing to finish (2 minutes). */
export const DEFAULT_LAND_LOCK_WAIT_MS = 120_000
/** Age after which an unparseable or foreign-host lock file is reclaimed (5 minutes). */
export const DEFAULT_LAND_LOCK_STALE_MS = 300_000
/** Async polling interval while waiting for the lock (100 ms). */
export const DEFAULT_LAND_LOCK_POLL_MS = 100

/** Metadata recorded inside `rattorney-land.lock`. */
export interface LandLockHolder {
  readonly pid?: number
  readonly hostname?: string
  readonly branch?: string
  readonly base?: string
  readonly at?: string
}

/** Options for acquiring the repository-wide landing lock. */
export interface AcquireLandLockOptions {
  readonly repoRoot: string
  readonly branch: string
  readonly base: string
  readonly waitMs?: number
  readonly staleMs?: number
  readonly pollMs?: number
  /** Invoked once when contention is first observed. */
  readonly onWait?: (message: string) => void
}

/** Result of attempting to acquire `rattorney-land.lock`. */
export type LandLockAcquisition =
  | {
      readonly ok: true
      readonly lockPath: string
      readonly waitedMs: number
      readonly release: () => void
    }
  | {
      readonly ok: false
      readonly lockPath: string
      readonly waitedMs: number
      readonly holder?: LandLockHolder
      readonly message: string
    }

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

function readHolder(lockPath: string): LandLockHolder | undefined {
  try {
    const raw = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>
    return {
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
      ...(typeof raw.hostname === "string" ? { hostname: raw.hostname } : {}),
      ...(typeof raw.branch === "string" ? { branch: raw.branch } : {}),
      ...(typeof raw.base === "string" ? { base: raw.base } : {}),
      ...(typeof raw.at === "string" ? { at: raw.at } : {}),
    }
  } catch {
    return undefined
  }
}

function describeHolder(holder: LandLockHolder | undefined): string {
  const parts: string[] = []
  if (holder?.pid !== undefined) parts.push(`PID ${holder.pid}`)
  if (holder?.branch) parts.push(`branch ${holder.branch}`)
  return parts.length > 0 ? ` (${parts.join(", ")})` : ""
}

function isLockStale(lockPath: string, holder: LandLockHolder | undefined, staleMs: number): boolean {
  if (
    holder?.hostname === hostname() &&
    typeof holder.pid === "number" &&
    holder.pid > 0 &&
    !isPidAlive(holder.pid)
  ) {
    return true
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs >= staleMs
  } catch {
    return true
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Acquire `<git-common-dir>/rattorney-land.lock` with bounded async waiting and stale cleanup. */
export async function acquireLandLock(options: AcquireLandLockOptions): Promise<LandLockAcquisition> {
  let lockPath = ""
  try {
    lockPath = join(gitCommonDir(options.repoRoot), LAND_LOCK_FILE)
  } catch (cause) {
    return {
      ok: false,
      lockPath: "",
      waitedMs: 0,
      message: `could not locate git common dir for landing lock: ${(cause as Error).message}`,
    }
  }

  const waitMs = options.waitMs ?? DEFAULT_LAND_LOCK_WAIT_MS
  const staleMs = options.staleMs ?? DEFAULT_LAND_LOCK_STALE_MS
  const pollMs = options.pollMs ?? DEFAULT_LAND_LOCK_POLL_MS
  const startedAt = Date.now()
  const deadline = startedAt + waitMs
  let notifiedWait = false

  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600)
      const payload: LandLockHolder = {
        pid: process.pid,
        hostname: hostname(),
        branch: options.branch,
        base: options.base,
        at: new Date().toISOString(),
      }
      try {
        writeSync(fd, JSON.stringify(payload), 0, "utf8")
      } finally {
        closeSync(fd)
      }
      let released = false
      return {
        ok: true,
        lockPath,
        waitedMs: Date.now() - startedAt,
        release: () => {
          if (released) return
          released = true
          try {
            unlinkSync(lockPath)
          } catch {
            // Already removed.
          }
        },
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== "EEXIST") {
        return {
          ok: false,
          lockPath,
          waitedMs: Date.now() - startedAt,
          message: `could not acquire landing lock ${lockPath}: ${(err as Error).message}`,
        }
      }
      const holder = readHolder(lockPath)
      if (isLockStale(lockPath, holder, staleMs)) {
        try {
          unlinkSync(lockPath)
        } catch {
          // Another waiter reclaimed it first.
        }
        continue
      }
      if (!notifiedWait) {
        notifiedWait = true
        options.onWait?.(
          `Waiting for another landing on ${options.base}${describeHolder(holder)}...`,
        )
      }
      const now = Date.now()
      if (now >= deadline) {
        return {
          ok: false,
          lockPath,
          waitedMs: now - startedAt,
          ...(holder ? { holder } : {}),
          message: `another landing${describeHolder(holder)} held the repository landing lock (${lockPath}) for ${waitMs}ms`,
        }
      }
      await delay(Math.min(pollMs, Math.max(1, deadline - now)))
    }
  }
}
