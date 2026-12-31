import type { InputRule, InputViolation } from "./input-patterns.js"

/**
 * Pure single-source input rules and validators for generic external task links (`SRQ-RAT-229`).
 *
 * Leaf module (zero runtime imports from `work-model.ts` or `store/`) so `input-patterns.ts`
 * can import `TASK_LINK_INPUT_RULES` without circular initialization.
 */

export const TASK_LINK_KINDS = ["pr", "review", "ci", "doc", "other"] as const
export type TaskLinkKind = (typeof TASK_LINK_KINDS)[number]

export const TASK_LINK_STATES = ["open", "pending", "approved", "merged", "closed", "failed"] as const
export type TaskLinkState = (typeof TASK_LINK_STATES)[number]

export const MAX_TASK_LINKS = 20
export const TASK_LINK_KEY_MAX_LENGTH = 64
export const TASK_LINK_LABEL_MAX_LENGTH = 120
export const TASK_LINK_URL_MAX_LENGTH = 2048
export const TASK_LINK_KEY_PATTERN = "^[a-z0-9][a-z0-9._:-]{0,63}$"
const TASK_LINK_KEY_RE = new RegExp(TASK_LINK_KEY_PATTERN)
const WHITESPACE_RE = /\s/

export const ALLOWED_TASK_LINK_KEYS = ["key", "kind", "label", "url", "state"] as const
const ALLOWED_TASK_LINK_KEY_SET = new Set<string>(ALLOWED_TASK_LINK_KEYS)

export const TASK_LINK_KEYS_RULE: InputRule = {
  field: "links",
  rule: `only recognized task link keys are allowed: ${ALLOWED_TASK_LINK_KEYS.join(", ")}`,
  example: '{"key":"pr-42","kind":"pr","label":"PR #42","url":"https://git.example/org/repo/pulls/42","state":"open"}',
}

export const TASK_LINK_KEY_RULE: InputRule = {
  field: "links[].key",
  source: TASK_LINK_KEY_PATTERN,
  maxLength: TASK_LINK_KEY_MAX_LENGTH,
  rule: `matches ${TASK_LINK_KEY_PATTERN} (1 to ${TASK_LINK_KEY_MAX_LENGTH} trimmed characters without slashes or whitespace)`,
  example: "pr-42",
}

export const TASK_LINK_KIND_RULE: InputRule = {
  field: "links[].kind",
  rule: `must be one of: ${TASK_LINK_KINDS.join(", ")}`,
  example: "pr",
}

export const TASK_LINK_LABEL_RULE: InputRule = {
  field: "links[].label",
  maxLength: TASK_LINK_LABEL_MAX_LENGTH,
  rule: `non-empty trimmed string of 1 to ${TASK_LINK_LABEL_MAX_LENGTH} characters without NUL bytes`,
  example: "PR #42",
}

export const TASK_LINK_URL_RULE: InputRule = {
  field: "links[].url",
  maxLength: TASK_LINK_URL_MAX_LENGTH,
  rule: `valid http:// or https:// URL of 1 to ${TASK_LINK_URL_MAX_LENGTH} characters without NUL bytes or whitespace`,
  example: "https://git.example/org/repo/pulls/42",
}

export const TASK_LINK_STATE_RULE: InputRule = {
  field: "links[].state",
  rule: `optional state must be one of: ${TASK_LINK_STATES.join(", ")}`,
  example: "open",
}

export const TASK_LINK_LIMIT_RULE: InputRule = {
  field: "links",
  rule: `a task may hold at most ${MAX_TASK_LINKS} distinct external links`,
  example: "Remove an obsolete link key before adding another.",
}

export const TASK_LINK_INPUT_RULES: readonly InputRule[] = [
  TASK_LINK_KEYS_RULE,
  TASK_LINK_KEY_RULE,
  TASK_LINK_KIND_RULE,
  TASK_LINK_LABEL_RULE,
  TASK_LINK_URL_RULE,
  TASK_LINK_STATE_RULE,
  TASK_LINK_LIMIT_RULE,
]

/** Stored external link entry on a task (`Task.links[]`). */
export interface TaskLink {
  readonly key: string
  readonly kind: TaskLinkKind
  readonly label: string
  readonly url: string
  readonly state?: TaskLinkState
  readonly updatedAt: string
}

/** Caller input for upserting one external link on a task. */
export interface TaskLinkInput {
  readonly key: string
  readonly kind: TaskLinkKind
  readonly label: string
  readonly url: string
  readonly state?: TaskLinkState
}

