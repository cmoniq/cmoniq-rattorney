/**
 * The request-contract session hooks as a tool of the agentic IDE adapter interface.
 *
 * Moves prompt recording, write-gate + main/checkout/scope enforcement, written-path
 * tracking, and contract-state publication to rizzstructions behind `ide-adapter`
 * so OpenCode, Claude Code, and Antigravity share one implementation (SRQ-RAT-002, 017, 072, 075, 139).
 */

import type { Action, AgenticIde, Event, Tool, ToolHost } from "@cmoniq/cmoniq-ide-adapter"
import type { FeaturesConfig } from "../charter/features.js"
import { resolveCheckoutGuardMode, type CheckoutGuardMode } from "../core/checkout-guard.js"
import { RequestContractEngine } from "../core/engine.js"
import { resolveGuardMode, type GuardMode, type WorktreeFacts } from "../core/main-guard.js"
import type { MessageRecord } from "../core/model.js"
import { detectRequirementSearch } from "../core/requirement-search.js"
import { distinctParentSessionId, parentSessionIdOfPromptEvent } from "../core/subagent-session.js"
import { toolChangesSomething } from "../core/write-detect.js"
import { readCheckoutGuardMode, readWorktreeFacts } from "../hooks/git.js"
import { createGitConfigCache, createWorktreeFactsCache } from "../hooks/git-facts-cache.js"
import type { Store } from "../store/types.js"
import type { ContractPublicationInput, ContractWakeupSignals } from "./contract-publisher.js"
import type { ContractRequirementFacts } from "./contract-state.js"
import { requirementFactsOf } from "./contract-requirement-facts.js"
import { evaluateWriteGates } from "./evaluate-write-gates.js"
import { handlePromptEvent } from "./handle-prompt-event.js"
import { endsOnlyTheTurn, handleSessionEnd } from "./handle-session-end.js"
import { handleToolAfter } from "./handle-tool-after.js"
import { clearDeferredWakeupState } from "../guidance/deferred-wakeup-policy.js"
import { keepSignOfLife } from "./keep-sign-of-life.js"
import { readSessionIdleMs } from "../worktree/session-activity.js"
import { LeaseKeeper } from "./lease-keeper.js"
import { takeParallelWorkNotices } from "./parallel-work-notices.js"
import { recordSessionRequirementLookup } from "./session-requirement-gate.js"
import { createSessionWarningStore } from "./session-warning-store.js"
import { unrecordedShellCommand } from "./shell-command-message.js"
import { CONTAINER_TOOLS, FOCUS_TOOLS, MEMORY_TOOLS, REQUEST_TOOLS, bareAttorneyToolName } from "./opencode-tool-names.js"

/** Resolved checkout directory, repository root, and git worktree facts for one session step. */
export interface ResolvedSessionCheckout {
  readonly dir: string
  readonly repoRoot: string
  readonly facts?: WorktreeFacts
}

/** Dependencies of the IDE-agnostic session contract tool. */
export interface SessionContractToolDeps {
  readonly engine: RequestContractEngine
  readonly store: Store
  /** Whether request-contract hooks are active (defaults to `true`). */
  readonly enabled?: boolean
  /** Emit a 1-line prompt cue when rizzstructions is not active to prevent Turn 1 blind write blocks. */
  readonly standaloneContractCue?: boolean | (() => boolean)
  /** The features of the charter - the facts about the requirements follow them. */
  readonly features?: FeaturesConfig
  /** Optional environment override for work-focus catalog and focus-state lookup (tests). */
  readonly focusEnv?: NodeJS.ProcessEnv
  /** Optional state directory to persist per-session guard warnings across daemon respawns. */
  readonly warningStateDir?: string
  /** Optional state directory for the signs of life of the sessions, which the worktree cleanup reads. */
  readonly activityStateDir?: string
  readonly defaultCwd?: string
  readonly resolveFacts?: (dir: string) => WorktreeFacts | undefined
  readonly resolveCheckout?: (sessionId: string, explicitCwd?: string) => Promise<ResolvedSessionCheckout>
  readonly guardMode?: (repoRoot: string) => GuardMode
  readonly checkoutGuardMode?: (facts: WorktreeFacts | undefined, worktreeDeclared?: boolean) => CheckoutGuardMode
  readonly publishContract?: (ide: AgenticIde, sessionId: string, input?: ContractPublicationInput) => Promise<void>
  readonly publishWakeups?: (ide: AgenticIde, sessionId: string, signals?: ContractWakeupSignals) => Promise<void>
  readonly recoverRecordIfMissing?: (sessionId: string) => Promise<MessageRecord | undefined>
  readonly onPromptRecorded?: (sessionId: string, saved: MessageRecord, hadPriorRecords: boolean) => Promise<void> | void
  readonly onFailOpen?: (where: string, err: unknown) => void
  readonly log?: (line: string) => void
  readonly findProcessInside?: (path: string) => string | undefined
}

