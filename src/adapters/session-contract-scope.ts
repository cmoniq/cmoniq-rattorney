import type { Action } from "@cmoniq/cmoniq-ide-adapter"
import type { RequestContractEngine } from "../core/engine.js"
import { readIsolatedBranches } from "../core/isolated-branches.js"
import type { WorktreeFacts } from "../core/main-guard.js"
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
}): Promise<{ readonly refused?: Action; readonly notices: readonly Action[] }> {
  const { engine, sessionId, repoRoot, facts, written, warnedOverlaps, log } = options
  if (written.length === 0) return { notices: [] }

  const isolatedBranches = readIsolatedBranches(repoRoot)
  const { hard, advisory } = await engine.checkScope({
    session: sessionId,
    repo: repoRoot,
    repoCommon: facts?.repoCommon,
    paths: [...written],
    isolatedBranches,
  })
  if (hard.length > 0) {
    const c = hard[0]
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

  const notices: Action[] = []
  const unseen = advisory.filter((a) => !warnedOverlaps.has(`${sessionId}:${a.path}`))
  for (const a of unseen) warnedOverlaps.add(`${sessionId}:${a.path}`)
  if (unseen.length > 0) {
    log?.(`rattorney: scope advisory session_id=${sessionId} paths=${unseen.map((a) => a.path).join(",")}`)
    notices.push({
      kind: "say",
      text: [
        "Note: another open worktree also touched the paths below - expect a merge conflict when reconciling:",
        ...unseen.map(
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
  return { notices }
}
