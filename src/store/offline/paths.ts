import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { xdgCacheHome } from "@cmoniq/cmoniq-config"
import { gitEnvironment } from "../../core/git-environment.js"
import { pruneEmptyTree } from "./files.js"

/** The name of the cache directory under the cache home. */
const CACHE_DIR_NAME = "rattorney"

/**
 * The root of the offline cache.
 *
 * The cache lives outside the repository (offline-mode.md D4): a worktree is disposable and
 * a clone carries no state of its own, so the cache must not travel with the tree.
 */
export function defaultCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.RATTORNEY_CACHE_DIR?.trim()
  if (explicit) return explicit
  return join(xdgCacheHome(env), CACHE_DIR_NAME)
}

/**
 * A short, stable fingerprint of a name.
 *
 * The cache directories are named after the scope they belong to (the service, the
 * checkout). The names themselves are paths and addresses, so the directory carries the
 * fingerprint instead of the name.
 */
export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16)
}

/** The directories of one cache: the shared snapshot, shared work-item outbox, and per-checkout outbox. */
export interface CacheLayout {
  /** The root of the cache. */
  root: string
  /** The snapshot of the service - shared by every checkout of that service. */
  snapshotDir: string
  /** The shared outbox for workstation-wide work items (tasks, incidents, memories). */
  sharedOutboxDir: string
  /** The outbox and the offline approvals of one checkout. */
  checkoutDir: string
  /** One directory per database of the checkout outbox (requests, approvals). */
  outboxDir: string
  /** The offline approval records (one file per repository). */
  approvalsDir: string
  /** The pending approval tokens (one file per repository). */
  pendingDir: string
}

/** Canonicalize a filesystem path so symlinked aliases map to the same checkout key. */
export function canonicalPath(value: string): string {
  try {
    return realpathSync(value)
  } catch {
    return value
  }
}

/**
 * The identity of the checkout the session works in.
 *
 * The outbox belongs to the checkout and not to the directory a command happened to run in:
 * two directories of one worktree share one outbox, and two worktrees of one repository do
 * not - they are two sessions with two sets of writes. Git hook env vars are stripped and
 * the resolved git directory is canonicalized so this key always matches `gitDir(cwd)`.
 */
export function resolveCheckoutKey(cwd: string = process.cwd()): string {
  try {
    const dir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd,
      encoding: "utf8",
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    if (dir) return fingerprint(canonicalPath(dir))
  } catch {
    // A directory outside a repository has no git directory - the path itself is the scope.
  }
  return fingerprint(canonicalPath(cwd))
}

/**
 * List every checkout key present under `<root>/checkouts/`.
 *
 * Offline landing removes a worktree once its branch lands locally, leaving its queued
 * outbox entries under its checkout key. Listing all checkout keys lets `rattorney sync`
 * and conflict commands drain every checkout - including deleted worktrees.
 */
export function listCheckoutKeys(root: string): string[] {
  let entries
  try {
    entries = readdirSync(join(root, "checkouts"), { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

/**
 * Remove checkout cache directories under `<root>/checkouts/` whose directory tree holds
 * no files (for example empty `approvals/` and `pending/` folders left behind by deleted
 * ephemeral worktrees). Returns the number of checkout directories removed.
 */
export function pruneEmptyCheckoutDirs(root: string): number {
  let pruned = 0
  for (const key of listCheckoutKeys(root)) {
    if (pruneEmptyTree(join(root, "checkouts", key))) pruned += 1
  }
  return pruned
}

/** The directories of the cache of one checkout of one service.
 *
 * The snapshot is shared by every checkout of the service (D4): a session that starts
 * during an outage gets a new worktree and would otherwise see nothing. The outbox and the
 * offline approvals belong to the checkout alone - they carry the writes that this checkout
 * has not handed to the board yet.
 */
export function resolveLayout(options: {
  root: string
  serviceKey: string
  checkoutKey: string
}): CacheLayout {
  const snapshotDir = join(options.root, "snapshots", options.serviceKey)
  const checkoutDir = join(options.root, "checkouts", options.checkoutKey)
  return {
    root: options.root,
    snapshotDir,
    sharedOutboxDir: join(snapshotDir, "outbox"),
    checkoutDir,
    outboxDir: join(checkoutDir, "outbox"),
    approvalsDir: join(checkoutDir, "approvals"),
    pendingDir: join(checkoutDir, "pending"),
  }
}
