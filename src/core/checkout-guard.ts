/**
 * The checkout guard: what a write targeting the primary checkout of a repository deserves.
 *
 * The rule of the harness is that every session that changes files works in a worktree of its
 * own, because one checkout shares the git index, the bytes of the files and the one approval
 * token of the checkout. The main-branch guard asks a different question - whether the write
 * lands on `main` - and misses the session that works in the primary checkout on a branch of
 * its own: it is isolated in the branch, but not in the checkout.
 *
 * The rule is pure and lives here; the git plumbing that fills the facts and reads the switch
 * lives in `hooks/git.ts` and `adapters/primary-checkout-guard.ts`.
 */

import { basename, isAbsolute, relative, resolve } from "node:path"
import { commandScope, partsWithDirectory, shellWords } from "./command-scope.js"
import type { GuardAction, GuardMode, WorktreeFacts } from "./main-guard.js"
import { extractWrittenPaths, FILE_WRITE_TOOLS, SHELL_TOOLS, shellCommandOf } from "./write-detect.js"
import {
  commandWrites,
  hasCommandSubstitution,
  isRattorneySelfCommand,
  redirectsToFile,
  stripClosedHeredocs,
} from "./write-detect-commands.js"

/** The modes of the checkout guard; they are the modes of the main guard. */
export type CheckoutGuardMode = GuardMode

/** The mode in force when nothing says otherwise and no worktree discipline is declared. */
export const DEFAULT_CHECKOUT_GUARD_MODE: CheckoutGuardMode = "warn"

/**
 * The mode in force, from the strongest source to the weakest.
 *
 * Precedence: environment variable > per-checkout file in `.git/` > repository git config >
 * `block` when `.rattorney/worktree.json` declares worktree discipline > explicit fallback >
 * default (`warn`).
 */
export function resolveCheckoutGuardMode(sources: {
  env?: string | undefined
  perCheckout?: string | undefined
  config?: string | undefined
  worktreeDeclared?: boolean | undefined
  fallback?: CheckoutGuardMode | undefined
}): CheckoutGuardMode {
  const parse = (value: string | undefined): CheckoutGuardMode | undefined => {
    const normalized = (value ?? "").trim().toLowerCase()
    if (normalized === "off" || normalized === "warn" || normalized === "block") return normalized
    return undefined
  }
  return (
    parse(sources.env) ??
    parse(sources.perCheckout) ??
    parse(sources.config) ??
    (sources.worktreeDeclared ? "block" : undefined) ??
    sources.fallback ??
    DEFAULT_CHECKOUT_GUARD_MODE
  )
}

/** The verdict of the checkout guard for one write. */
export interface CheckoutGuardVerdict {
  action: GuardAction
  /** The text of the notice (warn) or of the refusal (block). */
  reason?: string
}

/** Optional context for a sharper primary-checkout refusal or warning message. */
export interface CheckoutGuardOptions {
  /** Existing linked worktree path owned by the current session, if known. */
  readonly sessionWorktree?: string | undefined
}

/**
 * Decide what a write targeting the primary checkout deserves under the given mode.
 *
 * The checkout decides, not the branch: a session targeting the primary checkout shares the
 * index, the bytes and the approval token with every other session there, whatever branch it
 * is on. A linked worktree has an index and a token of its own, so writes inside it pass.
 */
export function checkoutGuardVerdict(
  facts: WorktreeFacts,
  mode: CheckoutGuardMode,
  options?: CheckoutGuardOptions,
): CheckoutGuardVerdict {
  if (mode === "off") return { action: "allow" }
  if (!facts.isPrimaryCheckout) return { action: "allow" }
  const whereToWork = options?.sessionWorktree
    ? `Work in your session worktree: ${options.sessionWorktree}.`
    : "Create a session worktree first (`create_session_worktree`, or `rattorney worktree create <branch>`)."
  const shared =
    "This write targets the primary checkout of the repository. Every session in this " +
    "checkout shares the git index, the bytes of the files and the one approval token of the " +
    "checkout, so a second session here interferes with the first. " +
    whereToWork +
    " The landing of a finished branch (`rattorney land --request <request-id>`) stays allowed."
  if (mode === "block") {
    return {
      action: "block",
      reason:
        shared +
        " The guard of the request contract refuses the write; lift the guard for this " +
        "session (RATTORNEY_GUARD_CHECKOUT=off) if the write belongs here.",
    }
  }
  return { action: "warn", reason: shared }
}

