import { closeSync, openSync, statSync, unlinkSync, writeSync } from "node:fs"
import { join } from "node:path"
import { gitCommonDir } from "../hooks/git-checkout.js"
import { git } from "../hooks/git-commands.js"
import { listWorktrees } from "../worktree/list-worktrees.js"
import { isAncestorOfRef } from "../worktree/worktree-safety.js"
import { guardedFastForward } from "./guarded-fast-forward.js"
import { realignPrimaryCheckout } from "./realign.js"

/**
 * Synchronize the local base branch and primary checkout after a confirmed remote push
 * (SRQ-RAT-161, SRQ-RAT-163, SRQ-RAT-164).
 *
 * Updates are serialized across concurrent landings via an advisory lock in the shared git
 * common directory. If the primary checkout cannot fast-forward because local `base` holds
 * commits that are already equivalent upstream, lossless realignment runs automatically (with
 * a backup ref and byte-identical preservation of uncommitted files). Any remaining failure is
 * returned explicitly instead of silently ignored.
 */

/** Name of the advisory lock file inside git common dir serializing primary checkout updates. */
const PRIMARY_SYNC_LOCK_FILE = "rattorney-primary-sync.lock"
/** Age after which an abandoned sync lock file is reclaimed. */
const PRIMARY_SYNC_STALE_MS = 60_000
/** Maximum time to wait for a concurrent landing's primary sync to finish. */
const PRIMARY_SYNC_WAIT_MS = 10_000
/** Polling interval while waiting for the primary sync lock. */
const PRIMARY_SYNC_POLL_MS = 50
/** Retries for transient external git `index.lock` contention during fast-forward. */
const INDEX_LOCK_RETRIES = 3
/** Delay between transient `index.lock` retries. */
const INDEX_LOCK_RETRY_MS = 100

/** Inputs for synchronizing the local base branch after an online push. */
export interface SyncPrimaryCheckoutOptions {
  /** Any checkout path inside the repository (usually the landing worktree). */
  readonly repoRoot: string
  /** The local base branch name (for example `main`). */
  readonly base: string
  /** The remote name that was pushed to (for example `origin`). */
  readonly remote: string
  /** The commit SHA that was confirmed on `remote/base`. */
  readonly tip: string
  /** Optional lock wait budget override (primarily for tests). */
  readonly lockWaitMs?: number
}

/** Outcome of synchronizing the local base branch after an online push. */
export interface PrimarySyncResult {
  /** Whether local `base` now contains `tip` (fast-forwarded, already ahead, or realigned). */
  readonly ok: boolean
  /** How local `base` was reconciled. */
  readonly action: "fast-forwarded" | "already-up-to-date" | "realigned" | "failed"
  /** Backup ref created when automatic lossless realignment ran, empty otherwise. */
  readonly backupRef: string
  /** Detailed warning when the primary checkout could not be synchronized, empty on success. */
  readonly warning: string
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms)
}

/** Acquire the shared primary-sync lock with bounded waiting and stale-lock cleanup. */
function acquirePrimarySyncLock(
  repoRoot: string,
  waitMs: number,
): { readonly release: () => void } | { readonly error: string } {
  let lockPath = ""
  try {
    lockPath = join(gitCommonDir(repoRoot), PRIMARY_SYNC_LOCK_FILE)
  } catch (cause) {
    return { error: `could not locate git common dir for primary sync lock: ${(cause as Error).message}` }
  }
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 0, "utf8")
      } finally {
        closeSync(fd)
      }
      let released = false
      return {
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
        return { error: `could not acquire primary sync lock ${lockPath}: ${(err as Error).message}` }
      }
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs
        if (ageMs >= PRIMARY_SYNC_STALE_MS) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) {
        return {
          error: `another process held the primary checkout sync lock (${lockPath}) for ${waitMs}ms`,
        }
      }
      sleepSync(PRIMARY_SYNC_POLL_MS)
    }
  }
}

function isIndexLockError(problems: readonly string[]): boolean {
  return problems.some((line) => /index\.lock/i.test(line))
}

