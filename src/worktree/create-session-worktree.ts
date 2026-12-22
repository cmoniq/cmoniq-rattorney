import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { REPO_WORKTREE_FILE } from "../charter/repo-config.js"
import { git } from "../hooks/git-commands.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"
import { bootstrapWorktree } from "./bootstrap-worktree.js"
import { createWorktree, excludeWorktreesDir, WORKTREES_DIR } from "./create-worktree.js"
import { listWorktrees } from "./list-worktrees.js"
import {
  deleteStagedDirectory,
  pruneWorktreeAdmin,
  stageWorktreeForRemoval,
} from "./remove-worktree-atomically.js"
import { isHeadInBase, refExists } from "./worktree-safety.js"
import { recordWorktreeSession } from "./worktree-session.js"

/**
 * The worktree of a session, created by rattorney.
 *
 * The worktree of a session is a fact of the repository, not a duty of the IDE that happens
 * to run the session: two IDEs that create the worktree of the same session would create two
 * worktrees. Rattorney therefore owns the creation - the name, the branch, the path, the
 * bootstrap and the record of the session - and every IDE asks for it the same way.
 *
 * The repository decides whether the discipline holds at all: the marker is the configuration
 * of rattorney for the repository (`.rattorney/worktree.json`). A repository without the
 * marker is left alone.
 */

/** The marker of a repository that declares the discipline of the worktree. */
export const SESSION_WORKTREE_MARKER = REPO_WORKTREE_FILE

/** What the creation of the worktree of a session needs to know. */
export interface CreateSessionWorktreeOptions {
  /** The root of the repository the session works in. */
  readonly repoRoot: string
  /** The session the worktree belongs to. */
  readonly sessionId: string
  /** The revision the branch of the worktree starts at. The default is the head of the checkout. */
  readonly from?: string
}

/** The worktree of a session. */
export interface SessionWorktree {
  /** The directory of the worktree. */
  readonly path: string
  /** The branch of the worktree. */
  readonly branch: string
  /** The session that owns the worktree. */
  readonly session: string
  /** Whether the worktree was created by this call. */
  readonly created: boolean
  /** Whether the repository declares the discipline of the worktree. */
  readonly declared: boolean
  /** Why no worktree was created, when none was. */
  readonly reason?: string
}

/**
 * The slug of a session id: the id without its prefix (`ses_dd8e21a7...` -> `dd8e21a7...`).
 *
 * The slug is what the branch and the directory of the worktree carry.
 */
export function sessionSlug(sessionId: string): string {
  return sessionId.startsWith("ses_") ? sessionId.slice(4) : sessionId
}

/** The branch of the worktree of a session: `session/<slug>`. */
export function sessionBranch(sessionId: string): string {
  return `session/${sessionSlug(sessionId)}`
}

/**
 * The directory of the worktree of a session: inside `.worktrees/` under the primary checkout.
 *
 * Placing session worktrees inside `<repository>/.worktrees/<slug>` (excluded via
 * `.git/info/exclude`) keeps them inside every sandboxed IDE's workspace boundary.
 */
export function sessionWorktreePath(primaryRoot: string, sessionId: string): string {
  return join(primaryRoot, WORKTREES_DIR, sessionSlug(sessionId))
}

/** Whether the repository declares the discipline of the worktree. */
export function declaresWorktreeDiscipline(repoRoot: string): boolean {
  return existsSync(join(repoRoot, SESSION_WORKTREE_MARKER))
}

/** The exclude file of the worktree of a session. */
function excludeFileOf(path: string): string {
  return resolve(path, git(path, ["rev-parse", "--git-path", "info/exclude"]).trim())
}

/** Default remote base ref preferred when creating or recreating a session worktree. */
const DEFAULT_ORIGIN_MAIN_REF = "refs/remotes/origin/main"
const DEFAULT_ORIGIN_MAIN_NAME = "origin/main"

/** Whether a local branch already exists in the repository. */
function branchExists(repoRoot: string, branch: string): boolean {
  return refExists(repoRoot, `refs/heads/${branch}`)
}

