import type { Action, AgenticIde, Event } from "@cmoniq/cmoniq-ide-adapter"
import type { RequestContractEngine } from "../core/engine.js"
import { detectRequirementSearch } from "../core/requirement-search.js"
import { isSubagentFinishTool } from "../core/subagent-session.js"
import { toolChangesSomething } from "../core/write-detect.js"
import type { ContractPublicationInput, ContractWakeupSignals } from "./contract-publisher.js"
import type { ContractRequirementFacts } from "./contract-state.js"
import { FOCUS_TOOLS, REQUEST_TOOLS, bareAttorneyToolName } from "./opencode-tool-names.js"
import { readMatchCount, recordRequirementMatches } from "./requirement-turn.js"
import { resolveToolAfterWrites } from "./resolve-written-paths.js"
import type { ResolvedSessionCheckout } from "./session-contract-tool.js"

type ToolAfterEvent = Extract<Event, { kind: "tool.after" }>

/** Collaborators needed to record requirement matches and written paths after a tool finishes. */
export interface HandleToolAfterDeps {
  readonly engine: RequestContractEngine
  readonly checkoutOf: (sessionId: string, explicit?: string) => Promise<ResolvedSessionCheckout>
  readonly requirementFacts: (sessionId: string, checkout: ResolvedSessionCheckout) => Promise<ContractRequirementFacts>
  readonly publishContract?: (ide: AgenticIde, sessionId: string, input?: ContractPublicationInput) => Promise<void>
  readonly publishWakeups?: (ide: AgenticIde, sessionId: string, signals?: ContractWakeupSignals) => Promise<void>
  readonly parentSessionId?: string
  readonly log?: (line: string) => void
  readonly onFailOpen?: (where: string, err: unknown) => void
}

/** Handle a `tool.after` hook event: record requirement match counts, written paths, and publish contract state. */
export async function handleToolAfter(
  event: ToolAfterEvent,
  deps: HandleToolAfterDeps,
): Promise<readonly Action[]> {
  const tool = event.tool ?? ""
  // The number of matches of the search that just finished: the result of the call
  // carries it, and the search it belongs to is the last one of the turn.
  const searchInput: Record<string, unknown> = {
    ...(event.command ? { command: event.command } : {}),
  }
  if (detectRequirementSearch(tool, searchInput)) {
    const matches = readMatchCount(event.result)
    if (matches !== undefined) recordRequirementMatches(event.sessionId, matches)
  }
  if (isSubagentFinishTool(tool)) {
    try {
      const concluded = await deps.engine.concludeSubagentOpenRequests({
        session: event.sessionId,
        parentSessionId: deps.parentSessionId,
        trigger: "finish-tool",
      })
      if (concluded.length > 0) {
        deps.log?.(
          `rattorney: subagent finish concluded ${concluded.length} unvalidated request(s) session_id=${event.sessionId} parent_session_id=${concluded[0]!.parentSessionId}`,
        )
        const checkout = await deps.checkoutOf(event.sessionId, event.cwd)
        await deps.publishContract?.(event.ide, event.sessionId, {
          requirements: await deps.requirementFacts(event.sessionId, checkout),
        })
      }
    } catch (err) {
      deps.onFailOpen?.("execute.after.subagent-finish", err)
    }
    return []
  }
  if (REQUEST_TOOLS.has(bareAttorneyToolName(tool)) || FOCUS_TOOLS.has(bareAttorneyToolName(tool))) return []
  const input: Record<string, unknown> = {
    ...(event.path ? { path: event.path } : {}),
    ...(event.command ? { command: event.command } : {}),
  }
  const hasGitChangedPaths = Array.isArray(event.changedPaths) && event.changedPaths.length > 0
  if (!toolChangesSomething(tool, input) && !hasGitChangedPaths) {
    if (deps.publishWakeups && (event.command || event.path)) {
      try {
        await deps.publishWakeups(event.ide, event.sessionId, {
          ...(event.command ? { command: event.command } : {}),
          ...(event.path ? { paths: [event.path] } : {}),
        })
      } catch (err) {
        deps.onFailOpen?.("execute.after.wakeups", err)
      }
    }
    return []
  }
  try {
    const checkout = await deps.checkoutOf(event.sessionId, event.cwd)
    const { relatives, lastWritePaths } = resolveToolAfterWrites({
      tool,
      input,
      cwd: checkout.dir,
      repoRoot: checkout.repoRoot,
      changedPaths: event.changedPaths,
    })
    if (relatives.length === 0 && lastWritePaths.length === 0) {
      if (deps.publishWakeups && (event.command || event.path)) {
        await deps.publishWakeups(event.ide, event.sessionId, {
          ...(event.command ? { command: event.command } : {}),
          ...(event.path ? { paths: [event.path] } : {}),
        })
      }
      return []
    }
    if (relatives.length > 0) await deps.engine.recordWrittenPaths(event.sessionId, [...relatives])
    const wakeupPaths = [
      ...(event.path ? [event.path] : []),
      ...relatives,
      ...lastWritePaths,
    ]
    await deps.publishContract?.(event.ide, event.sessionId, {
      requirements: await deps.requirementFacts(event.sessionId, checkout),
      ...(lastWritePaths.length > 0 ? { lastWrite: { at: new Date().toISOString(), paths: [...lastWritePaths] } } : {}),
      wakeupSignals: {
        ...(event.command ? { command: event.command } : {}),
        ...(wakeupPaths.length > 0 ? { paths: wakeupPaths } : {}),
      },
    })
  } catch (err) {
    // Best-effort tracking on store outage.
    deps.onFailOpen?.("execute.after", err)
  }
  return []
}
