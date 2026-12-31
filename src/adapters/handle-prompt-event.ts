import type { Action, AgenticIde, PromptEvent, ToolHost } from "@cmoniq/cmoniq-ide-adapter"
import { DEFAULT_FEATURES, type FeaturesConfig } from "../charter/features.js"
import type { RequestContractEngine } from "../core/engine.js"
import type { MessageRecord } from "../core/model.js"
import { formatPassiveExpiryNotice } from "../core/no-reply-expiry.js"
import { distinctParentSessionId, parentSessionIdOfPromptEvent } from "../core/subagent-session.js"
import { refreshCleanSessionWorktree } from "../worktree/refresh-session-worktree.js"
import { promptDriftAdvisory } from "../worktree/worktree-overlaps.js"
import { standaloneContractCueText, type ContractPublicationInput } from "./contract-publisher.js"
import type { ContractRequirementFacts } from "./contract-state.js"
import { capturePriorAssistantReply } from "./handle-session-end.js"
import { clearRequirementSearches } from "./requirement-turn.js"
import type { ResolvedSessionCheckout } from "./session-contract-tool.js"

/**
 * The origin, the agentic IDE and every further field of a prompt, and - while
 * `promptProvenance` is enabled - the source of each field (SRQ-RAT-176).
 *
 * The text and the session have their own place on the message; every other value of the
 * event is a field of the message, as ide-adapter handed it over.
 */
function messageFieldsOf(event: PromptEvent, provenance: boolean, knownParentSessionId?: string) {
  const { kind: _kind, sessionId: _sessionId, prompt: _prompt, ide, origin, sources, ...fields } = event
  const enrichedFields =
    knownParentSessionId && fields.parentSessionId === undefined
      ? { ...fields, parentSessionId: knownParentSessionId }
      : fields
  return { origin, ide, fields: enrichedFields, ...(provenance ? { sources } : {}) }
}

/** Collaborators needed to record a prompt event and emit any drift/contract actions. */
export interface HandlePromptEventDeps {
  readonly engine: RequestContractEngine
  readonly host?: ToolHost
  readonly features?: FeaturesConfig
  readonly standaloneContractCue?: boolean | (() => boolean)
  readonly warnedOverlaps: Set<string>
  readonly priorIdleMs?: number
  /** Confirmed parent session id carried from `session.start` for child subagent sessions (`SRQ-RAT-227`). */
  readonly parentSessionId?: string
  readonly checkoutOf: (sessionId: string, explicit?: string) => Promise<ResolvedSessionCheckout>
  readonly requirementFacts: (sessionId: string, checkout: ResolvedSessionCheckout) => Promise<ContractRequirementFacts>
  readonly onPromptRecorded?: (sessionId: string, saved: MessageRecord, hadPriorRecords: boolean) => Promise<void> | void
  readonly publishContract?: (ide: AgenticIde, sessionId: string, input?: ContractPublicationInput) => Promise<void>
  /** Take the notices about a conflicting task that another session has claimed (`SRQ-RAT-225`). */
  readonly takeParallelWorkNotices?: (sessionId: string) => Promise<readonly Action[]>
  readonly onFailOpen?: (where: string, err: unknown) => void
}

/** Handle a `prompt` hook event: refresh clean worktree, record prompt, publish contract, emit optional cue. */
export async function handlePromptEvent(
  event: PromptEvent,
  deps: HandlePromptEventDeps,
): Promise<readonly Action[]> {
  const prompt = event.prompt.trim()
  if (!prompt) return []
  const fromProgram = event.origin === "program"
  const subagentParent =
    parentSessionIdOfPromptEvent(event) ?? distinctParentSessionId(deps.parentSessionId, event.sessionId)
  const suppressContractPrompt = fromProgram || subagentParent !== undefined
  if (!suppressContractPrompt) clearRequirementSearches(event.sessionId)
  let recordedUserPrompt = false
  const promptActions: Action[] = []
  try {
    const checkout = await deps.checkoutOf(event.sessionId, event.cwd)
    if (!suppressContractPrompt && checkout.facts && !checkout.facts.isPrimaryCheckout) {
      const refreshed = refreshCleanSessionWorktree(checkout.dir)
      if (!refreshed.refreshed) {
        const driftNotice = promptDriftAdvisory({
          sessionId: event.sessionId,
          repoRoot: checkout.repoRoot,
          warned: deps.warnedOverlaps,
        })
        if (driftNotice) promptActions.push({ kind: "say", text: driftNotice })
      }
    }
    if (!suppressContractPrompt) await capturePriorAssistantReply(deps.engine, deps.host, event.sessionId)
    const hadPrior = deps.onPromptRecorded ? (await deps.engine.viewSession(event.sessionId)).length > 0 : false
    const saved = await deps.engine.recordPrompt({
      session: event.sessionId,
      prompt,
      repo: checkout.repoRoot,
      branch: checkout.facts?.branch,
      repoCommon: checkout.facts?.repoCommon,
      ...messageFieldsOf(event, deps.features?.promptProvenance ?? DEFAULT_FEATURES.promptProvenance, subagentParent),
      ...(deps.priorIdleMs !== undefined
        ? { expireOptions: { readSessionIdleMs: () => deps.priorIdleMs } }
        : {}),
    })
    if (suppressContractPrompt) return []
    recordedUserPrompt = true
    const noticed = await deps.engine.consumeNoReplyNotices(event.sessionId, saved.received)
    const expiryNotice = formatPassiveExpiryNotice(noticed)
    if (expiryNotice) promptActions.push({ kind: "say", text: expiryNotice })
    promptActions.push(...((await deps.takeParallelWorkNotices?.(event.sessionId)) ?? []))
    await deps.onPromptRecorded?.(event.sessionId, saved, hadPrior)
    await deps.publishContract?.(event.ide, event.sessionId, {
      current: saved,
      requirements: await deps.requirementFacts(event.sessionId, checkout),
      wakeupSignals: { prompt, turnKey: saved.id },
    })
  } catch (err) {
    deps.onFailOpen?.("prompt", err)
  }
  const cueActive =
    typeof deps.standaloneContractCue === "function"
      ? deps.standaloneContractCue()
      : deps.standaloneContractCue === true
  if (recordedUserPrompt && cueActive) {
    promptActions.push({ kind: "say", text: standaloneContractCueText(event.sessionId) })
  }
  return promptActions
}
