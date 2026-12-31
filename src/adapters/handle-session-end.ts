/**
 * End-of-turn handling for the IDE-agnostic session contract tool (`t-081f3b`).
 *
 * Captures the final assistant answer (`recordResponse`), runs 1-shot compliance auto-repair
 * through the IDE host as a program prompt (`origin: "program"`), and marks unanswered turns
 * as `unconfirmed` (`markUnconfirmed`).
 */

import type { AgenticIde, ToolHost } from "@cmoniq/cmoniq-ide-adapter"
import type { RequestContractEngine } from "../core/engine.js"
import { hasAwaitingQuestions, isRequestInProgress } from "../core/model.js"
import { parentSessionIdOfSession } from "../core/subagent-session.js"
import { isPermanentSessionClose } from "../core/unvalidated-session-end.js"
import { clearDeferredWakeupState } from "../guidance/deferred-wakeup-policy.js"
import { clearOfflineModeState } from "../guidance/offline-mode-policy.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"
import type { Store } from "../store/types.js"
import { findSessionWorktree } from "../worktree/find-session-worktree.js"
import { reclaimUnneededSessionWorktree } from "../worktree/reclaim-session-worktree.js"
import { findLandedMark } from "../worktree/worktree-safety.js"
import { extractFinalAssistantText } from "./opencode-message-text.js"

/** Antigravity terminationReason fired at the end of every conversational turn while the session remains open. */
const ANTIGRAVITY_PER_TURN_STOP = "NO_TOOL_CALL"

/** Whether a `session.end` closes a turn of the session only, and the session itself stays open. */
export function endsOnlyTheTurn(ide: AgenticIde, reason: string | undefined): boolean {
  return ide === "antigravity" && reason === ANTIGRAVITY_PER_TURN_STOP
}

/**
 * Antigravity fires `Stop` (`NO_TOOL_CALL`) after every assistant turn, not only at session close.
 * Reclaiming an untouched worktree between consecutive turns causes destroy/recreate churn and
 * races with follow-up replies; on per-turn `NO_TOOL_CALL`, only reclaim if the branch already landed.
 */
function shouldReclaimOnSessionEnd(ctx: Pick<SessionEndContext, "ide" | "reason" | "sessionId" | "checkoutDir">): boolean {
  if (!endsOnlyTheTurn(ctx.ide, ctx.reason)) return true
  if (!ctx.checkoutDir) return false
  const primary = primaryCheckoutOf(ctx.checkoutDir)
  if (!primary) return false
  const wt = findSessionWorktree(primary, ctx.sessionId)
  if (!wt?.branch || !wt.head) return false
  return Boolean(findLandedMark(primary, wt.branch, wt.head, Date.now()))
}

/** Pattern matching raw internal request IDs that must not leak into user-facing replies. */
const RAW_REQUEST_ID_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_r\d+\b/

/** Capture the previous turn's assistant reply before recording a new user prompt. */
export async function capturePriorAssistantReply(
  engine: RequestContractEngine,
  host: ToolHost | undefined,
  sessionId: string,
): Promise<void> {
  if (!host?.readSessionMessages) return
  try {
    const existing = await engine.viewSession(sessionId)
    if (existing.length === 0) return
    const msgs = await host.readSessionMessages(sessionId)
    const finalText = msgs ? extractFinalAssistantText([...msgs]) : undefined
    if (finalText) await engine.recordResponse({ session: sessionId, response: finalText })
  } catch {
    // Best-effort capture before starting the next message.
  }
}

/** Dependencies for handling a `session.end` event inside the active checkout. */
export interface SessionEndContext {
  readonly ide: AgenticIde
  readonly sessionId: string
  readonly reason?: string
  readonly parentSessionId?: string
  readonly checkoutDir?: string
  readonly engine: RequestContractEngine
  readonly store?: Store
  readonly host: ToolHost | undefined
  readonly repairedRecords: Set<string>
  readonly publish: () => Promise<void>
  readonly env?: NodeJS.ProcessEnv
  readonly log?: (line: string) => void
  readonly findProcessInside?: (path: string) => string | undefined
}

async function reclaimIfNeeded(ctx: SessionEndContext): Promise<void> {
  if (!ctx.store || !ctx.checkoutDir || !shouldReclaimOnSessionEnd(ctx)) return
  await reclaimUnneededSessionWorktree({
    ide: ctx.ide,
    sessionId: ctx.sessionId,
    checkoutDir: ctx.checkoutDir,
    store: ctx.store,
    log: ctx.log,
    findProcessInside: ctx.findProcessInside,
  })
}

async function concludePermanentUnvalidated(ctx: SessionEndContext): Promise<number> {
  if (ctx.host?.sendProgramPrompt || !isPermanentSessionClose(ctx.ide, ctx.reason)) return 0
  const concluded = await ctx.engine.concludeUnvalidatedOnSessionEnd({ session: ctx.sessionId, ide: ctx.ide, reason: ctx.reason })
  if (concluded.length > 0) {
    ctx.log?.(`rattorney: session ended without validation; concluded ${concluded.length} request(s) session_id=${ctx.sessionId} ide=${ctx.ide} reason=${ctx.reason ?? "unknown"}`)
  }
  return concluded.length
}