/** Resolve the base revision for a new or recreated session worktree. */
function resolveSessionBase(primary: string, explicitFrom?: string): string | undefined {
  if (explicitFrom) return explicitFrom
  if (refExists(primary, DEFAULT_ORIGIN_MAIN_REF)) return DEFAULT_ORIGIN_MAIN_NAME
  return undefined
}

/** Read the commit SHA of a local branch, or empty string if unreadable. */
function branchHeadSha(repoRoot: string, branch: string): string {
  try {
    return git(repoRoot, ["rev-parse", `refs/heads/${branch}`]).trim()
  } catch {
    return ""
  }
}

/**
 * Create the worktree of a session.
 *
 * The call is idempotent: a healthy linked worktree is returned as it is. A partial or
 * prunable directory missing `.git` is recovered atomically, stale zero-commit session
 * branch refs are reset onto `origin/main` (when available) instead of reattaching stale
 * local-only commits, and unlanded session commits are preserved by reattaching the branch.
 */
export function createSessionWorktree(options: CreateSessionWorktreeOptions): SessionWorktree {
  const primary = primaryCheckoutOf(options.repoRoot) ?? options.repoRoot
  const branch = sessionBranch(options.sessionId)
  const path = sessionWorktreePath(primary, options.sessionId)

  if (!declaresWorktreeDiscipline(primary)) {
    return {
      path,
      branch,
      session: options.sessionId,
      created: false,
      declared: false,
      reason: `the repository ${primary} does not declare the discipline of the worktree (${SESSION_WORKTREE_MARKER})`,
    }
  }

  const worktrees = listWorktrees(primary)
  const resolvedPath = resolve(path)
  const registeredAtPath = worktrees.find((entry) => resolve(entry.path) === resolvedPath)
  const isHealthyAtPath =
    existsSync(path) &&
    existsSync(join(path, ".git")) &&
    registeredAtPath !== undefined &&
    !registeredAtPath.prunable

  if (isHealthyAtPath) {
    return {
      path,
      branch,
      session: options.sessionId,
      created: false,
      declared: true,
      reason: `the worktree ${path} of the session ${options.sessionId} exists already`,
    }
  }

  const attached = worktrees.find(
    (entry) =>
      entry.branch === branch &&
      !entry.prunable &&
      existsSync(entry.path) &&
      existsSync(join(entry.path, ".git")),
  )
  if (attached) {
    return {
      path: attached.path,
      branch,
      session: options.sessionId,
      created: false,
      declared: true,
      reason: `the branch ${branch} of the session ${options.sessionId} is already checked out at ${attached.path}`,
    }
  }

  // Recover a partial/corrupt directory at `path` (e.g. missing `.git`) before recreating.
  if (existsSync(path)) {
    const staged = stageWorktreeForRemoval(primary, path)
    pruneWorktreeAdmin(primary, path, staged)
    deleteStagedDirectory(staged)
  }

  // Prune any dead/prunable git worktree admin entries holding this session's path or branch.
  for (const entry of worktrees) {
    if (entry.primary) continue
    if (resolve(entry.path) === resolvedPath || entry.branch === branch) {
      pruneWorktreeAdmin(primary, entry.path)
    }
  }

  excludeWorktreesDir(primary)
  const baseFrom = resolveSessionBase(primary, options.from)
  let reattachBranch = false
  if (branchExists(primary, branch)) {
    const sha = branchHeadSha(primary, branch)
    if (sha !== "" && isHeadInBase(primary, sha)) {
      try {
        git(primary, ["update-ref", "-d", `refs/heads/${branch}`, sha])
      } catch {
        reattachBranch = true
      }
    } else {
      reattachBranch = true
    }
  }

  const worktree = reattachBranch
    ? (git(primary, ["worktree", "add", path, branch]), { path, branch })
    : createWorktree({ repoRoot: primary, branch, path, from: baseFrom })
  recordWorktreeSession(worktree.path, options.sessionId)
  bootstrapWorktree({
    primaryRoot: primary,
    targetRoot: worktree.path,
    branch: worktree.branch,
    excludeFile: excludeFileOf(worktree.path),
  })
  return {
    path: worktree.path,
    branch: worktree.branch,
    session: options.sessionId,
    created: true,
    declared: true,
  }
}
