/**
 * Consolidated write-time gate evaluation for `tool.before` (SRQ-RAT-002, 072, 075, 175, 188).
 *
 * Evaluates every applicable write gate without short-circuiting on the first refusal so a
 * refused write returns the primary cause together with every independent remedy that is already
 * known. Diagnosis performs zero speculative checks, zero side effects (warning marks, overlap
 * tracking, and parallel-work notices are committed only when the write is allowed), and reads
 * strictly live state for the calling session on every retry.
 */

import { resolve } from "node:path"
import { isShellTool, shellCommandOf, type Action, type AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import type { FeaturesConfig } from "../charter/features.js"
import type { CheckoutGuardMode } from "../core/checkout-guard.js"
import { RequestContractEngine } from "../core/engine.js"
import { isScratchTempOnlyShellWrite } from "../core/focus-gate.js"
import { guardVerdict, type GuardMode, type WorktreeFacts } from "../core/main-guard.js"
import type { MessageRecord } from "../core/model.js"
import { extractWrittenPaths, isRattorneyWorkCommand } from "../core/write-detect.js"
import { recordMainGuardOutcome, recordWriteGateOutcome } from "../logging/gate-telemetry.js"
import { toRepoRelative } from "./opencode-format.js"
import { WORK_TOOLS } from "./opencode-tool-names.js"
import { evaluatePrimaryCheckoutGuard } from "./primary-checkout-guard.js"
import { evaluateWriteScopeAndOverlaps } from "./session-contract-scope.js"
import { evaluateSessionFocusWriteGate } from "./session-focus-gate.js"
import { evaluateRequirementWriteGate } from "./session-requirement-gate.js"
import type { createSessionWarningStore } from "./session-warning-store.js"

/** Gate identifier in canonical precedence order. */
export type ConsolidatedWriteGateKind =
  | "write_gate"
  | "main_guard"
  | "primary_checkout_guard"
  | "scope_gate"
  | "requirement_coverage"

/** One refusing gate entry collected during `tool.before` evaluation. */
export interface WriteGateRefusal {
  readonly gate: ConsolidatedWriteGateKind
  readonly label: string
  readonly reason: string
}

/** Checkout context required to evaluate write-time gates. */
export interface WriteGateCheckout {
  readonly dir: string
  readonly repoRoot: string
  readonly facts?: WorktreeFacts
}

/** Dependencies and live inputs for one `tool.before` write-gate pass. */
export interface EvaluateWriteGatesParams {
  readonly engine: RequestContractEngine
  readonly ide: AgenticIde
  readonly sessionId: string
  readonly tool: string
  readonly bareTool: string
  readonly input: Record<string, unknown>
  readonly checkout: WriteGateCheckout
  readonly features?: FeaturesConfig
  readonly focusEnv?: NodeJS.ProcessEnv
  readonly warnings: ReturnType<typeof createSessionWarningStore>
  readonly warnedOverlaps: Set<string>
  readonly resolveFacts: (dir: string) => WorktreeFacts | undefined
  readonly guardModeOf: (repoRoot: string, repoCommon?: string) => GuardMode
  readonly checkoutGuardModeOf: (facts: WorktreeFacts | undefined, worktreeDeclared?: boolean) => CheckoutGuardMode
  readonly recoverRecordIfMissing?: (sessionId: string) => Promise<MessageRecord | undefined>
  readonly parallelWorkNotices: (sessionId: string) => Promise<Action[]>
  readonly onFailOpen?: (where: string, err: unknown) => void
  readonly log?: (line: string) => void
}

/**
 * Format one or more gate refusals into the single refusal text returned to the IDE host.
 *
 * A single refusal preserves the exact primary message unchanged; multiple refusals place the
 * primary cause first and enumerate each additional independent remedy below it.
 */
export function formatConsolidatedRefusal(refusals: readonly WriteGateRefusal[]): string {
  const [primary, ...additional] = refusals
  if (!primary) return "Write refused."
  if (additional.length === 0) return primary.reason
  return [
    primary.reason,
    "",
    "Additional independent remedies also required before retrying this write:",
    ...additional.map((item, idx) => `${idx + 1}. [${item.label}] ${item.reason}`),
  ].join("\n")
}

/** Evaluate all write-time gates for a detected changing tool call and return the resulting actions. */
export async function evaluateWriteGates(params: EvaluateWriteGatesParams): Promise<readonly Action[]> {
  const {
    engine,
    ide,
    sessionId,
    tool,
    bareTool,
    input,
    checkout,
    features,
    focusEnv,
    warnings,
    warnedOverlaps,
    resolveFacts,
    guardModeOf,
    checkoutGuardModeOf,
    recoverRecordIfMissing,
    parallelWorkNotices,
    onFailOpen,
    log,
  } = params

  await engine.reopenUnconfirmed(sessionId)
  if (recoverRecordIfMissing && !(await engine.governingRecord(sessionId))) {
    await recoverRecordIfMissing(sessionId)
  }

  const refusals: WriteGateRefusal[] = []
  const pendingWarnings: Array<{ readonly key: "main" | "checkout"; readonly text: string }> = []

  // 1. Request-contract write gate (SRQ-RAT-002).
  const gate = await engine.checkGate({
    session: sessionId,
    tool,
    input,
    toolStyle: "tools",
    cwd: checkout.dir,
    repoRoot: checkout.repoRoot,
  })
  const writeWorkKey = gate.recordId ?? `session:${sessionId}`
  recordWriteGateOutcome(gate, ide, writeWorkKey, focusEnv)
  if (!gate.allowed) {
    log?.(`rattorney: gate denied session_id=${sessionId} state=${gate.state ?? "none"} tool=${tool}`)
    const baseReason = gate.reason ?? "Request contract gate denied this write."
    // Every IDE names the session: the tools of the contract are called over MCP,
    // and the call has to land in the session that the gate holds.
    refusals.push({
      gate: "write_gate",
      label: "Request contract",
      reason: `${baseReason}\nSession id for MCP/CLI calls: ${sessionId}`,
    })
  }
  const { dir, repoRoot, facts } = checkout
  const rawWritten = extractWrittenPaths(tool, input, dir)
  const written = rawWritten.map((p) => toRepoRelative(p, dir, repoRoot))
  // Store-only rattorney work tools and CLI commands never touch repository files (SRQ-RAT-175).
  const isRattorneyWorkTool =
    WORK_TOOLS.has(bareTool) || (isShellTool(tool) && isRattorneyWorkCommand(shellCommandOf(input)))

  let mainGuardBlocked = false
  let primaryCheckoutBlocked = false

  // 2 & 3. Main-branch and primary-checkout guards (SRQ-RAT-075).
  if (!isRattorneyWorkTool) {
    const mode = guardModeOf(repoRoot, facts?.repoCommon)
    const guardFacts =
      mode !== "off"
        ? facts && resolve(facts.repoRoot) === resolve(repoRoot)
          ? facts
          : (resolveFacts(repoRoot) ?? facts)
        : undefined
    if (guardFacts) {
      const verdict = guardVerdict(guardFacts, mode)
      recordMainGuardOutcome(verdict.action, ide, writeWorkKey, focusEnv)
      if (verdict.action === "block") {
        mainGuardBlocked = true
        log?.(`rattorney: main guard denied session_id=${sessionId} mode=${mode}`)
        refusals.push({
          gate: "main_guard",
          label: "Main branch",
          reason: verdict.reason ?? "The main-branch guard refuses this write.",
        })
      } else if (verdict.action === "warn" && verdict.reason && !warnings.has(sessionId, "main")) {
        pendingWarnings.push({ key: "main", text: verdict.reason })
      }
    }

    const checkoutVerdict = evaluatePrimaryCheckoutGuard({
      sessionId,
      dir,
      facts,
      tool,
      input,
      rawWrittenPaths: rawWritten,
      resolveFacts,
      checkoutGuardModeOf,
      origin: ide,
      workKey: writeWorkKey,
      env: focusEnv,
    })
    if (checkoutVerdict.action === "block") {
      primaryCheckoutBlocked = true
      log?.(`rattorney: checkout guard denied session_id=${sessionId}`)
      refusals.push({
        gate: "primary_checkout_guard",
        label: "Worktree / primary checkout",
        reason: checkoutVerdict.reason ?? "The checkout guard refuses this write.",
      })
    } else if (checkoutVerdict.action === "warn" && checkoutVerdict.reason && !warnings.has(sessionId, "checkout")) {
      pendingWarnings.push({ key: "checkout", text: checkoutVerdict.reason })
    }
  }

  /**
   * Run a store-backed gate: propagate errors for SRQ-RAT-017 fail-open when no refusal has been
   * confirmed yet, or skip the secondary check cleanly without losing an already-confirmed refusal.
   */
  const runStoreGate = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn()
    } catch (err) {
      if (refusals.length === 0) throw err
      onFailOpen?.("execute.before", err)
      return undefined
    }
  }

  // 4. Cross-session scope gate (SRQ-RAT-072).
  const checkoutRedirected = mainGuardBlocked || primaryCheckoutBlocked
  const scope = await runStoreGate(() =>
    evaluateWriteScopeAndOverlaps({
      engine,
      sessionId,
      repoRoot,
      facts,
      written,
      warnedOverlaps,
      log,
      origin: ide,
      workKey: writeWorkKey,
      env: focusEnv,
      checkoutRedirected,
      deferNotices: true,
    }),
  )
  if (scope?.refused?.kind === "refuse") {
    refusals.push({
      gate: "scope_gate",
      label: "Scope conflict",
      reason: scope.refused.reason,
    })
  }

  // 5. Requirement coverage gate (SRQ-RAT-188).
  const reqGate = await runStoreGate(() =>
    evaluateRequirementWriteGate({
      engine,
      sessionId,
      repoRoot,
      written,
      features,
      env: focusEnv,
      log,
      origin: ide,
      workKey: writeWorkKey,
    }),
  )
  if (reqGate && !reqGate.allowed) {
    refusals.push({
      gate: "requirement_coverage",
      label: "Requirement coverage",
      reason: reqGate.reason,
    })
  }

  if (refusals.length > 0) {
    return [{ kind: "refuse", reason: formatConsolidatedRefusal(refusals) }]
  }

  // Commit deferred warning marks and advisories only once the write is allowed.
  const actions: Action[] = []
  for (const warning of pendingWarnings) {
    if (!warnings.has(sessionId, warning.key)) {
      warnings.mark(sessionId, warning.key)
      actions.push({ kind: "say", text: warning.text })
    }
  }
  if (scope?.commitNotices) actions.push(...scope.commitNotices())

  // 6. Session focus advisory (SRQ-RAT-175): never hard-refuses interactive writes; advises at most
  // once per work boundary after all hard gates pass so diagnosis stays side-effect-free.
  const isScratchTempWrite = isShellTool(tool) && isScratchTempOnlyShellWrite(shellCommandOf(input), dir, repoRoot)
  if (!isRattorneyWorkTool && !isScratchTempWrite) {
    const focusGate = await evaluateSessionFocusWriteGate({
      engine,
      sessionId,
      features,
      env: focusEnv,
      log,
      origin: ide,
      workKey: writeWorkKey,
      warnings,
    })
    if (focusGate.advisory) {
      actions.push({ kind: "say", text: focusGate.advisory })
    }
  }

  // Last, because a refusal carries no notice, and a notice that is taken counts as given.
  actions.push(...(await parallelWorkNotices(sessionId)))
  return actions
}
