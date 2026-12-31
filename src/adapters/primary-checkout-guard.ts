/**
 * Adapter-layer evaluation of the primary-checkout write guard (SRQ-RAT-075).
 *
 * Bridges git worktree facts, `.rattorney/worktree.json` (`link_dirs` and worktree discipline),
 * and session worktree discovery with the pure verdict rules in `core/checkout-guard.ts`.
 */

import { existsSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import {
  checkoutGuardVerdict,
  findPrimaryCheckoutWrite,
  isInsideDir,
  type CheckoutGuardMode,
  type CheckoutGuardVerdict,
  type PrimaryCheckoutEffectClass,
} from "../core/checkout-guard.js"
import type { WorktreeFacts } from "../core/main-guard.js"
import { canonical } from "../hooks/git-commands.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"
import { declaresWorktreeDiscipline, sessionBranch } from "../worktree/create-session-worktree.js"
import { listWorktrees } from "../worktree/list-worktrees.js"
import { readWorktreeConfig } from "../worktree/worktree-config.js"
import { readWorktreeSession } from "../worktree/worktree-session.js"
import { recordHookGateEvent } from "../logging/gate-telemetry.js"

/** Inputs needed to evaluate the primary-checkout guard for one write tool call. */
export interface PrimaryCheckoutGuardContext {
  readonly sessionId: string
  readonly dir: string
  readonly facts: WorktreeFacts | undefined
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly rawWrittenPaths: readonly string[]
  readonly resolveFacts: (dir: string) => WorktreeFacts | undefined
  readonly checkoutGuardModeOf: (facts: WorktreeFacts | undefined, worktreeDeclared?: boolean) => CheckoutGuardMode
  readonly origin?: string | undefined
  readonly workKey?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  /** Optional isolated diagnostic path (e.g. a read-only sandbox/container command) when one exists. */
  readonly isolatedDiagnosticPath?: string | undefined
}

function primaryRootOf(facts: WorktreeFacts | undefined): string | undefined {
  if (!facts) return undefined
  if (facts.isPrimaryCheckout) return facts.repoRoot
  if (basename(facts.repoCommon) === ".git") return dirname(facts.repoCommon)
  const listed = primaryCheckoutOf(facts.repoRoot)
  if (listed) return listed
  return undefined
}

function worktreeExemptionsOf(
  primaryRoot: string,
  worktreeDeclared: boolean,
): { readonly linkDirs: readonly string[]; readonly safeCommands: readonly string[] } {
  if (!worktreeDeclared) return { linkDirs: [], safeCommands: [] }
  try {
    const cfg = readWorktreeConfig(primaryRoot)
    return { linkDirs: cfg.linkDirs, safeCommands: cfg.safeCommands }
  } catch {
    return { linkDirs: [], safeCommands: [] }
  }
}

function findSessionWorktree(primaryRoot: string, sessionId: string, facts: WorktreeFacts | undefined): string | undefined {
  if (facts && !facts.isPrimaryCheckout) return facts.repoRoot
  const expectedBranch = sessionBranch(sessionId)
  const worktrees = listWorktrees(primaryRoot)
  for (const entry of worktrees) {
    if (entry.primary) continue
    if (entry.branch === expectedBranch) return entry.path
  }
  for (const entry of worktrees) {
    if (entry.primary) continue
    if (readWorktreeSession(entry.path) === sessionId) return entry.path
  }
  return undefined
}

/**
 * Exact `index.lock` path(s) inside the current session's own linked worktree git-dir
 * (`<primaryRoot>/.git/worktrees/<own-worktree>/index.lock`), never the primary checkout's
 * `.git/index.lock` and never another session's worktree git-dir (SRQ-RAT-075).
 */
function ownWorktreeIndexLockPaths(ctx: PrimaryCheckoutGuardContext, primaryRoot: string): string[] {
  let ownGitDir: string | undefined
  if (ctx.facts && !ctx.facts.isPrimaryCheckout) {
    const owner = readWorktreeSession(ctx.facts.repoRoot)
    if (owner === "" || owner === ctx.sessionId || ctx.facts.branch === sessionBranch(ctx.sessionId)) {
      ownGitDir = ctx.facts.gitDir
    }
  }
  if (!ownGitDir) {
    const sessionWt = findSessionWorktree(primaryRoot, ctx.sessionId, undefined)
    const wtFacts = sessionWt ? ctx.resolveFacts(sessionWt) : undefined
    if (wtFacts && !wtFacts.isPrimaryCheckout) ownGitDir = wtFacts.gitDir
  }
  if (!ownGitDir) return []

  const absGitDir = resolve(ownGitDir)
  const canonicalGitDir = canonical(absGitDir)
  const worktreesAdminDirs = [
    resolve(primaryRoot, ".git", "worktrees"),
    resolve(canonical(primaryRoot), ".git", "worktrees"),
  ]
  const insideWorktreesAdmin = worktreesAdminDirs.some(
    (adminDir) =>
      (isInsideDir(absGitDir, adminDir) && absGitDir !== adminDir) ||
      (isInsideDir(canonicalGitDir, adminDir) && canonicalGitDir !== adminDir),
  )
  if (!insideWorktreesAdmin) return []

  const paths = new Set<string>([
    join(absGitDir, "index.lock"),
    join(canonicalGitDir, "index.lock"),
    join(primaryRoot, ".git", "worktrees", basename(canonicalGitDir), "index.lock"),
  ])
  return [...paths]
}

function nearestExistingDir(targetPath: string): string | undefined {
  let current = dirname(resolve(targetPath))
  while (true) {
    if (existsSync(current)) return current
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function isInsideNestedGitRepo(absPath: string, primaryRoot: string): boolean {
  const absRoot = resolve(primaryRoot)
  let current = resolve(absPath)
  while (current !== absRoot) {
    if (existsSync(join(current, ".git"))) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
  return false
}

function evaluateForPrimaryRoot(
  ctx: PrimaryCheckoutGuardContext,
  primaryRoot: string,
  knownPrimaryFacts?: WorktreeFacts,
): { readonly verdict: CheckoutGuardVerdict; readonly classification?: PrimaryCheckoutEffectClass } {
  const worktreeDeclared = declaresWorktreeDiscipline(primaryRoot)
  const { linkDirs, safeCommands } = worktreeExemptionsOf(primaryRoot, worktreeDeclared)
  const ownWorktreeRoot = ctx.facts && !ctx.facts.isPrimaryCheckout ? resolve(ctx.facts.repoRoot) : undefined
  const exemptPaths = ownWorktreeIndexLockPaths(ctx, primaryRoot)
  let cachedPrimaryFacts = knownPrimaryFacts
  const resolvePrimaryFacts = (): WorktreeFacts => {
    cachedPrimaryFacts ??= ctx.resolveFacts(primaryRoot) ?? {
      repoRoot: primaryRoot,
      repoCommon: ctx.facts?.repoCommon ?? join(primaryRoot, ".git"),
      gitDir: join(primaryRoot, ".git"),
      branch: "",
      isPrimaryCheckout: true,
    }
    return cachedPrimaryFacts
  }
  const write = findPrimaryCheckoutWrite({
    tool: ctx.tool,
    input: ctx.input,
    cwd: ctx.dir,
    primaryRoot,
    linkDirs,
    exemptPaths,
    safeCommands,
    primaryBranch: () => resolvePrimaryFacts().branch || undefined,
    rawWrittenPaths: ctx.rawWrittenPaths,
    isNestedGitRepo: (absPath, root) => {
      if (ownWorktreeRoot) {
        const resolved = resolve(absPath)
        if (resolved === ownWorktreeRoot || resolved.startsWith(`${ownWorktreeRoot}${sep}`)) return true
      }
      return isInsideNestedGitRepo(absPath, root)
    },
  })
  if (!write) return { verdict: { action: "allow" } }

  const primaryFacts = resolvePrimaryFacts()
  const mode = ctx.checkoutGuardModeOf(primaryFacts, worktreeDeclared)
  if (mode === "off") return { verdict: { action: "allow" } }
  const sessionWorktree = findSessionWorktree(primaryRoot, ctx.sessionId, ctx.facts)
  const classification: PrimaryCheckoutEffectClass = write.classification ?? (write.opaque ? "uncertain" : "write")
  return {
    verdict: checkoutGuardVerdict(primaryFacts, mode, {
      sessionWorktree,
      write,
      isolatedDiagnosticPath: ctx.isolatedDiagnosticPath,
    }),
    classification,
  }
}

function recordPrimaryCheckoutOutcome(
  ctx: PrimaryCheckoutGuardContext,
  verdict: CheckoutGuardVerdict,
  classification?: PrimaryCheckoutEffectClass,
): CheckoutGuardVerdict {
  const workKey = ctx.workKey ?? `session:${ctx.sessionId}`
  if (verdict.action === "block") {
    recordHookGateEvent({
      gate: "primary_checkout_guard",
      outcome: "refused",
      reason: classification === "uncertain" ? "primary_checkout_opaque" : "primary_checkout_write",
      origin: ctx.origin,
      workKey,
      env: ctx.env,
    })
  } else {
    recordHookGateEvent({
      gate: "primary_checkout_guard",
      outcome: "allowed",
      reason: verdict.action === "warn" ? "primary_checkout_warn" : "allowed",
      origin: ctx.origin,
      workKey,
      env: ctx.env,
    })
  }
  return verdict
}

/**
 * Evaluate the primary-checkout guard for a detected write, covering direct writes inside the
 * primary checkout, cross-checkout absolute path writes into the primary checkout, and
 * mutating shell commands running inside the primary checkout.
 */
export function evaluatePrimaryCheckoutGuard(ctx: PrimaryCheckoutGuardContext): CheckoutGuardVerdict {
  const checkedRoots = new Set<string>()
  const ownPrimary = primaryRootOf(ctx.facts)
  if (ownPrimary) {
    const absOwn = resolve(ownPrimary)
    checkedRoots.add(absOwn)
    const knownFacts = ctx.facts?.isPrimaryCheckout && resolve(ctx.facts.repoRoot) === absOwn ? ctx.facts : undefined
    const evaluated = evaluateForPrimaryRoot(ctx, absOwn, knownFacts)
    if (evaluated.verdict.action !== "allow") {
      return recordPrimaryCheckoutOutcome(ctx, evaluated.verdict, evaluated.classification)
    }
  }

  const ownRepoRoot = ctx.facts ? resolve(ctx.facts.repoRoot) : undefined
  for (const raw of ctx.rawWrittenPaths) {
    if (!isAbsolute(raw)) continue
    const absRaw = resolve(raw)
    if (
      ownRepoRoot &&
      (absRaw === ownRepoRoot || absRaw.startsWith(`${ownRepoRoot}${sep}`)) &&
      !isInsideNestedGitRepo(absRaw, ownRepoRoot)
    ) {
      continue
    }
    const ancestor = nearestExistingDir(raw)
    if (!ancestor) continue
    const targetFacts = ctx.resolveFacts(ancestor)
    const targetPrimary = primaryRootOf(targetFacts)
    if (!targetPrimary) continue
    const absTarget = resolve(targetPrimary)
    if (checkedRoots.has(absTarget)) continue
    checkedRoots.add(absTarget)
    const knownFacts = targetFacts?.isPrimaryCheckout && resolve(targetFacts.repoRoot) === absTarget ? targetFacts : undefined
    const evaluated = evaluateForPrimaryRoot(ctx, absTarget, knownFacts)
    if (evaluated.verdict.action !== "allow") {
      return recordPrimaryCheckoutOutcome(ctx, evaluated.verdict, evaluated.classification)
    }
  }

  return recordPrimaryCheckoutOutcome(ctx, { action: "allow" })
}
