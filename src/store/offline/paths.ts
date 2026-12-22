import { createHash } from "node:crypto"
import { readdirSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { xdgCacheHome } from "@cmoniq/cmoniq-config"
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

/** A short, stable fingerprint of a service address or path. */
export function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16)
}

/** The directories of one service's shared offline cache: snapshot + work-item outbox. */
export interface CacheLayout {
  /** The root of the cache. */
  root: string
  /** The snapshot of the service - shared by every checkout of that service. */
  snapshotDir: string
  /** The workstation-wide outbox for shared work items (tasks, incidents, memories). */
  outboxDir: string
}

/** Canonicalize a filesystem path so symlinked aliases map to one path. */
export function canonicalPath(value: string): string {
  try {
    return realpathSync(value)
  } catch {
    return value
  }
}

/** List any legacy checkout keys still present under `<root>/checkouts/`. */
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

/** Remove empty legacy checkout folders left behind under `<root>/checkouts/`. */
export function pruneEmptyCheckoutDirs(root: string): number {
  let pruned = 0
  for (const key of listCheckoutKeys(root)) {
    if (pruneEmptyTree(join(root, "checkouts", key))) pruned += 1
  }
  return pruned
}

/** Resolve the workstation-shared snapshot and outbox directories for one remote service. */
export function resolveLayout(options: { root: string; serviceKey: string }): CacheLayout {
  const snapshotDir = join(options.root, "snapshots", options.serviceKey)
  return {
    root: options.root,
    snapshotDir,
    outboxDir: join(snapshotDir, "outbox"),
  }
}
