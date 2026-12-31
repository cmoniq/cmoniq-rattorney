import { unknownAbilities } from "@cmoniq/cmoniq-ide-adapter"
import { deriveShortTaskId } from "./task-short-id.js"
import type { AbilityCatalogData } from "./task-focus.js"
import type { StepCapabilityRef, Task, TaskFocusStep } from "./work-model.js"

/**
 * Capability extraction, catalog resolution, pre-claim availability assessment, and
 * human-readable formatting for ordered task focus steps (SRQ-RAT-181, SRQ-RAT-182).
 */

/** Missing required capabilities for one unfinished focus step on the current machine. */
export interface MissingStepCapabilities {
  /** 1-based step index. */
  readonly step: number
  readonly label: string
  /** True when `abilities.json` is absent or unreadable on this machine. */
  readonly catalogAbsent: boolean
  readonly missingProfiles: readonly string[]
  readonly missingAbilities: readonly string[]
}

/** Pre-claim capability availability evaluation of a task against the machine ability catalog. */
export interface TaskCapabilityAssessment {
  readonly available: boolean
  readonly missing: readonly MissingStepCapabilities[]
  /** Human-readable reassignment guidance when `!available`. */
  readonly reassignmentHint?: string
}

/** Resolution result for one step capability declaration against a machine catalog. */
export interface ResolvedCapabilityRef {
  readonly resolved: readonly string[]
  readonly missingProfiles: readonly string[]
  readonly missingAbilities: readonly string[]
  readonly catalogAbsent: boolean
}

/**
 * Extract the effective required capability declaration of a stored focus step.
 *
 * Legacy stored steps (`profile`, `abilities`, or `resolvedAbilities` without `required`) are
 * always treated as required and never silently downgraded to optional (SRQ-RAT-181, Concept v2 §7).
 */
export function effectiveRequiredCapabilities(step: TaskFocusStep): StepCapabilityRef | undefined {
  if (step.required !== undefined) return step.required
  if (step.profile !== undefined || (step.abilities !== undefined && step.abilities.length > 0)) {
    return {
      ...(step.profile !== undefined ? { profile: step.profile } : {}),
      ...(step.abilities !== undefined && step.abilities.length > 0 ? { abilities: step.abilities } : {}),
    }
  }
  if (step.resolvedAbilities !== undefined && step.resolvedAbilities.length > 0) {
    return { abilities: step.resolvedAbilities }
  }
  return undefined
}

/** Extract the effective recommended capability declaration of a stored focus step. */
export function effectiveRecommendedCapabilities(step: TaskFocusStep): StepCapabilityRef | undefined {
  return step.recommended
}

/** Resolve one capability declaration against the machine ability catalog without mutating the task. */
export function resolveCapabilityRef(
  ref: StepCapabilityRef | undefined,
  catalog: AbilityCatalogData | undefined,
): ResolvedCapabilityRef {
  if (!ref) {
    return { resolved: [], missingProfiles: [], missingAbilities: [], catalogAbsent: false }
  }
  if (!catalog) {
    return {
      resolved: [],
      missingProfiles: ref.profile ? [ref.profile] : [],
      missingAbilities: ref.abilities ? [...ref.abilities] : [],
      catalogAbsent: true,
    }
  }

  const missingProfiles: string[] = []
  const missingAbilities: string[] = []
  const resolved: string[] = []
  const seenResolved = new Set<string>()
  const seenMissingAbility = new Set<string>()

  const pushResolved = (ability: string): void => {
    if (!seenResolved.has(ability)) {
      seenResolved.add(ability)
      resolved.push(ability)
    }
  }
  const pushMissingAbility = (ability: string): void => {
    if (!seenMissingAbility.has(ability)) {
      seenMissingAbility.add(ability)
      missingAbilities.push(ability)
    }
  }

  const knownSet = new Set(catalog.abilities)
  if (ref.profile) {
    if (!Object.prototype.hasOwnProperty.call(catalog.focusProfiles, ref.profile)) {
      missingProfiles.push(ref.profile)
    } else {
      const profileAbilities = catalog.focusProfiles[ref.profile] ?? []
      const badFromProfile = new Set(unknownAbilities(profileAbilities, catalog.abilities))
      for (const ability of profileAbilities) {
        if (badFromProfile.has(ability)) pushMissingAbility(ability)
        else pushResolved(ability)
      }
    }
  }

  for (const ability of ref.abilities ?? []) {
    if (knownSet.has(ability)) pushResolved(ability)
    else pushMissingAbility(ability)
  }

  return { resolved, missingProfiles, missingAbilities, catalogAbsent: false }
}

