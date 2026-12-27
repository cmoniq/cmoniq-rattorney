import type { GoverningRequirement, RequirementContext, RequirementQuery } from "./model.js"
import { changedGoverning } from "./requirement-context.js"
import type { RequirementProjects } from "./requirement-projects.js"
import type { TrackedWriteTarget } from "./requirement-surface.js"

/**
 * The write-time requirement gate (SRQ-RAT-188).
 *
 * Pure domain check: guards detected writes to tracked implementation and specification paths
 * of registered Reqcoon projects. Allows a write when the active request, continued request,
 * or claimed task holds a fresh requirement context covering the owning project, or when the
 * target path was already edited earlier in the same session under a fresh covering context.
 *
 * Kept decoupled from IDE hooks and from `focus_work` so future `focus_work` enforcement can
 * plug into the same check without duplicating requirement-coverage rules.
 */

/** What the write-time requirement gate checks for one write call. */
export interface RequirementWriteGateInput {
  /** Tracked implementation/specification write targets owned by registered projects. */
  readonly targets: readonly TrackedWriteTarget[]
  /** Requirement contexts active right now (open requests on governing message + claimed task). */
  readonly activeContexts: readonly RequirementContext[]
  /** Requirement lookups recorded in the current turn. */
  readonly turnSearches: readonly RequirementQuery[]
  /** Repo-relative paths already modified earlier in this session under a covering context. */
  readonly coveredEditedPaths: ReadonlySet<string>
  /** Earlier contexts whose paths are being re-edited (still checked for stale text hashes). */
  readonly reEditedContexts?: readonly RequirementContext[]
  /** Prefix -> project id map of registered Reqcoon projects. */
  readonly projects: RequirementProjects
  /** Fetch current Reqcoon text hashes for governing ids; `undefined` when Reqcoon is silent. */
  readonly textHashesOf: (ids: readonly string[]) => Promise<ReadonlyMap<string, string> | undefined>
}

/** Verdict of the write-time requirement gate. */
export interface RequirementWriteGateResult {
  readonly allowed: boolean
  readonly reason?: string
  readonly unchecked?: boolean
  readonly staleIds?: readonly string[]
}

/** Extract the project prefix from a requirement id such as `"SRQ-RAT-187"`. */
function prefixOfRequirementId(id: string): string | undefined {
  const parts = id.split("-")
  return parts.length >= 3 && parts[1] ? parts[1] : undefined
}

/** Whether one requirement lookup covers `projectId` (explicit project match or workspace-wide). */
export function queryCoversProject(query: RequirementQuery, projectId: string): boolean {
  if (!query.projects || query.projects.length === 0) return true
  return query.projects.includes(projectId)
}

/** Whether a requirement context covers `projectId` via governing requirements or lookups. */
export function contextCoversProject(
  context: RequirementContext,
  projectId: string,
  projects: RequirementProjects,
): boolean {
  for (const entry of context.governing ?? []) {
    const prefix = prefixOfRequirementId(entry.id)
    if (prefix && projects.get(prefix) === projectId) return true
  }
  for (const query of context.queries ?? []) {
    if (queryCoversProject(query, projectId)) return true
  }
  return false
}

/** Collect unique governing requirement ids across a list of contexts. */
function collectGoverningIds(contexts: readonly RequirementContext[]): string[] {
  const ids: string[] = []
  for (const context of contexts) {
    for (const entry of context.governing ?? []) {
      if (!ids.includes(entry.id)) ids.push(entry.id)
    }
  }
  return ids
}

