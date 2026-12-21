/**
 * The `main`-branch write guard: what a write directly on `main` deserves.
 *
 * The rule is pure and lives here; the git plumbing that fills the facts lives in
 * `hooks/git.ts`. The two are kept apart because `hooks/git.ts` imports the engine,
 * and a core module that imported it back would close a cycle.
 */

/** The three modes of the guard. `off` is the shipped default: the guard is opt-in. */
export type GuardMode = "off" | "warn" | "block"

/** Every mode the guard understands. */
export const GUARD_MODES: readonly GuardMode[] = ["off", "warn", "block"] as const

/** What a write may deserve: allowed, allowed with a notice, or refused. */
export type GuardAction = "allow" | "warn" | "block"

/**
 * Facts about the checkout a session works in.
 *
 * `branch` is the answer of `git rev-parse --abbrev-ref HEAD`; a linked worktree of OpenCode
 * is a detached HEAD, so its branch is the literal `HEAD` and names no branch at all.
 */
export interface WorktreeFacts {
  /** Root of the checkout - the worktree root in a linked worktree. */
  repoRoot: string
  /** Common git directory - shared by every worktree of the repository. */
  repoCommon: string
  /**
   * Git directory of this checkout - the one key that is per checkout: `.git/` in the primary
   * checkout, `.git/worktrees/<name>/` in a linked worktree. The switch of the checkout guard
   * lives there.
   */
  gitDir: string
  /** Branch of the checkout; `HEAD` when the checkout is a detached worktree. */
  branch: string
  /** Whether the checkout is the primary one and not a linked worktree. */
  isPrimaryCheckout: boolean
}

/** Parse a mode; an unknown value yields `undefined` so that it is ignored, not a mode. */
export function parseGuardMode(value: string | undefined | null): GuardMode | undefined {
  const normalized = (value ?? "").trim().toLowerCase()
  return GUARD_MODES.find((mode) => mode === normalized)
}

/**
 * The mode in force, from the strongest source to the weakest.
 *
 * The environment variable wins over the git configuration, so a session can lift the guard
 * for intentional `main` maintenance without touching the configuration of the repository.
 * The local configuration wins over the global one, so a checkout can tighten the guard.
 */
export function resolveGuardMode(sources: {
  env?: string | undefined
  local?: string | undefined
  global?: string | undefined
}): GuardMode {
  return (
    parseGuardMode(sources.env) ?? parseGuardMode(sources.local) ?? parseGuardMode(sources.global) ?? "off"
  )
}

/**
 * Whether the facts describe a write directly on `main`.
 *
 * Only the primary checkout counts: a linked worktree on a branch of its own is already
 * isolated, and a detached worktree names no branch at all.
 */
export function isMainCheckout(facts: WorktreeFacts): boolean {
  return facts.isPrimaryCheckout && facts.branch === "main"
}

/** The verdict of the guard for one write. */
export interface GuardVerdict {
  action: GuardAction
  /** The text of the notice (warn) or of the refusal (block). */
  reason?: string
}

/** Decide what a write deserves under the given mode. */
export function guardVerdict(facts: WorktreeFacts, mode: GuardMode): GuardVerdict {
  if (mode === "off") return { action: "allow" }
  if (!isMainCheckout(facts)) return { action: "allow" }
  if (mode === "block") {
    return {
      action: "block",
      reason:
        "This write goes directly onto `main` in the primary checkout. The guard of the " +
        "request contract refuses it. Move the work to a branch of its own " +
        "(`rattorney worktree create <branch>`), or lift the guard for this session " +
        "(RATTORNEY_GUARD_MAIN=off).",
    }
  }
  return {
    action: "warn",
    reason:
      "This write goes directly onto `main` in the primary checkout. A worktree of its own " +
      "(`rattorney worktree create <branch>`) keeps the work isolated from the sessions that share this checkout.",
  }
}
