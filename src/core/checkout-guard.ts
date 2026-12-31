/**
 * The checkout guard: what a write or uncertain-effect command targeting the primary checkout of
 * a repository deserves.
 *
 * The rule of the harness is that every session that changes files works in a worktree of its
 * own, because one checkout shares the git index, the bytes of the files and the one approval
 * token of the checkout. Three shell command classes are enforced:
 * - Proven reads pass in the primary checkout.
 * - Known mutations (`"write"`) are refused as primary-checkout writes.
 * - Uncertain/opaque commands (`"uncertain"`) are refused as a distinct class, pointing to an
 *   isolated diagnostic path where one exists (never calling a worktree or post-run diff isolation).
 *
 * The rule is pure and lives here; the git plumbing that fills the facts and reads the switch
 * lives in `hooks/git.ts` and `adapters/primary-checkout-guard.ts`.
 */

import { isAbsolute, relative, resolve } from "node:path"
import {
  gitSubCommand,
  isShellTool,
  isWritingTool,
  shellCommandOf,
  shellWords,
  unwrapInvocation,
} from "@cmoniq/cmoniq-ide-adapter"
import { shellEffects, type CheckoutEffectClass, type PrimaryBranchSource } from "./checkout-effects.js"
import type { GuardAction, GuardMode, WorktreeFacts } from "./main-guard.js"
import { normalizeWindowsPath, resolveNormalizedPath } from "./normalize-windows-path.js"

/** The modes of the checkout guard; they are the modes of the main guard. */
export type CheckoutGuardMode = GuardMode

/** Non-read effect class refused or warned by the primary-checkout guard. */
export type PrimaryCheckoutEffectClass = CheckoutEffectClass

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

/** The verdict of the checkout guard for one tool call. */
export interface CheckoutGuardVerdict {
  action: GuardAction
  /** Distinct effect class when blocked or warned (`"write"` vs `"uncertain"`). */
  classification?: PrimaryCheckoutEffectClass
  /** The text of the notice (warn) or of the refusal (block). */
  reason?: string
}

/** Optional context for a sharper primary-checkout refusal or warning message. */
export interface CheckoutGuardOptions {
  /** Existing linked worktree path owned by the current session, if known. */
  readonly sessionWorktree?: string | undefined
  /** The write or uncertain command that the verdict is about, so the text can name it. */
  readonly write?: PrimaryCheckoutWrite | undefined
  /** Optional isolated diagnostic path (e.g. a read-only sandbox/container command) when one exists. */
  readonly isolatedDiagnosticPath?: string | undefined
}

/** The longest piece of a command a refusal quotes. */
const QUOTED_PART_LENGTH = 80

function effectiveClassification(write: PrimaryCheckoutWrite | undefined): PrimaryCheckoutEffectClass {
  if (write?.classification) return write.classification
  return write?.opaque ? "uncertain" : "write"
}

/** The sentence that names the part of a command that tripped the guard. */
function describeWrite(
  write: PrimaryCheckoutWrite | undefined,
  sessionWorktree: string | undefined,
  isolatedDiagnosticPath: string | undefined,
): string {
  if (!write?.part) return ""
  const line = write.part.replace(/\s+/g, " ")
  const quoted = line.length > QUOTED_PART_LENGTH ? `${line.slice(0, QUOTED_PART_LENGTH)}…` : line
  if (effectiveClassification(write) === "write") return ` The part that writes there: \`${quoted}\`.`
  const diagnosticHint = isolatedDiagnosticPath
    ? ` For read-only diagnostics, use the isolated diagnostic path: ${isolatedDiagnosticPath}; otherwise run it from another directory: \`cd ${sessionWorktree ?? "<your worktree>"} && …\`.`
    : ` If it only reads, use a proven read-only command or run it from another directory: \`cd ${sessionWorktree ?? "<your worktree>"} && …\`.`
  return ` The guard cannot see what \`${quoted}\` writes, and it runs in the primary checkout (uncertain effect).` + diagnosticHint
}

/** Whether the shell command part that tripped the primary-checkout guard runs `git reset`. */
function isGitResetPart(part: string | undefined): boolean {
  if (!part) return false
  const invocation = unwrapInvocation(shellWords(part))
  return invocation?.name === "git" && gitSubCommand(invocation.args).sub === "reset"
}

