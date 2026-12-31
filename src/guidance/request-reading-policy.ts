import {
  formatFocusMenu,
  readAbilityCatalogWithProfiles,
  type AbilityCatalog,
} from "@cmoniq/cmoniq-ide-adapter"

/**
 * Rattorney-owned four-ears request-reading guidance policy (`t-cb3a7c`).
 *
 * Decides when the reading cue is due (`phase === "reading"` and not chat-only) and computes the
 * bounded dynamic facts (`recordLine`, `focusLine`, `sessionHint`, `focusMenu`) that hydrate the
 * compiled `rattorney/request-reading` contribution templates without leaking raw user prompts.
 */

/** Max rendered length of `formatFocusMenu(catalog)` eligible for inline inclusion on Turn 1. */
export const MAX_INLINE_FOCUS_MENU_CHARS = 240

/** Minimal contract slice needed to decide request-reading eligibility. */
export interface RequestReadingPolicyInput {
  readonly phase: string
  readonly isChatOnly: boolean
  readonly sessionId?: string
  readonly catalog?: AbilityCatalog
  readonly env?: NodeJS.ProcessEnv
}

/** Bounded dynamic facts matching `rattorney/request-reading` compiled `factKeys`. */
export interface RequestReadingFacts {
  readonly recordLine: string
  readonly focusLine: string
  readonly sessionHint: string
  readonly focusMenu: string
}

/** Owner policy decision for `rattorney/request-reading`. */
export type RequestReadingDecision =
  | { readonly action: "publish"; readonly facts: RequestReadingFacts }
  | { readonly action: "withdraw"; readonly reason: string }

/** Extract the bare session id from a service session key (`<program>/<session>`) or bare id. */
export function bareSessionId(sessionKeyOrId: string | undefined): string | undefined {
  const trimmed = sessionKeyOrId?.trim()
  if (!trimmed) return undefined
  const slash = trimmed.indexOf("/")
  return slash >= 0 ? trimmed.slice(slash + 1).trim() || undefined : trimmed
}

/** Format the inline focus catalog menu only when compact enough to stay within budget. */
export function inlineFocusMenuOf(catalog: AbilityCatalog | undefined): string | undefined {
  if (!catalog || catalog.abilities.length === 0) return undefined
  const menu = formatFocusMenu(catalog)
  return menu.length <= MAX_INLINE_FOCUS_MENU_CHARS ? menu : undefined
}

/** Evaluate whether `rattorney/request-reading` should be published or withdrawn for this contract state. */
export function evaluateRequestReadingGuidance(
  input: RequestReadingPolicyInput | undefined,
): RequestReadingDecision {
  if (!input) return { action: "withdraw", reason: "no open contract record" }
  if (input.isChatOnly) return { action: "withdraw", reason: "chat-only turn requires no reading cue" }
  if (input.phase !== "reading") {
    return { action: "withdraw", reason: `contract phase is "${input.phase}", not "reading"` }
  }

  const sid = bareSessionId(input.sessionId)
  const catalog = input.catalog ?? (input.env ? readAbilityCatalogWithProfiles(input.env) : undefined)
  const hasCatalog = Boolean(catalog && catalog.abilities.length > 0)
  const inlineMenu = inlineFocusMenuOf(catalog)

  const recordLine = sid
    ? `- Record with \`read_request\` using session \`${sid}\` (omit \`prompt\`; or \`rattorney request reading --session ${sid} --json '...'\`).`
    : "- Record with `read_request` (or `rattorney request reading --session <id> --json '...'`)."
  const focusLine = inlineMenu
    ? `- \`focus\` (required before writes when editing): pass \`focus\` atomically on \`read_request\` (\`profile\`, \`abilities\`, or \`none: true\` for trivial edits) to avoid a write refusal — otherwise call \`focus_work\` before the first write. ${inlineMenu}`
    : hasCatalog
      ? "- `focus` (required before writes when editing): pass `focus` atomically on `read_request` (`profile`, `abilities`, or `none: true` for trivial edits; see `focus_work` for available options) — otherwise call `focus_work` before the first write."
      : "- `focus` (optional): when editing, pass `focus` atomically on `read_request` (e.g. `abilities`, `profile`, or `none: true` for trivial edits) — otherwise call `focus_work` before the first write."

  return {
    action: "publish",
    facts: {
      recordLine,
      focusLine,
      sessionHint: sid ? ` with session \`${sid}\` (omit \`prompt\`)` : "",
      focusMenu: inlineMenu ? ` (${inlineMenu})` : "",
    },
  }
}
