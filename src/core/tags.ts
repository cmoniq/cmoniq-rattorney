import {
  TAG_RULE,
  checkTag,
  describeViolations,
  trimAround,
  violationOf,
  type InputViolation,
} from "./input-patterns.js"
import type { WorkOutcome } from "./work-outcome.js"

/**
 * Shared item-tag validation, normalization, mutation, and filtering for Cmoniq items.
 *
 * One rule (`TAG_RULE` in `input-patterns.ts`) governs tasks, incidents, and new memories:
 * surrounding spaces are trimmed, blank or non-matching tags are refused loudly with the rule
 * and an example, and duplicates are collapsed preserving first-seen order. Legacy stored
 * records are never re-validated on read.
 */

/** JSON Schema fragment for one item tag, derived directly from `TAG_RULE`. */
export const TAG_ITEM_SCHEMA = {
  type: "string",
  pattern: TAG_RULE.source,
  maxLength: TAG_RULE.maxLength,
} as const

/** JSON Schema fragment for an optional tag list on create/update tools. */
export const TAG_LIST_SCHEMA = {
  type: "array",
  items: TAG_ITEM_SCHEMA,
} as const

/** Error thrown when a memory write supplies an invalid tag value. */
export class InvalidTagError extends Error {
  constructor(
    message: string,
    public readonly violations: readonly InputViolation[] = [],
  ) {
    super(message)
    this.name = "InvalidTagError"
  }
}

export type TagListResult =
  | { readonly ok: true; readonly tags: string[] }
  | { readonly ok: false; readonly violations: InputViolation[]; readonly detail: string }

/**
 * Validate and deduplicate a list of candidate tags.
 *
 * Collects every violation instead of stopping at the first so callers can repair all invalid
 * entries in one turn.
 */
export function normalizeTagsInput(
  raw: readonly unknown[],
  fieldPrefix: string = "tags",
): TagListResult {
  const violations: InputViolation[] = []
  const seen = new Set<string>()
  const tags: string[] = []

  for (const [index, entry] of raw.entries()) {
    const field = `${fieldPrefix}[${index}]`
    if (typeof entry !== "string") {
      violations.push({
        ...violationOf(TAG_RULE, JSON.stringify(entry), "tag must be a string"),
        field,
      })
      continue
    }
    const violation = checkTag(entry, field)
    if (violation) {
      violations.push(violation)
      continue
    }
    const trimmed = trimAround(entry)
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      tags.push(trimmed)
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations, detail: describeViolations(violations) }
  }
  return { ok: true, tags }
}

/**
 * Resolve the next tag list for a mutable item (`Task` or `Incident`).
 *
 * Refuses combining full replacement (`tags`) with incremental (`addTags`/`removeTags`) in one
 * write so intent stays unambiguous. Removing a tag that is absent is a clean no-op.
 */
export function applyTagMutation(
  existing: readonly string[] | undefined,
  mutation: {
    readonly tags?: readonly unknown[]
    readonly addTags?: readonly unknown[]
    readonly removeTags?: readonly unknown[]
  },
  subject: string,
): { readonly ok: true; readonly tags: string[] } | { readonly ok: false; readonly outcome: WorkOutcome<never> } {
  const hasReplace = mutation.tags !== undefined
  const hasIncremental = mutation.addTags !== undefined || mutation.removeTags !== undefined
  if (hasReplace && hasIncremental) {
    return {
      ok: false,
      outcome: {
        ok: false,
        reason: "invalid-target",
        detail: `${subject}: choose either full replacement (tags) or incremental changes (addTags/removeTags), not both.`,
      },
    }
  }

  if (hasReplace) {
    const checked = normalizeTagsInput(mutation.tags!, "tags")
    if (!checked.ok) {
      return { ok: false, outcome: tagsRefusal(checked.violations, subject) }
    }
    return { ok: true, tags: checked.tags }
  }

  const violations: InputViolation[] = []
  let toAdd: string[] = []
  let toRemove: string[] = []
  if (mutation.addTags !== undefined) {
    const checked = normalizeTagsInput(mutation.addTags, "addTags")
    if (!checked.ok) violations.push(...checked.violations)
    else toAdd = checked.tags
  }
  if (mutation.removeTags !== undefined) {
    const checked = normalizeTagsInput(mutation.removeTags, "removeTags")
    if (!checked.ok) violations.push(...checked.violations)
    else toRemove = checked.tags
  }
  if (violations.length > 0) {
    return { ok: false, outcome: tagsRefusal(violations, subject) }
  }

  const removeSet = new Set(toRemove)
  const next: string[] = []
  const seen = new Set<string>()
  for (const current of existing ?? []) {
    if (removeSet.has(current) || seen.has(current)) continue
    seen.add(current)
    next.push(current)
  }
  for (const added of toAdd) {
    if (removeSet.has(added) || seen.has(added)) continue
    seen.add(added)
    next.push(added)
  }
  return { ok: true, tags: next }
}

/** Build a structured `WorkOutcome` refusal for invalid tag values. */
export function tagsRefusal<T>(violations: readonly InputViolation[], subject: string): WorkOutcome<T> {
  return {
    ok: false,
    reason: "invalid-target",
    detail: `${subject}:\n${describeViolations(violations)}`,
    violations: [...violations],
  }
}

/**
 * Whether an item's tags satisfy a multi-tag `AND` filter.
 *
 * Matches when every requested tag is present on the item (identical to `matchesMemory`).
 */
export function matchesTagsFilter(
  itemTags: readonly string[] | undefined,
  filterTags: readonly string[] | undefined,
): boolean {
  if (!filterTags || filterTags.length === 0) return true
  const current = itemTags ?? []
  return filterTags.every((tag) => current.includes(tag))
}
