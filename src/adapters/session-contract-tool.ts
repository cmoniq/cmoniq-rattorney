/**
 * The request-contract session hooks as a tool of the agentic IDE adapter interface.
 *
 * Moves prompt recording, write-gate + main/checkout/scope enforcement, written-path
 * tracking, and contract-state publication to rizzstructions behind `ide-adapter`
 * so OpenCode, Claude Code, and Antigravity share one implementation (SRQ-RAT-002, 017, 072, 075, 139).
 */

import type { Action, AgenticIde, Event, PromptEvent, Tool, ToolHost } from "@cmoniq/cmoniq-ide-adapter"
import { DEFAULT_FEATURES, type FeaturesConfig } from "../charter/features.js"
import { resolveCheckoutGuardMode, type CheckoutGuardMode } from "../core/checkout-guard.js"
import { RequestContractEngine } from "../core/engine.js"
import { readIsolatedBranches } from "../core/isolated-branches.js"
import { guardVerdict, resolveGuardMode, type GuardMode, type WorktreeFacts } from "../core/main-guard.js"
import type { MessageRecord } from "../core/model.js"
import { detectRequirementSearch, readRequirementQuery } from "../core/requirement-search.js"
import { extractWrittenPaths, toolChangesSomething } from "../core/write-detect.js"
import { gitConfigGet, gitConfigGetGlobal, readCheckoutGuardMode, readWorktreeFacts } from "../hooks/git.js"
import { runInCheckout } from "../store/offline/checkout-context.js"
import type { Store } from "../store/types.js"
import type { ContractPublicationInput } from "./contract-publisher.js"
import type { ContractRequirementFacts } from "./contract-state.js"
import { requirementFactsOf } from "./contract-requirement-facts.js"
import { capturePriorAssistantReply, handleSessionEnd } from "./handle-session-end.js"
import { toRepoRelative } from "./opencode-format.js"
import { evaluatePrimaryCheckoutGuard } from "./primary-checkout-guard.js"
import {
  clearRequirementSearches,
  readMatchCount,
  recordRequirementMatches,
  recordRequirementSearch,
} from "./requirement-turn.js"
import {
  CONTAINER_TOOLS,
  MEMORY_TOOLS,
  REQUEST_TOOLS,
  bareAttorneyToolName,
} from "./opencode-tool-names.js"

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
  /** The features of the charter - the facts about the requirements follow them. */
  readonly features?: FeaturesConfig
  readonly defaultCwd?: string
  readonly resolveFacts?: (dir: string) => WorktreeFacts | undefined
  readonly resolveCheckout?: (sessionId: string, explicitCwd?: string) => Promise<ResolvedSessionCheckout>
  /**
   * Moves the pending records of a session when the session changes its checkout.
   *
   * The harness moves a session into a worktree after the first prompt: the records of the
   * session have to follow it, or the gate of the session looks into the wrong locker.
   */
  readonly migrateSessionRecords?: (fromDir: string, toDir: string, sessionId: string) => void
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
  const warnedMain = new Set<string>()
  const warnedCheckout = new Set<string>()
  const warnedOverlaps = new Set<string>()
  const repairedRecords = new Set<string>()
  // The host of the agentic IDE: the interface hands it to the tool, and it knows where the
  // session works.
  let host: ToolHost | undefined

  const resolveFacts = deps.resolveFacts ?? readWorktreeFacts
  const guardModeOf =
    deps.guardMode ??
    ((repoRoot: string) =>
      resolveGuardMode({
        env: process.env.RATTORNEY_GUARD_MAIN,
        local: gitConfigGet(repoRoot, "rattorney.guardMainBranch"),
        global: gitConfigGetGlobal("rattorney.guardMainBranch"),
      }))
  const checkoutGuardModeOf =
    deps.checkoutGuardMode ??
    ((facts: WorktreeFacts | undefined, worktreeDeclared?: boolean) =>
      resolveCheckoutGuardMode({
        env: process.env.RATTORNEY_GUARD_CHECKOUT,
        perCheckout: facts ? readCheckoutGuardMode(facts.gitDir) : "",
        config: facts ? gitConfigGet(facts.repoRoot, "rattorney.guardCheckout") : "",
        worktreeDeclared,
      }))

  /**
   * The directory the session works in.
   *
   * The IDE knows where the session sits: the harness moves it into a worktree after the first
   * prompt, and a write has to be judged in that checkout - not in the directory the server
   * of the IDE was started in.
   */
  const cwdOf = async (sessionId: string, explicit?: string): Promise<string> => {
    const given = explicit?.trim()
    const hosted = given ? undefined : await host?.resolveSessionDirectory(sessionId)
    const dir = given || hosted?.trim() || sessionCwd.get(sessionId) || deps.defaultCwd || process.cwd()
    const previous = sessionCwd.get(sessionId)
    sessionCwd.set(sessionId, dir)
    // The session changed its checkout: its records follow it, or the gate of the session
    // looks into the locker of the checkout it left.
    if (previous && previous !== dir) deps.migrateSessionRecords?.(previous, dir, sessionId)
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
    await requirementFactsOf({
      sessionId,
      repoRoot: checkout.repoRoot,
      engine: deps.engine,
      features: deps.features,
    })

  return {
    id: "rattorney-session-contract",

    attach(next: ToolHost): void {
      host = next
    },

    async handle(event: Event): Promise<readonly Action[]> {
      if (deps.enabled === false) return []

      if (event.kind === "session.start") {
        if (event.cwd) sessionCwd.set(event.sessionId, event.cwd)
        return []
      }

      if (event.kind === "prompt") {
        const prompt = event.prompt.trim()
        if (!prompt) return []
        // A prompt that a program sent is on record, and the session state stays as it was:
        // no new turn, no new phase, no new contract state (SRQ-RAT-177).
        const fromProgram = event.origin === "program"
        // A new message of Simon starts the question over: the proof that the agent looked
        // at the requirements belongs to the turn that is over.
        if (!fromProgram) clearRequirementSearches(event.sessionId)
        try {
          const checkout = await checkoutOf(event.sessionId, event.cwd)
          await runInCheckout(checkout.dir, async () => {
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
            if (fromProgram) return
            await deps.onPromptRecorded?.(event.sessionId, saved, hadPrior)
            await deps.publishContract?.(event.ide, event.sessionId, {
              current: saved,
              requirements: await requirementFacts(event.sessionId, checkout),
            })
          })
        } catch (err) {
          // Store unreachable: fail open (SRQ-RAT-017).
          deps.onFailOpen?.("prompt", err)
        }
        return []
      }

      if (event.kind === "tool.before") {
        const tool = event.tool ?? ""
        const input: Record<string, unknown> = {
          ...(event.input ?? {}),
          ...(event.path ? { path: event.path } : {}),
          ...(event.command ? { command: event.command } : {}),
        }
        const bareTool = bareAttorneyToolName(tool)
        // The record of the requirement searches of this turn: the search is a tool call of the
        // turn, and the reading asks for it (the rule of 2026-11-27). The number of matches is
        // unknown until the call is done - the result of the call carries it.
        if (detectRequirementSearch(tool, input)) {
          const query = readRequirementQuery(tool, input)
          if (query) recordRequirementSearch(event.sessionId, { query, matches: 0 })
        }
        if (REQUEST_TOOLS.has(bareTool) || CONTAINER_TOOLS.has(bareTool) || MEMORY_TOOLS.has(bareTool)) return []
        if (!toolChangesSomething(tool, input)) return []

        const actions: Action[] = []
        try {
          const checkout = await checkoutOf(event.sessionId, event.cwd)
          const blocked = await runInCheckout(checkout.dir, async (): Promise<readonly Action[] | undefined> => {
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

            const mode = guardModeOf(repoRoot)
            if (mode !== "off") {
              const guardFacts = resolveFacts(repoRoot) ?? facts
              if (guardFacts) {
                const verdict = guardVerdict(guardFacts, mode)
                if (verdict.action === "block") {
                  deps.log?.(`rattorney: main guard denied session_id=${event.sessionId} mode=${mode}`)
                  return [{ kind: "refuse", reason: verdict.reason ?? "The main-branch guard refuses this write." }]
                }
                if (verdict.action === "warn" && verdict.reason && !warnedMain.has(event.sessionId)) {
                  warnedMain.add(event.sessionId)
                  actions.push({ kind: "say", text: verdict.reason })
                }
              }
            }

            const checkoutVerdict = evaluatePrimaryCheckoutGuard({
              sessionId: event.sessionId,
              dir,
              facts,
              tool,
              input,
              rawWrittenPaths: rawWritten,
              resolveFacts,
              checkoutGuardModeOf,
            })
            if (checkoutVerdict.action === "block") {
              deps.log?.(`rattorney: checkout guard denied session_id=${event.sessionId}`)
              return [{ kind: "refuse", reason: checkoutVerdict.reason ?? "The checkout guard refuses this write." }]
            }
            if (checkoutVerdict.action === "warn" && checkoutVerdict.reason && !warnedCheckout.has(event.sessionId)) {
              warnedCheckout.add(event.sessionId)
              actions.push({ kind: "say", text: checkoutVerdict.reason })
            }

            if (written.length > 0) {
              const { hard, advisory } = await deps.engine.checkScope({
                session: event.sessionId,
                repo: repoRoot,
                repoCommon: facts?.repoCommon,
                paths: written,
                isolatedBranches: readIsolatedBranches(repoRoot),
              })
              if (hard.length > 0) {
                const c = hard[0]
                deps.log?.(`rattorney: scope denied session_id=${event.sessionId} path=${c.path} owner=${c.session}`)
                return [
                  {
                    kind: "refuse",
                    reason: c.realPath
                      ? `The path ${c.path} is the file ${c.realPath}, which is claimed by open request ${c.request} of session ${c.session}. The file is shared - another checkout reaches the same bytes - so a change touching it is held back.`
                      : `The path ${c.path} is claimed by open request ${c.request} of session ${c.session}. A change touching another open request's work is held back.`,
                  },
                ]
              }
              const unseen = advisory.filter((a) => !warnedOverlaps.has(`${event.sessionId}:${a.path}`))
              for (const a of unseen) warnedOverlaps.add(`${event.sessionId}:${a.path}`)
              if (unseen.length > 0) {
                deps.log?.(`rattorney: scope advisory session_id=${event.sessionId} paths=${unseen.map((a) => a.path).join(",")}`)
                actions.push({
                  kind: "say",
                  text: [
                    "Note: another open worktree also touched the paths below - expect a merge conflict when reconciling:",
                    ...unseen.map(
                      (a) =>
                        `  ${a.path} - worktree ${a.branch ?? "detached HEAD"}, open request ${a.request} of session ${a.session}`,
                    ),
                  ].join("\n"),
                })
              }
            }
            return undefined
          })
          if (blocked) return blocked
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
        if (REQUEST_TOOLS.has(bareAttorneyToolName(tool))) return []
        const input: Record<string, unknown> = {
          ...(event.path ? { path: event.path } : {}),
          ...(event.command ? { command: event.command } : {}),
        }
        try {
          const checkout = await checkoutOf(event.sessionId, event.cwd)
          const rawPaths = extractWrittenPaths(tool, input, checkout.dir)
          if (rawPaths.length === 0) return []
          const relatives = rawPaths.map((p) => toRepoRelative(p, checkout.dir, checkout.repoRoot))
          await runInCheckout(checkout.dir, async () => {
            await deps.engine.recordWrittenPaths(event.sessionId, relatives)
            await deps.publishContract?.(event.ide, event.sessionId, {
              requirements: await requirementFacts(event.sessionId, checkout),
            })
          })
        } catch (err) {
          // Best-effort tracking on store outage.
          deps.onFailOpen?.("execute.after", err)
        }
        return []
      }

      if (event.kind === "session.end") {
        try {
          const checkout = await checkoutOf(event.sessionId)
          await runInCheckout(checkout.dir, async () => {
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
          })
        } catch (err) {
          deps.onFailOpen?.("session.end", err)
        }
        return []
      }

      return []
    },
  }
}

export { createDefaultSessionContractTool } from "./create-default-session-contract-tool.js"
