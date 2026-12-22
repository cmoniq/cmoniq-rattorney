import { existsSync } from "node:fs"
import { resolve } from "node:path"
import type { AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { isClaimActive } from "../core/work-model.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"
import type { Store } from "../store/types.js"
import { cleanWorktrees } from "./clean-worktrees.js"
import { declaresWorktreeDiscipline, sessionWorktreePath } from "./create-session-worktree.js"
import { findSessionWorktree } from "./find-session-worktree.js"

/** Inputs for reclaiming an unneeded session worktree when a turn or session ends. */
export interface ReclaimSessionWorktreeInput {
  readonly ide: AgenticIde
  readonly sessionId: string
  readonly checkoutDir: string
  readonly store: Store
  readonly log?: (line: string) => void
  readonly findProcessInside?: (path: string) => string | undefined
}

/**
 * Reclaim a session's linked worktree on `session.end` when it carries no unlanded or dirty work.
 *
 * Preserves eager-on-Turn-1 worktree creation (SRQ-HRN-059): if the user continues the
 * conversation later, the next `read_request` / `createSessionWorktree` creates a fresh worktree
 * off `main`. OpenCode is skipped because `ide-adapter` must move the active OpenCode session
 * back to the primary checkout before removing its directory.
 */
export async function reclaimUnneededSessionWorktree(
  input: ReclaimSessionWorktreeInput,
): Promise<boolean> {
  if (input.ide === "opencode") return false
  const primary = primaryCheckoutOf(input.checkoutDir)
  if (!primary || !declaresWorktreeDiscipline(primary)) return false

  const recorded = findSessionWorktree(primary, input.sessionId)?.path
  const convention = sessionWorktreePath(primary, input.sessionId)
  const target = recorded ?? (existsSync(convention) ? convention : undefined)
  if (!target) return false

  let claimed: Set<string>
  try {
    const docs = await input.store.listTasks({ statuses: ["ongoing", "open", "blocked"] })
    claimed = new Set<string>()
    const nowMs = Date.now()
    for (const doc of docs) {
      const claim = doc.value.claim
      if (!isClaimActive(claim, nowMs)) continue
      if (claim?.worktree) claimed.add(resolve(claim.worktree))
    }
  } catch {
    // Fail closed: never delete a worktree when active task claims cannot be verified.
    return false
  }

  try {
    const result = cleanWorktrees({
      repoRoot: primary,
      apply: true,
      isClaimed: (path) => claimed.has(resolve(path)),
      untouchedMinAgeMs: 0,
      targetPaths: new Set([resolve(target)]),
      ...(input.findProcessInside ? { findProcessInside: input.findProcessInside } : {}),
    })
    if (result.removed.length > 0) {
      const entry = result.entries.find((e) => e.removed)
      input.log?.(
        `rattorney: reclaimed ${entry?.category ?? "unneeded"} worktree ${target} on session.end (ide=${input.ide}, session=${input.sessionId})`,
      )
      return true
    }
  } catch (err) {
    input.log?.(
      `rattorney: skipped session.end worktree cleanup for ${target}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return false
}