/** Build the IDE-agnostic rattorney session contract tool. */
export function createSessionContractTool(deps: SessionContractToolDeps): Tool {
  const sessionCwd = new Map<string, string>()
  const subagentParents = new Map<string, string>()
  const warnings = createSessionWarningStore(deps.warningStateDir)
  /** Nothing else of a step waits for these notices: a store that does not answer costs only them. */
  const parallelWorkNotices = (sessionId: string): Promise<Action[]> =>
    takeParallelWorkNotices(deps.store, sessionId, warnings).catch((err) => {
      deps.onFailOpen?.("parallel-work", err)
      return []
    })
  const warnedOverlaps = new Set<string>()
  const repairedRecords = new Set<string>()
  const leaseKeeper = new LeaseKeeper(deps.store)
  // The host of the agentic IDE: the interface hands it to the tool, and it knows where the
  // session works.
  let host: ToolHost | undefined

  const resolveFacts = deps.resolveFacts ?? createWorktreeFactsCache(readWorktreeFacts)
  const gitConfig = createGitConfigCache()
  const guardModeOf =
    deps.guardMode ??
    ((repoRoot: string, repoCommon?: string) =>
      resolveGuardMode({
        env: process.env.RATTORNEY_GUARD_MAIN,
        local: gitConfig.getLocal(repoRoot, repoCommon, "rattorney.guardMainBranch"),
        global: gitConfig.getGlobal("rattorney.guardMainBranch"),
      }))
  const checkoutGuardModeOf =
    deps.checkoutGuardMode ??
    ((facts: WorktreeFacts | undefined, worktreeDeclared?: boolean) =>
      resolveCheckoutGuardMode({
        env: process.env.RATTORNEY_GUARD_CHECKOUT,
        perCheckout: facts ? readCheckoutGuardMode(facts.gitDir) : "",
        config: facts ? gitConfig.getLocal(facts.repoRoot, facts.repoCommon, "rattorney.guardCheckout") : "",
        worktreeDeclared,
      }))

  /** Resolve the session's active working directory (worktree preferred over server cwd). */
  const cwdOf = async (sessionId: string, explicit?: string): Promise<string> => {
    const given = explicit?.trim()
    const hosted = given ? undefined : await host?.resolveSessionDirectory(sessionId)
    const dir = given || hosted?.trim() || sessionCwd.get(sessionId) || deps.defaultCwd || process.cwd()
    sessionCwd.set(sessionId, dir)
    return dir
  }

  const checkoutOf = async (sessionId: string, explicit?: string): Promise<ResolvedSessionCheckout> => {
    if (deps.resolveCheckout) return deps.resolveCheckout(sessionId, explicit)
    const dir = await cwdOf(sessionId, explicit)
    const facts = resolveFacts(dir)
    return { dir, repoRoot: facts?.repoRoot ?? dir, facts }
  }

  /**
   * The facts about the requirements of the workspace of the session.
   *
   * The service that holds the contract state decides what is due for the session, and the
   * facts about the requirements are part of that: the workspace registers its requirements
   * in Reqcoon, the agent looked at them in this turn or did not, and the claimed task of the
   * session holds a requirement context or does not (SRQ-RIZ-075).
   */
  const requirementFacts = async (
    sessionId: string,
    checkout: ResolvedSessionCheckout,
  ): Promise<ContractRequirementFacts> =>
    await requirementFactsOf({ sessionId, repoRoot: checkout.repoRoot, engine: deps.engine, features: deps.features, env: deps.focusEnv })

  const contractTool: Tool = {
    id: "rattorney-session-contract",

    attach(next: ToolHost): void {
      host = next
    },

    async handle(event: Event): Promise<readonly Action[]> {
      if (deps.enabled === false) {
        if (deps.features?.tasks !== false && deps.publishWakeups) {
          try {
            if (event.kind === "prompt" && event.origin !== "program") {
              const prompt = event.prompt.trim()
              if (prompt) await deps.publishWakeups(event.ide, event.sessionId, { prompt, advanceTurn: true })
            } else if (event.kind === "tool.after") {
              const paths = [
                ...(event.path ? [event.path] : []),
                ...(Array.isArray(event.changedPaths) ? event.changedPaths : []),
              ]
              if (event.command || paths.length > 0) {
                await deps.publishWakeups(event.ide, event.sessionId, {
                  ...(event.command ? { command: event.command } : {}),
                  ...(paths.length > 0 ? { paths } : {}),
                })
              }
            } else if (event.kind === "session.end" && !endsOnlyTheTurn(event.ide, event.reason)) {
              clearDeferredWakeupState(event.ide, event.sessionId, deps.focusEnv)
            }
          } catch (err) {
            deps.onFailOpen?.("deferred-wakeup", err)
          }
        }
        return []
      }
      let priorIdleMs: number | undefined
      try {
        if (deps.activityStateDir) {
          if (event.kind === "prompt" && event.origin !== "program") {
            priorIdleMs = readSessionIdleMs(deps.activityStateDir, event.sessionId, Date.now())
          }
          keepSignOfLife(deps.activityStateDir, event)
        }
      } catch (err) {
        deps.onFailOpen?.("session-activity", err)
      }
      try {
        await leaseKeeper.onEvent(event)
      } catch (err) {
        deps.onFailOpen?.("lease-renewal", err)
      }

      if (event.kind === "session.start") {
        if (event.cwd) sessionCwd.set(event.sessionId, event.cwd)
        const parent = distinctParentSessionId(event.parentSessionId, event.sessionId)
        if (parent) subagentParents.set(event.sessionId, parent)
        return []
      }

      if (event.kind === "prompt") {
        const promptParent = parentSessionIdOfPromptEvent(event)
        if (promptParent) subagentParents.set(event.sessionId, promptParent)
        return handlePromptEvent(event, {
          engine: deps.engine,
          host,
          features: deps.features,
          standaloneContractCue: deps.standaloneContractCue,
          warnedOverlaps,
          priorIdleMs,
          parentSessionId: subagentParents.get(event.sessionId),
          checkoutOf,
          requirementFacts,
          onPromptRecorded: deps.onPromptRecorded,
          publishContract: deps.publishContract,
          takeParallelWorkNotices: parallelWorkNotices,
          onFailOpen: deps.onFailOpen,
        })
      }

      if (event.kind === "tool.before") {
        const command = await unrecordedShellCommand(deps.engine, event).catch((err) => void deps.onFailOpen?.("shell-command", err))
        if (command) await contractTool.handle(command)
        const tool = event.tool ?? ""
        const input: Record<string, unknown> = {
          ...(event.input ?? {}),
          ...(event.path ? { path: event.path } : {}),
          ...(event.command ? { command: event.command } : {}),
        }
        const bareTool = bareAttorneyToolName(tool)
        // Record requirement lookups for this turn and mirror onto open requests/tasks (SRQ-RAT-187).
        if (detectRequirementSearch(tool, input)) {
          try {
            const checkout = await checkoutOf(event.sessionId, event.cwd)
            await recordSessionRequirementLookup({
              engine: deps.engine, sessionId: event.sessionId, tool, input, repoRoot: checkout.repoRoot, features: deps.features, env: deps.focusEnv,
            })
          } catch (err) {
            deps.onFailOpen?.("requirement-lookup", err)
          }
        }
        if (
          REQUEST_TOOLS.has(bareTool) ||
          CONTAINER_TOOLS.has(bareTool) ||
          MEMORY_TOOLS.has(bareTool) ||
          FOCUS_TOOLS.has(bareTool)
        ) {
          return []
        }
        if (!toolChangesSomething(tool, input)) return []

        try {
          const checkout = await checkoutOf(event.sessionId, event.cwd)
          return await evaluateWriteGates({
            engine: deps.engine,
            ide: event.ide,
            sessionId: event.sessionId,
            tool,
            bareTool,
            input,
            checkout,
            features: deps.features,
            focusEnv: deps.focusEnv,
            warnings,
            warnedOverlaps,
            resolveFacts,
            guardModeOf,
            checkoutGuardModeOf,
            recoverRecordIfMissing: deps.recoverRecordIfMissing,
            parallelWorkNotices,
            onFailOpen: deps.onFailOpen,
            log: deps.log,
          })
        } catch (err) {
          // Store unreachable: fail open (SRQ-RAT-017).
          deps.onFailOpen?.("execute.before", err)
          return []
        }
      }

      if (event.kind === "tool.after") {
        return handleToolAfter(event, {
          engine: deps.engine,
          checkoutOf,
          requirementFacts,
          publishContract: deps.publishContract,
          publishWakeups: deps.publishWakeups,
          parentSessionId: subagentParents.get(event.sessionId),
          log: deps.log,
          onFailOpen: deps.onFailOpen,
        })
      }

      if (event.kind === "session.end") {
        warnings.clear(event.sessionId)
        const parentSessionId =
          distinctParentSessionId(event.parentSessionId, event.sessionId) ?? subagentParents.get(event.sessionId)
        if (!endsOnlyTheTurn(event.ide, event.reason)) subagentParents.delete(event.sessionId)
        try {
          const checkout = await checkoutOf(event.sessionId)
          await handleSessionEnd({
            ide: event.ide,
            sessionId: event.sessionId,
            reason: event.reason,
            parentSessionId,
            checkoutDir: checkout.dir,
            engine: deps.engine,
            store: deps.store,
            host,
            repairedRecords,
            publish: async () => { await deps.publishContract?.(event.ide, event.sessionId, { requirements: await requirementFacts(event.sessionId, checkout) }) },
            env: deps.focusEnv,
            log: deps.log,
            findProcessInside: deps.findProcessInside,
          })
        } catch (err) {
          deps.onFailOpen?.("session.end", err)
        }
        return []
      }

      return []
    },
  }
  return contractTool
}

export { createDefaultSessionContractTool } from "./create-default-session-contract-tool.js"
