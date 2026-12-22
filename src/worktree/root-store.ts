import { existsSync } from "node:fs"
import { join } from "node:path"
import { REPO_WORKTREE_FILE } from "../charter/repo-config.js"
import { refusalMessage } from "../logging/refusal-message.js"
import { readWorktreeConfig } from "./worktree-config.js"

/**
 * Detection and guidance for a missing configured root package store (`node_modules`) in a
 * worktree (SRQ-RAT-151, SRQ-HRN-059, SRQ-RAT-168).
 *
 * Every path comes from `.rattorney/worktree.json` in the repository itself: when a repository
 * lists `node_modules` in `copy_dirs`, both worktree bootstrap and landing preflight refuse
 * loudly with the missing path and `npm ci` way out instead of letting later commands crash
 * with a raw `ERR_MODULE_NOT_FOUND`.
 */

/** Canonical root package store directory name. */
export const ROOT_NODE_MODULES_DIR = "node_modules"

/** Normalize a relative directory entry from `copy_dirs` for root-store comparison. */
function normalizeDirEntry(entry: string): string {
  return entry.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

/** Whether a `copy_dirs` entry names the repository root `node_modules` store. */
export function isRootNodeModulesEntry(entry: string): boolean {
  return normalizeDirEntry(entry) === ROOT_NODE_MODULES_DIR
}

/** Format a refusal with verdict, missing path, and actionable `npm ci` / bootstrap way out. */
export function formatMissingRootStoreRefusal(params: {
  readonly primaryRoot: string
  readonly targetRoot: string
  readonly missingInPrimary: boolean
  readonly context: "bootstrap" | "land"
}): string {
  const primaryStore = join(params.primaryRoot, ROOT_NODE_MODULES_DIR)
  const targetStore = join(params.targetRoot, ROOT_NODE_MODULES_DIR)
  if (params.context === "bootstrap") {
    return refusalMessage({
      verdict: `REFUSED: worktree bootstrap cannot copy the configured root store "${ROOT_NODE_MODULES_DIR}".`,
      cause: `The configured copy_dirs entry "${ROOT_NODE_MODULES_DIR}" is missing in the primary checkout at ${primaryStore}.`,
      wayOut: [
        "The way out: install dependencies in the primary checkout, then bootstrap the worktree again:",
        `  cd ${params.primaryRoot} && npm ci`,
        `  rattorney worktree bootstrap ${params.targetRoot}`,
      ].join("\n"),
    })
  }
  if (params.missingInPrimary) {
    return [
      `the worktree is missing the root store "${ROOT_NODE_MODULES_DIR}" configured in ${REPO_WORKTREE_FILE} (missing at ${targetStore} and in the primary checkout at ${primaryStore})`,
      "The way out: install dependencies in the primary checkout, bootstrap the worktree, and land again:",
      `  cd ${params.primaryRoot} && npm ci`,
      `  rattorney worktree bootstrap ${params.targetRoot}`,
      "  rattorney land",
    ].join("\n")
  }
  return [
    `the worktree is missing the root store "${ROOT_NODE_MODULES_DIR}" configured in ${REPO_WORKTREE_FILE} (missing at ${targetStore})`,
    "The way out: bootstrap the worktree from the primary checkout and land again:",
    `  rattorney worktree bootstrap ${params.targetRoot}`,
    "  rattorney land",
  ].join("\n")
}

/**
 * Check whether a linked worktree lacks the root `node_modules` store configured in
 * `.rattorney/worktree.json`.
 *
 * Returns a landing preflight problem string (with missing path and way out) when absent, or
 * `undefined` when the repository does not configure root `node_modules` or the store exists.
 */
export function checkWorktreeRootStore(params: {
  readonly primaryRoot: string
  readonly worktreeRoot: string
}): string | undefined {
  let config
  try {
    config = readWorktreeConfig(params.primaryRoot)
  } catch {
    return undefined
  }
  if (!config.copyDirs.some(isRootNodeModulesEntry)) return undefined
  if (existsSync(join(params.worktreeRoot, ROOT_NODE_MODULES_DIR))) return undefined
  const missingInPrimary = !existsSync(join(params.primaryRoot, ROOT_NODE_MODULES_DIR))
  return formatMissingRootStoreRefusal({
    primaryRoot: params.primaryRoot,
    targetRoot: params.worktreeRoot,
    missingInPrimary,
    context: "land",
  })
}