/** Deep-copy a task's links list so callers cannot mutate stored records. */
export function cloneTaskLinks(links: readonly TaskLink[] | undefined): TaskLink[] {
  return links ? links.map((link) => ({ ...link })) : []
}

/** Strictly validate an external HTTP(S) URL (rejecting `javascript:`, `data:`, `file:`, etc.). */
export function isSafeHttpUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > TASK_LINK_URL_MAX_LENGTH) return false
  if (raw.includes("\0") || WHITESPACE_RE.test(raw)) return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
}

function violation(rule: InputRule, value: unknown): InputViolation {
  return {
    field: rule.field,
    value: typeof value === "string" ? value : JSON.stringify(value),
    rule: rule.rule,
    example: rule.example,
  }
}

/** Validate one link key string (used for both upserts and removals). */
export function validateTaskLinkKey(
  raw: unknown,
): { readonly ok: true; readonly key: string } | { readonly ok: false; readonly detail: string; readonly violations: readonly InputViolation[] } {
  if (typeof raw !== "string") {
    const v = violation(TASK_LINK_KEY_RULE, raw)
    return {
      ok: false,
      detail: `Invalid link key: ${TASK_LINK_KEY_RULE.rule} (e.g. "${TASK_LINK_KEY_RULE.example}").`,
      violations: [v],
    }
  }
  const trimmed = raw.trim()
  if (!TASK_LINK_KEY_RE.test(trimmed)) {
    const v = violation(TASK_LINK_KEY_RULE, trimmed)
    return {
      ok: false,
      detail: `Invalid link key "${trimmed}": ${TASK_LINK_KEY_RULE.rule} (e.g. "${TASK_LINK_KEY_RULE.example}").`,
      violations: [v],
    }
  }
  return { ok: true, key: trimmed }
}

/** Validate one link upsert input against the strict field allowlist and HTTP(S) URL guard. */
export function validateTaskLinkInput(
  raw: unknown,
  pathKey?: string,
): { readonly ok: true; readonly link: TaskLinkInput } | { readonly ok: false; readonly detail: string; readonly violations: readonly InputViolation[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    const v = violation(TASK_LINK_KEYS_RULE, raw)
    return {
      ok: false,
      detail: `Invalid link payload: expected an object with ${ALLOWED_TASK_LINK_KEYS.join(", ")} (e.g. ${TASK_LINK_KEYS_RULE.example}).`,
      violations: [v],
    }
  }
  const obj = raw as Record<string, unknown>
  const unknownKeys = Object.keys(obj).filter((k) => !ALLOWED_TASK_LINK_KEY_SET.has(k))
  if (unknownKeys.length > 0) {
    const v = violation(TASK_LINK_KEYS_RULE, unknownKeys.join(", "))
    return {
      ok: false,
      detail: `Unknown task link field(s): ${unknownKeys.join(", ")}. ${TASK_LINK_KEYS_RULE.rule}.`,
      violations: [v],
    }
  }

  let effectiveKeyRaw: unknown = obj.key
  if (pathKey !== undefined) {
    if (obj.key !== undefined && (typeof obj.key !== "string" || obj.key.trim() !== pathKey.trim())) {
      const v = violation(TASK_LINK_KEY_RULE, obj.key)
      return {
        ok: false,
        detail: `Link body key "${String(obj.key)}" does not match path key "${pathKey.trim()}". Omit body key or match the path key.`,
        violations: [v],
      }
    }
    effectiveKeyRaw = pathKey
  }
  const checkedKey = validateTaskLinkKey(effectiveKeyRaw)
  if (!checkedKey.ok) return checkedKey

  const rawKind = typeof obj.kind === "string" ? obj.kind.trim() : obj.kind
  if (typeof rawKind !== "string" || !(TASK_LINK_KINDS as readonly string[]).includes(rawKind)) {
    const v = violation(TASK_LINK_KIND_RULE, obj.kind)
    return {
      ok: false,
      detail: `Invalid links[].kind "${String(obj.kind)}": ${TASK_LINK_KIND_RULE.rule}.`,
      violations: [v],
    }
  }

  if (typeof obj.label !== "string" || obj.label.includes("\0")) {
    const v = violation(TASK_LINK_LABEL_RULE, obj.label)
    return {
      ok: false,
      detail: `Invalid links[].label: ${TASK_LINK_LABEL_RULE.rule} (e.g. "${TASK_LINK_LABEL_RULE.example}").`,
      violations: [v],
    }
  }
  const label = obj.label.trim()
  if (label.length === 0 || label.length > TASK_LINK_LABEL_MAX_LENGTH) {
    const v = violation(TASK_LINK_LABEL_RULE, label)
    return {
      ok: false,
      detail: `Invalid links[].label: ${TASK_LINK_LABEL_RULE.rule} (e.g. "${TASK_LINK_LABEL_RULE.example}").`,
      violations: [v],
    }
  }

  if (typeof obj.url !== "string" || !isSafeHttpUrl(obj.url.trim())) {
    const v = violation(TASK_LINK_URL_RULE, obj.url)
    return {
      ok: false,
      detail: `Invalid links[].url "${String(obj.url)}": ${TASK_LINK_URL_RULE.rule} (e.g. "${TASK_LINK_URL_RULE.example}").`,
      violations: [v],
    }
  }
  const url = obj.url.trim()

  let state: TaskLinkState | undefined
  if (obj.state !== undefined) {
    const rawState = typeof obj.state === "string" ? obj.state.trim() : obj.state
    if (typeof rawState !== "string" || !(TASK_LINK_STATES as readonly string[]).includes(rawState)) {
      const v = violation(TASK_LINK_STATE_RULE, obj.state)
      return {
        ok: false,
        detail: `Invalid links[].state "${String(obj.state)}": ${TASK_LINK_STATE_RULE.rule}.`,
        violations: [v],
      }
    }
    state = rawState as TaskLinkState
  }

  return {
    ok: true,
    link: {
      key: checkedKey.key,
      kind: rawKind as TaskLinkKind,
      label,
      url,
      ...(state !== undefined ? { state } : {}),
    },
  }
}

