import type { Action } from "@cmoniq/cmoniq-ide-adapter"
import type { RequestContractEngine } from "../core/engine.js"
import { readIsolatedBranches } from "../core/isolated-branches.js"
import type { WorktreeFacts } from "../core/main-guard.js"
import { recordHookGateEvent } from "../logging/gate-telemetry.js"
import { writeOverlapAdvisories } from "../worktree/worktree-overlaps.js"

/**
 * Evaluate cross-session scope blocks, open-request worktree advisories, unlanded sibling
 * worktree overlaps, and upstream file-drift advisories for a write tool call (SRQ-RAT-072).
 */
export async function evaluateWriteScopeAndOverlaps(options: {
  readonly engine: RequestContractEngine
  readonly sessionId: string
  readonly repoRoot: string
  readonly facts?: WorktreeFacts
  readonly written: readonly string[]
  readonly warnedOverlaps: Set<string>
  readonly log?: (line: string) => void
  readonly origin?: string | undefined
  readonly workKey?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  /**
   * True when an earlier guard (`main_guard` or `primary_checkout_guard`) already redirected
   * this write out of the primary checkout: same-checkout conflicts vanish once the session
   * moves to its own worktree, so only shared-file (`realPath`) conflicts are independent.
   */
  readonly checkoutRedirected?: boolean
  /**
   * True during consolidated refusal evaluation so advisory tracking (`warnedOverlaps`) and
   * sibling-worktree git scans are deferred until the write is confirmed allowed.
   */
  readonly deferNotices?: boolean
}): Promise<{
  readonly refused?: Action
  readonly notices: readonly Action[]
  readonly commitNotices?: () => readonly Action[]
}> {
  const { engine, sessionId, repoRoot, facts, written, warnedOverlaps, log } = options
  if (written.length === 0) return { notices: [] }

  const localWorkKey = options.workKey ?? `session:${sessionId}`
  const isolatedBranches = readIsolatedBranches(repoRoot)
  const { hard, advisory } = await engine.checkScope({
    session: sessionId,
    repo: repoRoot,
    repoCommon: facts?.repoCommon,
    paths: [...written],
    isolatedBranches,
  })
  const independentHard = options.checkoutRedirected ? hard.filter((c) => !c.sameCheckout) : hard
  if (independentHard.length > 0) {
    const c = independentHard[0]
    // Contender telemetry always attributes to the contender's own workKey, never the holder's attempt.
    recordHookGateEvent({
      gate: "scope_gate",
      outcome: "refused",
      reason: c.realPath ? "shared_file_scope_conflict" : "scope_conflict",
      origin: options.origin,
      workKey: localWorkKey,
      env: options.env,
    })
    log?.(`rattorney: scope denied session_id=${sessionId} path=${c.path} owner=${c.session}`)
    return {
      refused: {
        kind: "refuse",
        reason: c.realPath
          ? `The path ${c.path} is the file ${c.realPath}, which is claimed by open request ${c.request} of session ${c.session}. The file is shared - another checkout reaches the same bytes - so a change touching it is held back.`
          : `The path ${c.path} is claimed by open request ${c.request} of session ${c.session}. A change touching another open request's work is held back.`,
      },
      notices: [],
    }
  }
  if (options.checkoutRedirected && hard.length > 0) {
    // Only non-independent same-checkout conflicts were present; do not log allowed or mutate state.
    return { notices: [] }
  }

  const unseen = advisory.filter((a) => !warnedOverlaps.has(`${sessionId}:${a.path}`))
  recordHookGateEvent({
    gate: "scope_gate",
    outcome: "allowed",
    reason: unseen.length > 0 ? "allowed_with_advisory" : "allowed",
    origin: options.origin,
    workKey: localWorkKey,
    env: options.env,
  })

  const buildAndMarkNotices = (): readonly Action[] => {
    const notices: Action[] = []
    const freshUnseen = advisory.filter((a) => !warnedOverlaps.has(`${sessionId}:${a.path}`))
    for (const a of freshUnseen) warnedOverlaps.add(`${sessionId}:${a.path}`)
    if (freshUnseen.length > 0) {
      log?.(`rattorney: scope advisory session_id=${sessionId} paths=${freshUnseen.map((a) => a.path).join(",")}`)
      notices.push({
        kind: "say",
        text: [
          "Note: another open worktree also touched the paths below - expect a merge conflict when reconciling:",
          ...freshUnseen.map(
            (a) => `  ${a.path} - worktree ${a.branch ?? "detached HEAD"}, open request ${a.request} of session ${a.session}`,
          ),
        ].join("\n"),
      })
    }

    if (facts && !facts.isPrimaryCheckout && facts.branch) {
      const alreadyWarnedPairs = new Set(advisory.filter((a) => a.branch).map((a) => `${a.branch}:${a.path}`))
      for (const text of writeOverlapAdvisories({
        sessionId,
        repoRoot,
        currentBranch: facts.branch,
        paths: written,
        isolatedBranches,
        alreadyWarnedPairs,
        warned: warnedOverlaps,
      })) {
        notices.push({ kind: "say", text })
      }
    }
    return notices
  }

  if (options.deferNotices) {
    return { notices: [], commitNotices: buildAndMarkNotices }
  }
  return { notices: buildAndMarkNotices() }
}
