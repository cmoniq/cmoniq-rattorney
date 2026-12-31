import { makeMetaChip } from "./element.js"
import type { LiveRequestTriageSummary } from "./render-request-ticket.js"

const REQUEST_STALE_SIGNAL_LABELS: Readonly<Record<string, { readonly label: string; readonly tone: "warn" | "bad" }>> = {
  "linked-task-closed": { label: "Task closed", tone: "warn" },
  "linked-task-reclaimed": { label: "Task reclaimed", tone: "warn" },
  "linked-task-handed-off": { label: "Task handed off", tone: "warn" },
  "continued-in-session": { label: "Continued", tone: "warn" },
  "worktree-missing": { label: "Worktree gone", tone: "warn" },
  "process-not-running": { label: "Not running", tone: "warn" },
  "idle-over-24h": { label: "Idle >24h", tone: "warn" },
}

const INCIDENT_TRIAGE_SIGNAL_LABELS: Readonly<Record<string, { readonly label: string; readonly tone: "warn" | "bad" }>> = {
  "all-remediation-tasks-closed": { label: "All tasks closed", tone: "warn" },
  "remediation-task-missing": { label: "Task missing", tone: "bad" },
  "no-remediation-tasks-stale": { label: "Stale · no tasks", tone: "warn" },
  "mitigated-without-root-cause": { label: "No root cause", tone: "warn" },
  "resolved-with-open-remediation-tasks": { label: "Open task(s)", tone: "bad" },
  "task-lookup-unavailable": { label: "Tasks unchecked", tone: "warn" },
}

function appendSignalChips(
  container: HTMLElement,
  signals: readonly string[] | undefined,
  catalog: Readonly<Record<string, { readonly label: string; readonly tone: "warn" | "bad" }>>,
  dataAttr: "staleSignal" | "triageSignal",
  maxShown: number,
): void {
  if (!signals || signals.length === 0) return
  for (const sig of signals.slice(0, maxShown)) {
    const meta = catalog[sig] ?? { label: sig, tone: "warn" as const }
    const chip = makeMetaChip(meta.label, meta.tone)
    chip.dataset[dataAttr] = sig
    chip.title = `Advisory triage signal: ${sig}`
    container.appendChild(chip)
  }
  if (signals.length > maxShown) {
    const extra = makeMetaChip(`+${signals.length - maxShown} more`, "warn")
    extra.title = signals.slice(maxShown).join(", ")
    container.appendChild(extra)
  }
}

function enrichStaleSignalMeta(
  sig: string,
  base: { readonly label: string; readonly tone: "warn" | "bad" },
  triage: LiveRequestTriageSummary | undefined,
): { readonly label: string; readonly tone: "warn" | "bad"; readonly title: string } {
  const lt = triage?.linkedTask
  if (sig === "linked-task-closed" && lt) {
    const why = lt.resolution ?? lt.status
    return {
      label: why && why !== "resolved" ? `Task ${why}` : "Task closed",
      tone: base.tone,
      title: `Linked task ${lt.shortId} is closed (${why})`,
    }
  }
  if (sig === "linked-task-reclaimed" && lt) {
    return { label: base.label, tone: base.tone, title: `Linked task ${lt.shortId} is claimed by another session` }
  }
  if (sig === "linked-task-handed-off" && lt) {
    return {
      label: lt.handoffTo ? `Task → ${lt.handoffTo}` : base.label,
      tone: base.tone,
      title: `Linked task ${lt.shortId} was handed off${lt.handoffTo ? ` to ${lt.handoffTo}` : ""}`,
    }
  }
  if (sig === "worktree-missing" && triage?.worktree.path) {
    return { label: base.label, tone: base.tone, title: `Session worktree missing: ${triage.worktree.path}` }
  }
  return { ...base, title: `Advisory triage signal: ${sig}` }
}

/** Append compact read-only advisory `staleSignals` chips onto a live request row (`SRQ-RAT-218`). */
export function appendRequestStaleSignalChips(
  container: HTMLElement,
  signals: readonly string[] | undefined,
  maxShown = 2,
  triage?: LiveRequestTriageSummary,
): void {
  if (!signals || signals.length === 0) return
  for (const sig of signals.slice(0, maxShown)) {
    const base = REQUEST_STALE_SIGNAL_LABELS[sig] ?? { label: sig, tone: "warn" as const }
    const enriched = enrichStaleSignalMeta(sig, base, triage)
    const chip = makeMetaChip(enriched.label, enriched.tone)
    chip.dataset.staleSignal = sig
    chip.title = enriched.title
    container.appendChild(chip)
  }
  if (signals.length > maxShown) {
    const extra = makeMetaChip(`+${signals.length - maxShown} more`, "warn")
    extra.title = signals.slice(maxShown).join(", ")
    container.appendChild(extra)
  }
}

/** Append compact read-only advisory `triageSignals` chips onto an incident view (`SRQ-RAT-219`). */
export function appendIncidentTriageSignalChips(
  container: HTMLElement,
  signals: readonly string[] | undefined,
  maxShown = 2,
): void {
  appendSignalChips(container, signals, INCIDENT_TRIAGE_SIGNAL_LABELS, "triageSignal", maxShown)
}

/** Shape of an opt-in passive `no-reply default` rendered read-only in `rattorney ui` (`SRQ-RAT-217`). */
export interface UiNoReplyDefault {
  readonly kind: "accepted" | "superseded"
  readonly reason: string
  readonly onSessionEnd: boolean
  readonly afterHours?: number
  readonly armedAt: string
}

/** Append a compact read-only `no-reply default` chip onto a live request view (`SRQ-RAT-217`). */
export function appendNoReplyDefaultChip(
  container: HTMLElement,
  def: UiNoReplyDefault | undefined,
): void {
  if (!def) return
  const action = def.kind === "accepted" ? "accept" : "supersede"
  const windowSuffix = def.afterHours !== undefined ? ` · ${def.afterHours}h` : ""
  const chip = makeMetaChip(`No reply → ${action}${windowSuffix}`, "accent")
  chip.dataset.noReplyDefault = def.kind
  const triggers: string[] = []
  if (def.onSessionEnd) triggers.push("session close")
  if (def.afterHours !== undefined) triggers.push(`${def.afterHours}h idle`)
  chip.title = `No-reply default (${triggers.join(" or ")}): ${def.kind} — ${def.reason}`
  container.appendChild(chip)
}