/** Synchronize the local base branch (and primary checkout) to the confirmed remote landing. */
export function syncPrimaryCheckout(options: SyncPrimaryCheckoutOptions): PrimarySyncResult {
  const waitMs = options.lockWaitMs ?? PRIMARY_SYNC_WAIT_MS
  const lock = acquirePrimarySyncLock(options.repoRoot, waitMs)
  if ("error" in lock) {
    return { ok: false, action: "failed", backupRef: "", warning: lock.error }
  }
  try {
    return syncLocked(options)
  } finally {
    lock.release()
  }
}

function syncLocked(options: SyncPrimaryCheckoutOptions): PrimarySyncResult {
  const baseRef = `refs/heads/${options.base}`
  const upstream = `${options.remote}/${options.base}`

  if (isAncestorOfRef(options.repoRoot, options.tip, baseRef)) {
    return { ok: true, action: "already-up-to-date", backupRef: "", warning: "" }
  }

  const checkout = listWorktrees(options.repoRoot).find((entry) => entry.branch === options.base)
  if (!checkout) {
    return syncUncheckedOutBase(options.repoRoot, options.base, baseRef, options.tip, upstream)
  }

  let guarded = guardedFastForward({
    repoRoot: options.repoRoot,
    checkoutPath: checkout.path,
    base: options.base,
    tip: options.tip,
  })
  for (let retry = 1; !guarded.ok && isIndexLockError(guarded.problems) && retry <= INDEX_LOCK_RETRIES; retry++) {
    sleepSync(INDEX_LOCK_RETRY_MS)
    if (isAncestorOfRef(options.repoRoot, options.tip, baseRef)) {
      return { ok: true, action: "already-up-to-date", backupRef: "", warning: "" }
    }
    guarded = guardedFastForward({
      repoRoot: options.repoRoot,
      checkoutPath: checkout.path,
      base: options.base,
      tip: options.tip,
    })
  }
  if (guarded.ok) {
    return { ok: true, action: "fast-forwarded", backupRef: "", warning: "" }
  }

  // Never override overlapping uncommitted files or corrupted working-tree state (SRQ-RAT-163).
  if (guarded.overlapping.length > 0 || guarded.changed.length > 0) {
    return { ok: false, action: "failed", backupRef: "", warning: guarded.problems.join("\n") }
  }

  // If local `base` diverged from `upstream`, try safe lossless realignment (SRQ-RAT-164):
  // git must prove every local commit has an equivalent upstream commit, nothing is staged,
  // no operation is running, a backup ref is written, and uncommitted files stay byte-identical.
  if (!isAncestorOfRef(options.repoRoot, baseRef, upstream)) {
    const realigned = realignPrimaryCheckout({
      checkoutPath: checkout.path,
      base: options.base,
      upstream,
      apply: true,
    })
    if (realigned.ok) {
      return { ok: true, action: "realigned", backupRef: realigned.backupRef, warning: "" }
    }
    const detail = [
      guarded.problems.join("\n"),
      "Automatic lossless realignment was refused:",
      ...realigned.problems.map((line) => `  ${line}`),
    ]
      .filter((line) => line.trim() !== "")
      .join("\n")
    return { ok: false, action: "failed", backupRef: "", warning: detail }
  }

  return { ok: false, action: "failed", backupRef: "", warning: guarded.problems.join("\n") }
}

function syncUncheckedOutBase(
  repoRoot: string,
  base: string,
  baseRef: string,
  tip: string,
  upstream: string,
): PrimarySyncResult {
  try {
    const old = git(repoRoot, ["rev-parse", "--verify", baseRef]).trim()
    if (!isAncestorOfRef(repoRoot, old, tip)) {
      return {
        ok: false,
        action: "failed",
        backupRef: "",
        warning: `the local ${base} (${old.slice(0, 9)}) diverged from ${upstream} and cannot be fast-forwarded`,
      }
    }
    git(repoRoot, ["update-ref", baseRef, tip, old])
    return { ok: true, action: "fast-forwarded", backupRef: "", warning: "" }
  } catch (cause) {
    return {
      ok: false,
      action: "failed",
      backupRef: "",
      warning: cause instanceof Error ? cause.message : String(cause),
    }
  }
}