/** Evaluate the write-time requirement gate for a set of tracked write targets. */
export async function checkRequirementWriteGate(
  input: RequirementWriteGateInput,
): Promise<RequirementWriteGateResult> {
  if (input.targets.length === 0) return { allowed: true }

  const freshnessContexts = [...input.activeContexts, ...(input.reEditedContexts ?? [])]
  const governingIds = collectGoverningIds(freshnessContexts)
  let unchecked = false
  if (governingIds.length > 0) {
    const hashes = await input.textHashesOf(governingIds)
    if (!hashes) {
      unchecked = true
    } else {
      const stale: GoverningRequirement[] = []
      for (const context of freshnessContexts) {
        for (const changed of changedGoverning(context, hashes)) {
          if (!stale.some((item) => item.id === changed.id)) stale.push(changed)
        }
      }
      if (stale.length > 0) {
        return {
          allowed: false,
          reason: buildWriteStaleRefusal(stale),
          staleIds: stale.map((item) => item.id),
        }
      }
    }
  }

  const isCovered = (target: TrackedWriteTarget): boolean => {
    if (input.coveredEditedPaths.has(target.repoRelativePath)) return true
    if (input.turnSearches.some((query) => queryCoversProject(query, target.projectId))) return true
    return input.activeContexts.some((context) =>
      contextCoversProject(context, target.projectId, input.projects),
    )
  }
  const uncovered = input.targets.filter((target) => !isCovered(target))

  if (uncovered.length > 0) {
    return {
      allowed: false,
      reason: buildWriteRequirementRefusal(uncovered),
    }
  }

  return unchecked ? { allowed: true, unchecked: true } : { allowed: true }
}

/** Refusal when a write targets tracked project files without a covering requirement lookup. */
export function buildWriteRequirementRefusal(targets: readonly TrackedWriteTarget[]): string {
  const lines: string[] = [
    "Write refused: this write touches tracked file(s) of a registered Reqcoon project with no covering requirement context yet.",
    "",
  ]
  const stepLines: string[] = []
  const seenProjects = new Set<string>()
  for (const target of targets) {
    lines.push(`- Project \`${target.projectId}\`: ${target.repoRelativePath}`)
    if (target.linkedSrqs.length > 0) {
      stepLines.push(
        `Show the linked requirement(s) for ${target.fileRelToProject}: \`reqcoon show ${target.linkedSrqs.join(" ")} --chain --tests\`.`,
      )
    }
    if (!seenProjects.has(target.projectId)) {
      seenProjects.add(target.projectId)
      const pathFlag = target.linkedSrqs.length > 0 ? ` --path ${target.fileRelToProject}` : ""
      stepLines.push(
        `Or search \`${target.projectId}\`: \`reqcoon search --project ${target.projectId}${pathFlag} <keywords>\`.`,
      )
    }
  }
  lines.push("")
  lines.push("Do this first:")
  stepLines.forEach((step, idx) => lines.push(`${idx + 1}. ${step}`))
  lines.push(`${stepLines.length + 1}. Retry the write after checking the governing requirements.`)
  return lines.join("\n")
}

/** Refusal when a governing requirement changed or lacks a recorded text hash. */
export function buildWriteStaleRefusal(stale: readonly GoverningRequirement[]): string {
  const ids = stale.map((item) => item.id)
  const hasChanged = stale.some((item) => Boolean(item.textHash))
  const hasMissing = stale.some((item) => !item.textHash)
  const header =
    hasChanged && hasMissing
      ? "Write refused: governing requirement freshness check failed (changed wording and missing recorded text hash)."
      : hasMissing
        ? "Write refused: a governing requirement has no recorded text hash in the requirement context, so freshness cannot be verified."
        : "Write refused: a governing requirement changed since the requirement context was taken."
  const bullet = (item: GoverningRequirement): string => {
    if (!item.textHash) return `- ${item.id} (no text hash recorded)`
    return hasMissing
      ? `- ${item.id} (changed; recorded text hash ${item.textHash})`
      : `- ${item.id} (recorded text hash ${item.textHash})`
  }
  const showStep = hasMissing && !hasChanged
    ? `1. Show the requirement(s) to record their current text hash: ${ids.map((id) => `\`reqcoon show ${id}\``).join(", ")}.`
    : hasChanged && !hasMissing
      ? `1. Show the changed requirement(s) again: ${ids.map((id) => `\`reqcoon show ${id}\``).join(", ")}.`
      : `1. Show the requirement(s) again: ${ids.map((id) => `\`reqcoon show ${id}\``).join(", ")}.`
  return [
    header,
    "",
    ...stale.map(bullet),
    "",
    "Do this first:",
    showStep,
    "2. Retry the write once the requirement context is refreshed.",
  ].join("\n")
}
