import { RequestContractEngine } from "../core/engine.js"
import type { RequirementContext } from "../core/model.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { findRequirementWorkspace, readRequirementLookup } from "../core/requirement-search.js"
import { resolveTrackedTargets } from "../core/requirement-surface.js"
import { checkRequirementWriteGate, contextCoversProject } from "../core/requirement-write-gate.js"
import type { FeaturesConfig } from "../charter/features.js"
import { isReqcoonActive } from "../charter/reqcoon-registry.js"
import { REQUIREMENT_CONTEXT_UNCHECKED } from "../logging/events.js"
import { recordHookGateEvent } from "../logging/gate-telemetry.js"
import { getLogger } from "../logging/logger.js"
import { createRequirementLookup } from "./requirement-lookup.js"
import { recordRequirementSearch, requirementSearchesOfTurn } from "./requirement-turn.js"

/**
 * Adapter wiring between IDE hooks and the write-time requirement gate (SRQ-RAT-187, SRQ-RAT-188).
 *
 * Keeps lookup recording (pre- and post-reading) and write-time coverage evaluation out of
 * `session-contract-tool.ts` so each module stays focused and under the file-size budget.
 */

/** Record a requirement lookup in turn state and mirror it onto active open requests/tasks. */
export async function recordSessionRequirementLookup(params: {
  readonly engine: RequestContractEngine
  readonly sessionId: string
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly repoRoot?: string
  readonly features?: FeaturesConfig
  readonly env?: NodeJS.ProcessEnv
}): Promise<boolean> {
  if (!isReqcoonActive(params.features, params.env)) return false
  const projectsMap = params.repoRoot ? requirementProjectsFor(params.repoRoot) : undefined
  const parsed = readRequirementLookup(params.tool, params.input, projectsMap)
  if (!parsed) return false

  const entry = {
    query: parsed.query,
    matches: 0,
    ...(parsed.projects && parsed.projects.length > 0 ? { projects: [...parsed.projects] } : {}),
  }
  recordRequirementSearch(params.sessionId, entry)

  const lookup = params.repoRoot ? createRequirementLookup({ root: params.repoRoot }) : undefined
  try {
    await params.engine.recordPostReadingLookup({
      session: params.sessionId,
      lookup: entry,
      shownIds: parsed.shownIds,
      ...(lookup ? { textHashesOf: (ids) => lookup.textHashesOf(params.sessionId, ids) } : {}),
    })
  } catch {
    // Best-effort post-reading attach; turn search file already holds the lookup.
  }
  return true
}

/**
 * Evaluate the write-time requirement gate for repo-relative paths written by a tool call.
 *
 * Returns `{ allowed: true }` when `reqcoonLookup` is disabled, when the checkout registers no
 * Reqcoon projects, when none of the written paths lie in a project's gated surface, or when
 * the active request, continued request, claimed task, or prior covered edit of the path holds
 * fresh coverage.
 */
export async function evaluateRequirementWriteGate(params: {
  readonly engine: RequestContractEngine
  readonly sessionId: string
  readonly repoRoot: string
  readonly written: readonly string[]
  readonly features?: FeaturesConfig
  readonly env?: NodeJS.ProcessEnv
  readonly log?: (line: string) => void
  readonly origin?: string | undefined
  readonly workKey?: string | undefined
}): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }> {
  if (!isReqcoonActive(params.features, params.env)) return { allowed: true }
  if (params.written.length === 0) return { allowed: true }
  if (!findRequirementWorkspace(params.repoRoot)) return { allowed: true }

  const targets = resolveTrackedTargets(params.repoRoot, params.written)
  if (targets.length === 0) return { allowed: true }

  const projects = requirementProjectsFor(params.repoRoot)
  const lookup = createRequirementLookup({ root: params.repoRoot })
  const turnSearches = requirementSearchesOfTurn(params.sessionId)
  const [records, governing, claimed] = await Promise.all([
    params.engine.viewSession(params.sessionId),
    params.engine.governingRecord(params.sessionId),
    params.engine.claimedRequirementContext(params.sessionId),
  ])

  const activeContexts: RequirementContext[] = []
  if (claimed?.context) activeContexts.push(claimed.context)
  for (const req of governing?.requests ?? []) {
    if (req.decision || req.validation) continue
    if (req.reading?.requirementContext) activeContexts.push(req.reading.requirementContext)
  }

  // Re-editing a file already modified under a fresh covering context earlier in the same
  // session passes without re-searching, while its earlier context is still checked for staleness.
  const targetByPath = new Map(targets.map((target) => [target.repoRelativePath, target]))
  const coveredEditedPaths = new Set<string>()
  const reEditedContexts: RequirementContext[] = []
  for (const record of records) {
    const paths = record.paths ?? []
    if (paths.length === 0) continue
    const contexts = record.requests
      .map((req) => req.reading?.requirementContext)
      .filter((ctx): ctx is RequirementContext => ctx !== undefined)
    if (contexts.length === 0) continue
    for (const editedPath of paths) {
      const target = targetByPath.get(editedPath)
      if (!target) continue
      const covering = contexts.find((ctx) => contextCoversProject(ctx, target.projectId, projects))
      if (!covering) continue
      coveredEditedPaths.add(editedPath)
      if (!reEditedContexts.includes(covering)) reEditedContexts.push(covering)
    }
  }

  const verdict = await checkRequirementWriteGate({
    targets,
    activeContexts,
    turnSearches,
    coveredEditedPaths,
    reEditedContexts,
    projects,
    textHashesOf: (ids) => lookup.textHashesOf(params.sessionId, ids),
  })

  const localWorkKey = params.workKey ?? governing?.id ?? `session:${params.sessionId}`
  if (verdict.unchecked) {
    getLogger().warn(
      `The requirement context of write to ${targets.map((t) => t.repoRelativePath).join(", ")} was not checked - reqcoon did not answer the text hashes.`,
      { event: REQUIREMENT_CONTEXT_UNCHECKED, session: params.sessionId },
    )
  }
  if (!verdict.allowed) {
    recordHookGateEvent({
      gate: "requirement_coverage",
      outcome: "refused",
      reason:
        verdict.staleIds && verdict.staleIds.length > 0
          ? "stale_requirement_context"
          : "missing_requirement_coverage",
      origin: params.origin,
      workKey: localWorkKey,
      env: params.env,
    })
    params.log?.(
      `rattorney: requirement write gate denied session_id=${params.sessionId} targets=${targets.map((t) => `${t.projectId}:${t.fileRelToProject}`).join(",")}`,
    )
    return { allowed: false, reason: verdict.reason ?? "Write refused by requirement gate." }
  }
  recordHookGateEvent({
    gate: "requirement_coverage",
    outcome: "allowed",
    reason: verdict.unchecked ? "allowed_unchecked" : "allowed",
    origin: params.origin,
    workKey: localWorkKey,
    env: params.env,
  })
  return { allowed: true }
}
