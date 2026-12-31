import { isShellTool, shellCommandOf, type Event } from "@cmoniq/cmoniq-ide-adapter"
import { renewSessionLeases } from "../core/session-lease-renewal.js"
import type { Store } from "../store/types.js"
import { WORK_TOOLS, bareAttorneyToolName } from "./opencode-tool-names.js"

/**
 * The longest time without a lookup. A claim that another process made for the session, for
 * example a script, is noticed after this time at the latest.
 */
const MAX_LOOKUP_GAP_MS = 5 * 60 * 1000

/** The pause after a lookup that failed, so that a store that is down does not slow every call. */
const RETRY_GAP_MS = 60 * 1000

/**
 * Keeps the leases of a working session alive (SRQ-RAT-215).
 *
 * The store is asked only when a renewal can be due: the keeper remembers per session when that
 * is, and forgets it when the session itself uses a task tool or a rattorney command.
 */
export class LeaseKeeper {
  private readonly nextLookupMs = new Map<string, number>()

  constructor(private readonly store: Store) {}

  /** Handle one event of a session; only prompts and tool calls show that the session is at work. */
  async onEvent(event: Event): Promise<void> {
    if (event.kind === "session.end") this.nextLookupMs.delete(event.sessionId)
    if (event.kind !== "prompt" && event.kind !== "tool.before" && event.kind !== "tool.after") return
    if (event.kind === "tool.after" && mayChangeClaims(event)) this.nextLookupMs.delete(event.sessionId)

    const nowMs = Date.now()
    if (nowMs <= (this.nextLookupMs.get(event.sessionId) ?? Number.NEGATIVE_INFINITY)) return
    // Set before the lookup: parallel calls of the session ask once, and a failure waits.
    this.nextLookupMs.set(event.sessionId, nowMs + RETRY_GAP_MS)
    const nextDueMs = await renewSessionLeases(this.store, event.sessionId, nowMs)
    this.nextLookupMs.set(event.sessionId, Math.min(nextDueMs ?? Number.POSITIVE_INFINITY, nowMs + MAX_LOOKUP_GAP_MS))
  }
}

/** Whether a finished tool call may have claimed, renewed or released a task. */
function mayChangeClaims(event: Extract<Event, { kind: "tool.after" }>): boolean {
  if (WORK_TOOLS.has(bareAttorneyToolName(event.tool))) return true
  if (!isShellTool(event.tool)) return false
  return (event.command ?? shellCommandOf(event.input ?? {})).includes("rattorney")
}