/** Apply validated upsert and removal operations onto a task's links list, enforcing `MAX_TASK_LINKS`. */
export function applyTaskLinksPatch(
  existing: readonly TaskLink[] | undefined,
  ops: {
    readonly upsertLinks?: readonly unknown[]
    readonly removeLinkKeys?: readonly unknown[]
  },
  updatedAt: string,
): { readonly ok: true; readonly links: TaskLink[] | undefined } | { readonly ok: false; readonly detail: string; readonly violations: readonly InputViolation[] } {
  const removeKeys: string[] = []
  if (ops.removeLinkKeys !== undefined) {
    if (!Array.isArray(ops.removeLinkKeys)) {
      const v = violation(TASK_LINK_KEY_RULE, ops.removeLinkKeys)
      return { ok: false, detail: "removeLinkKeys must be an array of link keys.", violations: [v] }
    }
    for (const rawKey of ops.removeLinkKeys) {
      const checked = validateTaskLinkKey(rawKey)
      if (!checked.ok) return checked
      removeKeys.push(checked.key)
    }
  }

  const validatedUpserts: TaskLinkInput[] = []
  if (ops.upsertLinks !== undefined) {
    if (!Array.isArray(ops.upsertLinks)) {
      const v = violation(TASK_LINK_KEYS_RULE, ops.upsertLinks)
      return { ok: false, detail: "upsertLinks must be an array of task link objects.", violations: [v] }
    }
    for (const rawLink of ops.upsertLinks) {
      const checked = validateTaskLinkInput(rawLink)
      if (!checked.ok) return checked
      validatedUpserts.push(checked.link)
    }
  }

  const removeSet = new Set(removeKeys)
  const next: TaskLink[] = (existing ?? [])
    .filter((entry) => !removeSet.has(entry.key))
    .map((entry) => ({ ...entry }))

  for (const link of validatedUpserts) {
    const idx = next.findIndex((entry) => entry.key === link.key)
    const stamped: TaskLink = {
      key: link.key,
      kind: link.kind,
      label: link.label,
      url: link.url,
      ...(link.state !== undefined ? { state: link.state } : {}),
      updatedAt,
    }
    if (idx >= 0) {
      next[idx] = stamped
    } else {
      if (next.length >= MAX_TASK_LINKS) {
        const v = violation(TASK_LINK_LIMIT_RULE, link.key)
        return {
          ok: false,
          detail: `Cannot add link "${link.key}": ${TASK_LINK_LIMIT_RULE.rule}. ${TASK_LINK_LIMIT_RULE.example}`,
          violations: [v],
        }
      }
      next.push(stamped)
    }
  }

  return { ok: true, links: next.length > 0 ? next : undefined }
}
