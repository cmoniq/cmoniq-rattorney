/**
 * Structured IDE-browser clickable UI deep-link builders for rattorney MCP tools (SRQ-CFG-013).
 *
 * Delegates directly to `@cmoniq/cmoniq-config` `buildToolUiLink()` so links are emitted only
 * when `rattorney`'s direct loopback `uiUrl` is registered in `cmoniq-tools.json`.
 */
import { buildToolUiLink, type ToolUiLink } from "@cmoniq/cmoniq-config"

const RATTORNEY_TOOL_KEY = "rattorney"

/** Build a clickable `?task=<id>&embed=pane` UI handoff link for a created task. */
export function buildRattorneyTaskUiLink(
  task: { readonly id: string; readonly shortId?: string; readonly title?: string },
  env?: NodeJS.ProcessEnv,
): ToolUiLink | undefined {
  const ref = task.shortId ?? task.id
  const label = task.title ? `Open task ${ref}: ${task.title}` : `Open task ${ref}`
  return buildToolUiLink(
    RATTORNEY_TOOL_KEY,
    { query: { task: ref }, label, moment: "task-created" },
    { env, embed: "pane" },
  )
}

/** Build a clickable `?incident=<id>&embed=pane` UI handoff link for a reported incident. */
export function buildRattorneyIncidentUiLink(
  incident: { readonly id: string; readonly title?: string },
  env?: NodeJS.ProcessEnv,
): ToolUiLink | undefined {
  const label = incident.title ? `Open incident: ${incident.title}` : `Open incident ${incident.id}`
  return buildToolUiLink(
    RATTORNEY_TOOL_KEY,
    { query: { incident: incident.id }, label, moment: "incident-reported" },
    { env, embed: "pane" },
  )
}

/** Build a clickable `?session=<id>&embed=pane` UI handoff link for a session clarification moment. */
export function buildRattorneyClarifyUiLink(
  sessionId: string,
  env?: NodeJS.ProcessEnv,
): ToolUiLink | undefined {
  const trimmed = sessionId.trim()
  if (!trimmed) return undefined
  const shortSession = trimmed.length > 14 ? `${trimmed.slice(0, 12)}…` : trimmed
  return buildToolUiLink(
    RATTORNEY_TOOL_KEY,
    { query: { session: trimmed }, label: `Review clarification in session ${shortSession}`, moment: "clarification-requested" },
    { env, embed: "pane" },
  )
}