/** Format one `MissingStepCapabilities` entry concisely for humans and refusal details. */
export function formatMissingStepSummary(entry: MissingStepCapabilities): string {
  const parts: string[] = []
  if (entry.missingProfiles.length > 0) parts.push(`profile ${entry.missingProfiles.join(", ")}`)
  if (entry.missingAbilities.length > 0) parts.push(`abilities ${entry.missingAbilities.join(", ")}`)
  const catalogNote = entry.catalogAbsent ? " (ability catalog abilities.json is absent on this machine)" : ""
  return `step #${entry.step} (${entry.label}): missing required ${parts.join(" and ")}${catalogNote}`
}

/** Build actionable reassignment guidance when required step capabilities are unavailable locally. */
export function buildCapabilityReassignmentHint(taskId: string): string {
  const shortId = deriveShortTaskId(taskId)
  return (
    `Reassignment options: leave ${shortId} unclaimed (open) for a capable worker host, ` +
    `or hand it off with \`rattorney task handoff ${shortId} --to agent --host <capable-host> --summary "Requires unavailable step capabilities"\` ` +
    `(or \`--to human\`).`
  )
}

/**
 * Evaluate every required capability of every unfinished focus step against the machine catalog.
 *
 * Finished (`completed`/`skipped`) steps and `recommended` capabilities never block availability.
 */
export function assessTaskCapabilities(
  task: Pick<Task, "id" | "taskFocus">,
  catalog: AbilityCatalogData | undefined,
): TaskCapabilityAssessment {
  const steps = task.taskFocus
  if (!steps || steps.length === 0) {
    return { available: true, missing: [] }
  }
  const missing: MissingStepCapabilities[] = []
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    if (step.status !== "pending" && step.status !== "active") continue
    const req = effectiveRequiredCapabilities(step)
    if (!req) continue
    const res = resolveCapabilityRef(req, catalog)
    if (res.missingProfiles.length > 0 || res.missingAbilities.length > 0) {
      missing.push({
        step: i + 1,
        label: step.label,
        catalogAbsent: res.catalogAbsent,
        missingProfiles: res.missingProfiles,
        missingAbilities: res.missingAbilities,
      })
    }
  }
  if (missing.length === 0) {
    return { available: true, missing: [] }
  }
  return {
    available: false,
    missing,
    reassignmentHint: buildCapabilityReassignmentHint(task.id),
  }
}

/** Format a claim refusal naming every missing required step capability and concrete reassignment paths. */
export function formatMissingCapabilitiesClaimRefusal(
  task: Pick<Task, "id">,
  assessment: TaskCapabilityAssessment,
): string {
  const shortId = deriveShortTaskId(task.id)
  const missingLines = assessment.missing.map((entry) => `- ${formatMissingStepSummary(entry)}`).join("\n")
  return (
    `Task ${task.id} cannot be claimed on this machine because required focus-step capabilities are unavailable:\n` +
    `${missingLines}\n` +
    `Reassignment options:\n` +
    `1. Leave ${shortId} unclaimed (open) for a worker host that provides the required capabilities.\n` +
    `2. Hand ${shortId} off to a capable worker host or to the developer: ` +
    `rattorney task handoff ${shortId} --to agent --host <capable-host> --summary "Requires unavailable step capabilities" (or --to human).\n` +
    `3. Revise the step capability declaration with update_task / rattorney task update ${shortId} --task-focus '<json>' (for example moving optional capabilities from required to recommended).`
  )
}

/** Format one capability declaration (`profile` + `abilities`) for Markdown or prompt rendering. */
export function formatCapabilityRef(ref: StepCapabilityRef): string {
  const parts: string[] = []
  if (ref.profile) parts.push(`profile: ${ref.profile}`)
  if (ref.abilities && ref.abilities.length > 0) parts.push(...ref.abilities)
  return parts.join(", ")
}

/** Format a focus step's declared required/recommended capabilities for Markdown rendering. */
export function formatStepCapabilitiesLabel(step: TaskFocusStep): string {
  const req = effectiveRequiredCapabilities(step)
  const rec = effectiveRecommendedCapabilities(step)
  const sections: string[] = []
  if (req) {
    const text = formatCapabilityRef(req)
    if (text) sections.push(`required: ${text}`)
  }
  if (rec) {
    const text = formatCapabilityRef(rec)
    if (text) sections.push(`recommended: ${text}`)
  }
  return sections.join("; ")
}
