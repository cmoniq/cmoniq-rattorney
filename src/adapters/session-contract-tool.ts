/**
 * The request-contract session hooks as a tool of the agentic IDE adapter interface.
 *
 * Moves prompt recording, write-gate + main/checkout/scope enforcement, written-path
 * tracking, and contract-state publication to rizzstructions behind `ide-adapter`
 * so OpenCode, Claude Code, and Antigravity share one implementation (SRQ-RAT-002, 017, 072, 075, 139).
 */

import { resolve } from "node:path"
import { isShellTool, shellCommandOf, type Action, type AgenticIde, type Event, type PromptEvent, type Tool, type ToolHost } from "@cmoniq/cmoniq-ide-adapter"
import { DEFAULT_FEATURES, type FeaturesConfig } from "../charter/features.js"
import { resolveCheckoutGuardMode, type CheckoutGuardMode } from "../core/checkout-guard.js"
import { RequestContractEngine } from "../core/engine.js"
import { resolveToolAfterWrites } from "./resolve-written-paths.js"
import { guardVerdict, resolveGuardMode, type GuardMode, type WorktreeFacts } from "../core/main-guard.js"
import type { MessageRecord } from "../core/model.js"
import { detectRequirementSearch } from "../core/requirement-search.js"
import { extractWrittenPaths, isRattorneyWorkCommand, toolChangesSomething } from "../core/write-detect.js"
import { readCheckoutGuardMode, readWorktreeFacts } from "../hooks/git.js"
import { createGitConfigCache, createWorktreeFactsCache } from "../hooks/git-facts-cache.js"
import type { Store } from "../store/types.js"
import type { ContractPublicationInput } from "./contract-publisher.js"
import { standaloneContractCueText } from "./contract-publisher.js"
import type { ContractRequirementFacts } from "./contract-state.js"
import { requirementFactsOf } from "./contract-requirement-facts.js"
import { capturePriorAssistantReply, handleSessionEnd } from "./handle-session-end.js"
import { keepSignOfLife } from "./keep-sign-of-life.js"
import { toRepoRelative } from "./opencode-format.js"
import { evaluatePrimaryCheckoutGuard } from "./primary-checkout-guard.js"
import { evaluateWriteScopeAndOverlaps } from "./session-contract-scope.js"
import { evaluateSessionFocusWriteGate } from "./session-focus-gate.js"
import { evaluateRequirementWriteGate, recordSessionRequirementLookup } from "./session-requirement-gate.js"
import { createSessionWarningStore } from "./session-warning-store.js"
import { unrecordedShellCommand } from "./shell-command-message.js"
import { clearRequirementSearches, readMatchCount, recordRequirementMatches } from "./requirement-turn.js"
import { CONTAINER_TOOLS, FOCUS_TOOLS, MEMORY_TOOLS, REQUEST_TOOLS, WORK_TOOLS, bareAttorneyToolName } from "./opencode-tool-names.js"
import { refreshCleanSessionWorktree } from "../worktree/refresh-session-worktree.js"
import { promptDriftAdvisory } from "../worktree/worktree-overlaps.js"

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
  readonly recoverRecordIfMissing?: (sessionId: string) => Promise<MessageRecord | undefined>
  readonly onPromptRecorded?: (sessionId: string, saved: MessageRecord, hadPriorRecords: boolean) => Promise<void> | void
  readonly onFailOpen?: (where: string, err: unknown) => void
  readonly log?: (line: string) => void
  readonly findProcessInside?: (path: string) => string | undefined
}

/**
 * The origin, the agentic IDE and every further field of a prompt, and - while
 * `promptProvenance` is enabled - the source of each field (SRQ-RAT-176).
 *
 * The text and the session have their own place on the message; every other value of the
 * event is a field of the message, as ide-adapter handed it over.
 */
function messageFieldsOf(event: PromptEvent, provenance: boolean) {
  const { kind: _kind, sessionId: _sessionId, prompt: _prompt, ide, origin, sources, ...fields } = event
  return { origin, ide, fields, ...(provenance ? { sources } : {}) }
}