/** Handle `session.end`: conclude subagent or permanently ended unvalidated requests, record final reply, run 1-shot compliance repair, expire `onSessionEnd` no-reply defaults, mark unconfirmed, and reclaim unneeded worktrees. */
export async function handleSessionEnd(ctx: SessionEndContext): Promise<void> {
  const { engine, host, sessionId, repairedRecords, publish, log } = ctx
  const isRealSessionClose = !endsOnlyTheTurn(ctx.ide, ctx.reason)
  if (isRealSessionClose) {
    clearDeferredWakeupState(ctx.ide, sessionId, ctx.env)
    clearOfflineModeState(ctx.ide, sessionId, ctx.env)
  }

  // Confirmed subagent sessions deterministically conclude remaining open unvalidated requests
  // on session.end (including Antigravity per-turn Stop NO_TOOL_CALL for child subagents only),
  // without touching parent/sibling sessions or triggering compliance auto-repair (SRQ-RAT-227).
  const subagentParent = parentSessionIdOfSession(await engine.viewSession(sessionId), sessionId, ctx.parentSessionId)
  if (subagentParent !== undefined) {
    const concluded = await engine.concludeSubagentOpenRequests({ session: sessionId, parentSessionId: subagentParent, trigger: "session-end" })
    if (concluded.length > 0) {
      log?.(`rattorney: subagent session ended; concluded ${concluded.length} unvalidated request(s) session_id=${sessionId} parent_session_id=${subagentParent}`)
    }
    if (isRealSessionClose) {
      const expired = await engine.expireSessionNoReplyDefaults(sessionId)
      if (expired.length > 0) log?.(`rattorney: no-reply default expired ${expired.length} request(s) on session close session_id=${sessionId}`)
      await publish()
      await reclaimIfNeeded(ctx)
    } else if (concluded.length > 0) {
      await publish()
    }
    return
  }

  const current = await engine.currentRecord(sessionId)
  if (!current) {
    let changed = 0
    if (isRealSessionClose) {
      const expired = await engine.expireSessionNoReplyDefaults(sessionId)
      if (expired.length > 0) {
        log?.(`rattorney: no-reply default expired ${expired.length} request(s) on session close session_id=${sessionId}`)
        changed += expired.length
      }
    }
    changed += await concludePermanentUnvalidated(ctx)
    if (changed > 0) await publish()
    await reclaimIfNeeded(ctx)
    return
  }

  let finalText: string | undefined
  const awaiting = current.requests.some((r) => hasAwaitingQuestions(r))
  if (host?.readSessionMessages) {
    const msgs = await host.readSessionMessages(sessionId)
    finalText = msgs ? extractFinalAssistantText([...msgs]) : undefined
    if (finalText && !awaiting) {
      await engine.recordResponse({ session: sessionId, response: finalText })
    }
  }

  // 1-shot compliance auto-repair for non-chat task turns (no overhead on compliant replies).
  if (
    finalText &&
    !awaiting &&
    !current.message?.chat &&
    current.requests.length > 0 &&
    host?.sendProgramPrompt &&
    !repairedRecords.has(current.id)
  ) {
    const unvalidated = current.requests.filter((r) => !r.validation && isRequestInProgress(r))
    const missingOpening = !finalText.includes("**Requests in this message**")
    const leakedId = RAW_REQUEST_ID_RE.test(finalText)
    if (unvalidated.length > 0 || missingOpening || leakedId) {
      repairedRecords.add(current.id)
      const reasons: string[] = []
      if (unvalidated.length > 0) {
        const meanings = unvalidated.map((r) => `"${r.reading?.["requested-action"] || r.id}"`).join(", ")
        reasons.push(`Open task(s) were not validated with validate_request: ${meanings}.`)
      }
      if (missingOpening) reasons.push('Reply did not start with "**Requests in this message**".')
      if (leakedId) reasons.push("Reply printed a raw internal request ID (use meaning-only labels).")
      const prompt = [
        "Request contract compliance check (1-shot repair):",
        ...reasons.map((r) => `- ${r}`),
        unvalidated.length > 0
          ? 'Call "validate_request" with observed evidence now, then send a brief corrected reply starting with "**Requests in this message**" (meaning-only, no raw IDs) and ending with a concise "tl;dr".'
          : 'Send a brief corrected reply starting with "**Requests in this message**" (meaning-only, no raw IDs) and ending with a concise "tl;dr".',
      ].join("\n")
      log?.(`rattorney: compliance auto-repair triggered session_id=${sessionId} record=${current.id}`)
      await host.sendProgramPrompt({
        sessionId,
        text: prompt,
        metadata: { harness: "request-contract", instruction: "contract-compliance-repair" },
      })
      await publish()
      return
    }
  }

  if (isRealSessionClose) {
    const expired = await engine.expireSessionNoReplyDefaults(sessionId)
    if (expired.length > 0) {
      log?.(`rattorney: no-reply default expired ${expired.length} request(s) on session close session_id=${sessionId}`)
    }
  }
  await concludePermanentUnvalidated(ctx)
  await engine.markUnconfirmed(sessionId)
  await publish()
  await reclaimIfNeeded(ctx)
}