/** Whether `targetPath` lies at or beneath `root`. */
export function isInsideDir(targetPath: string, root: string): boolean {
  const absRoot = resolve(root)
  const absTarget = isAbsolute(targetPath) ? resolve(targetPath) : resolve(absRoot, targetPath)
  const rel = relative(absRoot, absTarget)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** Whether `targetPath` lies inside any of `dirs` (resolved relative to `root`). */
export function isInsideAnyDir(targetPath: string, root: string, dirs: readonly string[]): boolean {
  if (dirs.length === 0) return false
  const absRoot = resolve(root)
  const absTarget = isAbsolute(targetPath) ? resolve(targetPath) : resolve(absRoot, targetPath)
  return dirs.some((dir) => {
    const trimmed = dir.trim()
    if (!trimmed) return false
    return isInsideDir(absTarget, resolve(absRoot, trimmed))
  })
}

/** Inputs for checking whether a detected write targets a repository's primary checkout. */
export interface PrimaryCheckoutTargetInput {
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly cwd: string
  readonly primaryRoot: string
  readonly linkDirs: readonly string[]
  readonly safeCommands?: readonly string[]
  readonly rawWrittenPaths: readonly string[]
  /** Optional predicate returning true when `absPath` belongs to an independent git repo nested below `primaryRoot`. */
  readonly isNestedGitRepo?: (absPath: string, primaryRoot: string) => boolean
}

function hitsPrimary(
  absPath: string,
  primaryRoot: string,
  linkDirs: readonly string[],
  isNestedGitRepo?: (absPath: string, primaryRoot: string) => boolean,
): boolean {
  return (
    isInsideDir(absPath, primaryRoot) &&
    !isInsideAnyDir(absPath, primaryRoot, linkDirs) &&
    !(isNestedGitRepo?.(absPath, primaryRoot) ?? false)
  )
}

function isCheckoutSafePart(partText: string, safeCommands: readonly string[]): boolean {
  if (isRattorneySelfCommand(partText)) return true
  if (hasCommandSubstitution(partText) || redirectsToFile(partText)) return false
  const name = commandScope(shellWords(partText)).name
  if (!name) return false
  if (name === "rattorney") return true
  if (safeCommands.length === 0) return false
  const base = basename(name)
  return safeCommands.includes(name) || safeCommands.includes(base)
}

/**
 * Whether a detected write targets `primaryRoot` outside any exempt `linkDirs` or `safeCommands`.
 *
 * Handles both explicit file targets (including cross-checkout absolute paths) and mutating
 * shell commands whose written file paths cannot be extracted statically.
 */
export function targetsPrimaryCheckout(params: PrimaryCheckoutTargetInput): boolean {
  const { tool, input, cwd, primaryRoot, linkDirs, rawWrittenPaths, isNestedGitRepo } = params
  const safeCommands = params.safeCommands ?? []
  for (const raw of rawWrittenPaths) {
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw)
    if (hitsPrimary(abs, primaryRoot, linkDirs, isNestedGitRepo)) return true
  }

  const normalized = tool.trim().toLowerCase()
  if (SHELL_TOOLS.has(normalized)) {
    const rawCommand = shellCommandOf(input)
    if (!rawCommand.trim()) return false
    const stripped = stripClosedHeredocs(rawCommand, { failOnUnquotedSubst: true })
    const command = stripped.ok ? stripped.headerOnly : rawCommand
    for (const part of partsWithDirectory(command, cwd)) {
      if (isCheckoutSafePart(part.text, safeCommands) || !commandWrites(part.text)) continue
      const partPaths = extractWrittenPaths("shell", { command: part.text }, part.dir)
      if (partPaths.length > 0) {
        for (const p of partPaths) {
          const abs = isAbsolute(p) ? resolve(p) : resolve(part.dir ?? cwd, p)
          if (hitsPrimary(abs, primaryRoot, linkDirs, isNestedGitRepo)) return true
        }
        continue
      }
      const effectiveDir = part.dir ?? cwd
      if (hitsPrimary(effectiveDir, primaryRoot, linkDirs, isNestedGitRepo)) return true
    }
    return false
  }

  // File-write tool without an extractable path argument (for example `apply_patch`): judge
  // by the session directory. Non-filesystem MCP/UI tools (such as `update_task`, `create_task`,
  // or `update_steps`) carry no file path and do not modify the checkout.
  if (rawWrittenPaths.length === 0 && FILE_WRITE_TOOLS.has(normalized)) {
    return hitsPrimary(cwd, primaryRoot, linkDirs, isNestedGitRepo)
  }
  return false
}
