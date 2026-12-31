import { buildActionHeaders, readActionJson } from "./action-client.js"
import { clearTaskHandoff, submitTaskHandoff } from "./handoff-client.js"
import type {
  HumanHandoverResolution,
  LaunchEffort,
  LaunchIdeId,
  LaunchMode,
  LaunchTaskResponse,
  QueuedLaunchTask,
} from "./launch-types.js"

const DEFAULT_DISPATCHER_LABEL = "Autonomous runner"

function readCsrfNonce(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="rattorney-csrf"]')
  return meta?.content.trim() ?? ""
}

export type DispatchOutcome =
  | { readonly ok: true; readonly message: string; readonly tone: "good" | "accent" }
  | { readonly ok: false; readonly error: string }

/** Execute local interactive IDE launch, optionally resolving queued human handovers first (`SRQ-RAT-213`). */
export async function executeInteractiveLaunch(input: {
  readonly selectedTasks: readonly QueuedLaunchTask[]
  readonly ide: LaunchIdeId
  readonly chosenModel: string
  readonly effort: "" | LaunchEffort
  readonly mode: LaunchMode
  readonly extraInstructions: string
  readonly promptText: string
  readonly promptEdited: boolean
  readonly handoverResolution: HumanHandoverResolution
  readonly handoverSummary: string
  readonly localHost?: string
  readonly onTasksMutated?: () => void
}): Promise<DispatchOutcome> {
  const csrfNonce = readCsrfNonce()
  if (!csrfNonce) {
    return { ok: false, error: "Session launcher unavailable: reload the page to obtain a fresh CSRF nonce." }
  }
  try {
    const humanTasks = input.selectedTasks.filter((t) => t.handoff?.to === "human")
    let resolvedHandoffCount = 0
    if (humanTasks.length > 0 && input.handoverResolution === "hand-back") {
      const outcome = input.handoverSummary.trim()
      for (const task of humanTasks) {
        const result = outcome
          ? await submitTaskHandoff(task.id, {
              to: "agent",
              summary: outcome,
              status: "open",
              ...(input.localHost ? { host: input.localHost } : {}),
            })
          : await clearTaskHandoff(task.id)
        if (!result.ok) {
          return { ok: false, error: `Could not resolve handoff on ${task.shortId}: ${result.detail}` }
        }
        resolvedHandoffCount += 1
      }
      input.onTasksMutated?.()
    }

    const sendPromptOverride =
      (input.promptEdited && input.promptText.trim()) ||
      (humanTasks.length > 0 &&
        (input.handoverResolution === "ignore-handoff" || input.handoverSummary.trim().length > 0))
        ? input.promptText.trim()
        : undefined

    const res = await fetch("/api/launch", {
      method: "POST",
      headers: buildActionHeaders(csrfNonce),
      body: JSON.stringify({
        taskIds: input.selectedTasks.map((t) => t.id),
        ide: input.ide,
        ...(input.chosenModel ? { model: input.chosenModel } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.mode !== "default" ? { mode: input.mode } : {}),
        ...(input.extraInstructions.trim() ? { extraInstructions: input.extraInstructions.trim() } : {}),
        ...(sendPromptOverride ? { promptOverride: sendPromptOverride } : {}),
      }),
    })
    const parsed = await readActionJson<
      Partial<LaunchTaskResponse> & {
        error?: string
        detail?: string
        recovery?: string
      }
    >(res)
    if (!parsed.ok) {
      return { ok: false, error: parsed.detail }
    }
    const payload = parsed.data
    if (!res.ok || !payload.ok) {
      const msg = [payload.detail || `Launch failed (HTTP ${res.status})`, payload.recovery]
        .filter(Boolean)
        .join(" — ")
      return { ok: false, error: msg }
    }
    const cwdTail = payload.cwd ? payload.cwd.split("/").filter(Boolean).slice(-2).join("/") : ""
    const ids = payload.shortIds?.join(" + ") || payload.shortId || input.selectedTasks.map((t) => t.shortId).join(" + ")
    const modelTag = payload.model ? ` [${payload.model}]` : ""
    const resolvedNote =
      resolvedHandoffCount > 0
        ? ` (handed back ${resolvedHandoffCount} task${resolvedHandoffCount === 1 ? "" : "s"})`
        : ""
    const warningCount = payload.warnings?.length ?? 0
    const warningNote =
      warningCount > 0 ? ` (${warningCount} pre-launch warning${warningCount === 1 ? "" : "s"})` : ""
    return {
      ok: true,
      message: `Started ${payload.label || input.ide}${modelTag} for ${ids}${cwdTail ? ` in ${cwdTail}` : ""}${resolvedNote}${warningNote}`,
      tone: warningCount > 0 ? "accent" : "good",
    }
  } catch (err) {
    return { ok: false, error: `Launch failed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** Dispatch queued task(s) to the configured autonomous dispatcher via `POST /api/tasks/:id/handoff` (`to: "agent", status: "open"`). */
export async function executeSupervisorDispatch(input: {
  readonly selectedTasks: readonly QueuedLaunchTask[]
  readonly handoverSummary: string
  readonly supervisorHost: string
  readonly supervisorAfter: string
  readonly supervisorNote: string
  readonly dispatcherLabel?: string
  readonly defaultSummary?: string
  readonly onTasksMutated?: () => void
}): Promise<DispatchOutcome> {
  const label = input.dispatcherLabel?.trim() || DEFAULT_DISPATCHER_LABEL
  const hasHuman = input.selectedTasks.some((t) => t.handoff?.to === "human")
  const trimmedSummary = input.handoverSummary.trim()
  if (hasHuman && !trimmedSummary) {
    return { ok: false, error: `Enter a brief outcome or next step so ${label} knows what you did or decided.` }
  }
  const summary = trimmedSummary || input.defaultSummary?.trim() || `Ready for ${label} execution`
  const host = input.supervisorHost.trim()
  const after = input.supervisorAfter.trim()
  const note = input.supervisorNote.trim()
  try {
    const dispatchedIds: string[] = []
    for (const task of input.selectedTasks) {
      const res = await submitTaskHandoff(task.id, {
        to: "agent",
        summary,
        status: "open",
        ...(host ? { host } : {}),
        ...(after ? { after } : {}),
        ...(note ? { note } : {}),
      })
      if (!res.ok) {
        if (dispatchedIds.length > 0) input.onTasksMutated?.()
        return { ok: false, error: `Could not dispatch ${task.shortId} to ${label}: ${res.detail}` }
      }
      dispatchedIds.push(task.shortId)
    }
    input.onTasksMutated?.()
    const hostNote = host ? ` @ ${host}` : " (any host)"
    return { ok: true, message: `Queued ${dispatchedIds.join(" + ")} for ${label}${hostNote}`, tone: "good" }
  } catch (err) {
    return { ok: false, error: `${label} dispatch failed: ${err instanceof Error ? err.message : String(err)}` }
  }
}