/** Build the IDE-agnostic rattorney session contract tool. */
export function createSessionContractTool(deps: SessionContractToolDeps): Tool {
  const sessionCwd = new Map<string, string>()
  const warnings = createSessionWarningStore(deps.warningStateDir)
  const warnedOverlaps = new Set<string>()
  const repairedRecords = new Set<string>()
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
      if (deps.enabled === false) return []
      try {
        if (deps.activityStateDir) keepSignOfLife(deps.activityStateDir, event)
      } catch (err) {
        deps.onFailOpen?.("session-activity", err)
      }

      if (event.kind === "session.start") {
        if (event.cwd) sessionCwd.set(event.sessionId, event.cwd)
        return []
      }

      if (event.kind === "prompt") {
        const prompt = event.prompt.trim()
        if (!prompt) return []
        const fromProgram = event.origin === "program"
        if (!fromProgram) clearRequirementSearches(event.sessionId)
        let recordedUserPrompt = false
        const promptActions: Action[] = []
        try {
          const checkout = await checkoutOf(event.sessionId, event.cwd)
          if (!fromProgram && checkout.facts && !checkout.facts.isPrimaryCheckout) {
            const refreshed = refreshCleanSessionWorktree(checkout.dir)
            if (!refreshed.refreshed) {
              const driftNotice = promptDriftAdvisory({
                sessionId: event.sessionId,
                repoRoot: checkout.repoRoot,
                warned: warnedOverlaps,
              })
              if (driftNotice) promptActions.push({ kind: "say", text: driftNotice })
            }
          }
          if (!fromProgram) await capturePriorAssistantReply(deps.engine, host, event.sessionId)
          const hadPrior = deps.onPromptRecorded ? (await deps.engine.viewSession(event.sessionId)).length > 0 : false
          const saved = await deps.engine.recordPrompt({
            session: event.sessionId,
            prompt,
            repo: checkout.repoRoot,
            branch: checkout.facts?.branch,
            repoCommon: checkout.facts?.repoCommon,
            ...messageFieldsOf(event, deps.features?.promptProvenance ?? DEFAULT_FEATURES.promptProvenance),
          })
          if (fromProgram) return []
          recordedUserPrompt = true
          await deps.onPromptRecorded?.(event.sessionId, saved, hadPrior)
          await deps.publishContract?.(event.ide, event.sessionId, {
            current: saved,
            requirements: await requirementFacts(event.sessionId, checkout),
          })
        } catch (err) {
          deps.onFailOpen?.("prompt", err)
        }
        const cueActive = typeof deps.standaloneContractCue === "function" ? deps.standaloneContractCue() : deps.standaloneContractCue === true
        if (recordedUserPrompt && cueActive) promptActions.push({ kind: "say", text: standaloneContractCueText(event.sessionId) })
        return promptActions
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

        const actions: Action[] = []
        try {
          const checkout = await checkoutOf(event.sessionId, event.cwd)
          await deps.engine.reopenUnconfirmed(event.sessionId)
          if (deps.recoverRecordIfMissing && !(await deps.engine.governingRecord(event.sessionId))) {
            await deps.recoverRecordIfMissing(event.sessionId)
          }
          const gate = await deps.engine.checkGate({ session: event.sessionId, tool, input, toolStyle: "tools" })
          if (!gate.allowed) {
            deps.log?.(`rattorney: gate denied session_id=${event.sessionId} state=${gate.state ?? "none"} tool=${tool}`)
            const baseReason = gate.reason ?? "Request contract gate denied this write."
            // Every IDE names the session: the tools of the contract are called over MCP,
            // and the call has to land in the session that the gate holds.
            const reason = `${baseReason}\nSession id for MCP/CLI calls: ${event.sessionId}`
            return [{ kind: "refuse", reason }]
          }

          const { dir, repoRoot, facts } = checkout
          const rawWritten = extractWrittenPaths(tool, input, dir)
          const written = rawWritten.map((p) => toRepoRelative(p, dir, repoRoot))
          // Store-only rattorney work tools and CLI commands never touch repository files (SRQ-RAT-175).
          const isRattorneyWorkTool =
            WORK_TOOLS.has(bareTool) || (isShellTool(tool) && isRattorneyWorkCommand(shellCommandOf(input)))

          if (!isRattorneyWorkTool) {
            const mode = guardModeOf(repoRoot, facts?.repoCommon)
            const guardFacts = mode !== "off" ? (facts && resolve(facts.repoRoot) === resolve(repoRoot) ? facts : (resolveFacts(repoRoot) ?? facts)) : undefined
            if (guardFacts) {
              const verdict = guardVerdict(guardFacts, mode)
              if (verdict.action === "block") {
                deps.log?.(`rattorney: main guard denied session_id=${event.sessionId} mode=${mode}`)
                return [{ kind: "refuse", reason: verdict.reason ?? "The main-branch guard refuses this write." }]
              }
              if (verdict.action === "warn" && verdict.reason && !warnings.has(event.sessionId, "main")) {
                warnings.mark(event.sessionId, "main")
                actions.push({ kind: "say", text: verdict.reason })
              }
            }
            const checkoutVerdict = evaluatePrimaryCheckoutGuard({
              sessionId: event.sessionId, dir, facts, tool, input, rawWrittenPaths: rawWritten, resolveFacts, checkoutGuardModeOf,
            })
            if (checkoutVerdict.action === "block") {
              deps.log?.(`rattorney: checkout guard denied session_id=${event.sessionId}`)
              return [{ kind: "refuse", reason: checkoutVerdict.reason ?? "The checkout guard refuses this write." }]
            }
            if (checkoutVerdict.action === "warn" && checkoutVerdict.reason && !warnings.has(event.sessionId, "checkout")) {
              warnings.mark(event.sessionId, "checkout")
              actions.push({ kind: "say", text: checkoutVerdict.reason })
            }
          }

          const scope = await evaluateWriteScopeAndOverlaps({
            engine: deps.engine,
            sessionId: event.sessionId,
            repoRoot,
            facts,
            written,
            warnedOverlaps,
            log: deps.log,
          })
          if (scope.refused) return [scope.refused]
          actions.push(...scope.notices)

          const reqGate = await evaluateRequirementWriteGate({
            engine: deps.engine, sessionId: event.sessionId, repoRoot, written, features: deps.features, env: deps.focusEnv, log: deps.log,
          })
          if (!reqGate.allowed) return [{ kind: "refuse", reason: reqGate.reason }]

          if (!isRattorneyWorkTool) {
            const focusGate = await evaluateSessionFocusWriteGate({
              engine: deps.engine, sessionId: event.sessionId, features: deps.features, env: deps.focusEnv, log: deps.log,
            })
            if (!focusGate.allowed) return [{ kind: "refuse", reason: focusGate.reason }]
          }
        } catch (err) {
          // Store unreachable: fail open (SRQ-RAT-017).
          deps.onFailOpen?.("execute.before", err)
          return []
        }
        return actions
      }

      if (event.kind === "tool.after") {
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
        if (REQUEST_TOOLS.has(bareAttorneyToolName(tool)) || FOCUS_TOOLS.has(bareAttorneyToolName(tool))) return []
        const input: Record<string, unknown> = {
          ...(event.path ? { path: event.path } : {}),
          ...(event.command ? { command: event.command } : {}),
        }
        const hasGitChangedPaths = Array.isArray(event.changedPaths) && event.changedPaths.length > 0
        if (!toolChangesSomething(tool, input) && !hasGitChangedPaths) return []
        try {
          const checkout = await checkoutOf(event.sessionId, event.cwd)
          const { relatives, lastWritePaths } = resolveToolAfterWrites({
            tool,
            input,
            cwd: checkout.dir,
            repoRoot: checkout.repoRoot,
            changedPaths: event.changedPaths,
          })
          if (relatives.length === 0 && lastWritePaths.length === 0) return []
          if (relatives.length > 0) await deps.engine.recordWrittenPaths(event.sessionId, [...relatives])
          await deps.publishContract?.(event.ide, event.sessionId, {
            requirements: await requirementFacts(event.sessionId, checkout),
            ...(lastWritePaths.length > 0 ? { lastWrite: { at: new Date().toISOString(), paths: [...lastWritePaths] } } : {}),
          })
        } catch (err) {
          // Best-effort tracking on store outage.
          deps.onFailOpen?.("execute.after", err)
        }
        return []
      }

      if (event.kind === "session.end") {
        warnings.clear(event.sessionId)
        try {
          const checkout = await checkoutOf(event.sessionId)
          await handleSessionEnd({
            ide: event.ide,
            sessionId: event.sessionId,
            reason: event.reason,
            checkoutDir: checkout.dir,
            engine: deps.engine,
            store: deps.store,
            host,
            repairedRecords,
            publish: async () => { await deps.publishContract?.(event.ide, event.sessionId, { requirements: await requirementFacts(event.sessionId, checkout) }) },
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