/**
 * Decide what a write or uncertain-effect command targeting the primary checkout deserves under
 * the given mode.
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
  const classification = effectiveClassification(options?.write)
  const whereToWork = options?.sessionWorktree
    ? `Work in your session worktree: ${options.sessionWorktree}.`
    : "Create a session worktree first (`create_session_worktree`, or `rattorney worktree create <branch>`)."
  const realignHint = isGitResetPart(options?.write?.part)
    ? " To realign the primary checkout's base branch, run `rattorney primary realign` (never `git reset`)."
    : ""
  const lead =
    classification === "uncertain"
      ? "This command has an uncertain effect and runs in the primary checkout of the repository. "
      : "This write targets the primary checkout of the repository. "
  const shared =
    lead +
    "Every session in this checkout shares the git index, the bytes of the files and the one " +
    "approval token of the checkout, so a second session here interferes with the first. " +
    whereToWork +
    " The landing of a finished branch (`rattorney land --request <request-id>`) stays allowed." +
    realignHint +
    describeWrite(options?.write, options?.sessionWorktree, options?.isolatedDiagnosticPath)
  if (mode === "block") {
    const tail =
      classification === "uncertain"
        ? " The guard of the request contract refuses commands with uncertain effect in the primary checkout; lift the guard for this session (RATTORNEY_GUARD_CHECKOUT=off) if the command belongs here."
        : " The guard of the request contract refuses the write; lift the guard for this session (RATTORNEY_GUARD_CHECKOUT=off) if the write belongs here."
    return { action: "block", classification, reason: shared + tail }
  }
  return { action: "warn", classification, reason: shared }
}

/** Whether `targetPath` lies at or beneath `root`. */
export function isInsideDir(targetPath: string, root: string): boolean {
  const absRoot = resolve(normalizeWindowsPath(root))
  const absTarget = resolveNormalizedPath(absRoot, targetPath)
  const rel = relative(absRoot, absTarget)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** Whether `targetPath` lies inside any of `dirs` (resolved relative to `root`). */
export function isInsideAnyDir(targetPath: string, root: string, dirs: readonly string[]): boolean {
  if (dirs.length === 0) return false
  const absRoot = resolve(normalizeWindowsPath(root))
  const absTarget = resolveNormalizedPath(absRoot, targetPath)
  return dirs.some((dir) => {
    const trimmed = dir.trim()
    if (!trimmed) return false
    return isInsideDir(absTarget, resolveNormalizedPath(absRoot, trimmed))
  })
}

/** Whether `targetPath` matches any exact path in `paths` (resolved relative to `root`). */
export function isExactAnyPath(targetPath: string, root: string, paths: readonly string[]): boolean {
  if (paths.length === 0) return false
  const absRoot = resolve(normalizeWindowsPath(root))
  const absTarget = resolveNormalizedPath(absRoot, targetPath)
  return paths.some((entry) => {
    const trimmed = entry.trim()
    if (!trimmed) return false
    return absTarget === resolveNormalizedPath(absRoot, trimmed)
  })
}

/** Inputs for checking whether a detected write targets a repository's primary checkout. */
export interface PrimaryCheckoutTargetInput {
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly cwd: string
  readonly primaryRoot: string
  readonly linkDirs: readonly string[]
  /** Exact file paths exempt from primary-checkout refusal (e.g. own worktree `index.lock`). */
  readonly exemptPaths?: readonly string[]
  readonly safeCommands?: readonly string[]
  /** Current branch of the primary checkout (e.g. `"main"`), or a lazy resolver, used for the pulling-`main` exception. */
  readonly primaryBranch?: PrimaryBranchSource | undefined
  readonly rawWrittenPaths: readonly string[]
  /** Optional predicate returning true when `absPath` belongs to an independent git repo nested below `primaryRoot`. */
  readonly isNestedGitRepo?: (absPath: string, primaryRoot: string) => boolean
}

function hitsPrimary(
  absPath: string,
  primaryRoot: string,
  linkDirs: readonly string[],
  exemptPaths: readonly string[],
  isNestedGitRepo?: (absPath: string, primaryRoot: string) => boolean,
): boolean {
  return (
    isInsideDir(absPath, primaryRoot) &&
    !isInsideAnyDir(absPath, primaryRoot, linkDirs) &&
    !isExactAnyPath(absPath, primaryRoot, exemptPaths) &&
    !(isNestedGitRepo?.(absPath, primaryRoot) ?? false)
  )
}

/** The write or uncertain-effect command that targets a primary checkout. */
export interface PrimaryCheckoutWrite {
  /** The part of a shell command that writes there; undefined for a file tool. */
  readonly part?: string
  /** Explicit 3-class effect kind (`"write"` vs `"uncertain"`). */
  readonly classification?: PrimaryCheckoutEffectClass
  /** Whether the check cannot see what the part writes (`classification === "uncertain"`). */
  readonly opaque: boolean
}

/**
 * The primary-checkout effect that targets `primaryRoot` outside any exempt `linkDirs`,
 * `exemptPaths`, or `safeCommands`.
 *
 * Known writes dominate uncertain effects when both appear in one shell command.
 */
export function findPrimaryCheckoutWrite(params: PrimaryCheckoutTargetInput): PrimaryCheckoutWrite | undefined {
  const { tool, input, cwd, primaryRoot, linkDirs, exemptPaths = [], rawWrittenPaths, isNestedGitRepo } = params
  const normalizedCwd = normalizeWindowsPath(cwd)
  const normalizedPrimary = normalizeWindowsPath(primaryRoot)
  const hits = (path: string) => hitsPrimary(path, normalizedPrimary, linkDirs, exemptPaths, isNestedGitRepo)
  if (isShellTool(tool)) {
    const hitting = shellEffects(shellCommandOf(input), normalizedCwd, params.safeCommands, {
      primaryBranch: params.primaryBranch,
    }).filter((candidate) => {
      const path = candidate.path ?? normalizedCwd
      return hits(path) || (candidate.beginning && isInsideDir(normalizedPrimary, path))
    })
    const effect = hitting.find((candidate) => candidate.classification === "write") ?? hitting[0]
    return effect && { part: effect.part, classification: effect.classification, opaque: effect.opaque }
  }
  if (rawWrittenPaths.some((raw) => hits(resolveNormalizedPath(normalizedCwd, raw)))) {
    return { classification: "write", opaque: false }
  }

  // File-write tool without an extractable path argument (for example `apply_patch`): judge
  // by the session directory. Non-filesystem MCP/UI tools (such as `update_task`, `create_task`,
  // or `update_steps`) carry no file path and do not modify the checkout.
  if (rawWrittenPaths.length === 0 && isWritingTool(tool) && hits(normalizedCwd)) {
    return { classification: "uncertain", opaque: true }
  }
  return undefined
}

/** Whether a detected write targets `primaryRoot`; {@link findPrimaryCheckoutWrite} names it. */
export function targetsPrimaryCheckout(params: PrimaryCheckoutTargetInput): boolean {
  return findPrimaryCheckoutWrite(params) !== undefined
}
