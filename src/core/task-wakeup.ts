import type { Store } from "../store/types.js"
import { deriveShortTaskId } from "./task-short-id.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import { isTerminalStatus, type Task, type TaskStatus } from "./work-model.js"
import { checkFence, type WorkOutcome } from "./work-outcome.js"
import { writeTask } from "./work-store.js"

/**
 * Wake-up triggers on waiting (`backlog` or `blocked`) tasks (`SRQ-RAT-196`, `SRQ-RAT-197`).
 *
 * Retrospective facts belong in immutable memories; deferred intentions that should wake up
 * later belong on `backlog` or `blocked` tasks carrying a structured `wakeUp` condition.
 */

/** Machine-wide namespace published to rizzstructions for waiting tasks with wake-up triggers. */
export const DEFERRED_WAKEUPS_NAMESPACE = "deferred-wakeups"

/** Task statuses allowed to carry an active wake-up trigger. */
export const WAKE_UP_ALLOWED_STATUSES: readonly ("backlog" | "blocked")[] = ["backlog", "blocked"]

const ISO_CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const WAKE_UP_KEYS = new Set(["after", "cue", "snoozedUntil"])
const WAKE_CUE_KEYS = ["paths", "commands", "keywords", "projects"] as const
const WAKE_CUE_KEY_SET = new Set<string>(WAKE_CUE_KEYS)

/** Deterministic context signals that wake up a deferred task (matched with zero LLM calls). */
export interface TaskWakeCue {
  readonly paths?: readonly string[]
  readonly commands?: readonly string[]
  readonly keywords?: readonly string[]
  readonly projects?: readonly string[]
}

/**
 * Structured wake-up trigger stored on a `backlog` or `blocked` task.
 *
 * When both `after` and `cue` are set, both must hold (`AND` semantics: `after` gates `cue`).
 */
export interface TaskWakeUp {
  /** Earliest UTC calendar date (`YYYY-MM-DD`) on which this task may wake up. */
  readonly after?: string
  /** Deterministic context signals matched by rizzstructions. */
  readonly cue?: TaskWakeCue
  /** Optional UTC calendar date (`YYYY-MM-DD`) before which wake-up nudges stay silent. */
  readonly snoozedUntil?: string
}

/** Compact waiting-task entry published to rizzstructions without body or notes. */
export interface DeferredWakeupItem {
  readonly id: string
  readonly shortId: string
  readonly title: string
  readonly project: string
  readonly status: "backlog" | "blocked"
  readonly wakeUp: TaskWakeUp
}

/** Machine-wide `deferred-wakeups` snapshot published over `POST /state`. */
export interface DeferredWakeupsSnapshot {
  readonly publishedAt: string
  readonly tasks: readonly DeferredWakeupItem[]
}

/** Parameters for snoozing (or clearing snooze on) a waiting task's wake-up trigger. */
export interface SnoozeTaskParams {
  readonly taskId: string
  readonly until?: string
  readonly clear?: boolean
  readonly sessionId?: string
  readonly attempt?: number
  readonly now?: Date
}

/** Whether a string is a real ISO-8601 calendar date (`YYYY-MM-DD`). */
export function isValidIsoCalendarDate(value: string): boolean {
  const match = ISO_CALENDAR_DATE_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, day))
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  )
}

/** Whether a task status may hold an active wake-up trigger. */
export function isWakeUpStatus(status: TaskStatus): status is "backlog" | "blocked" {
  return status === "backlog" || status === "blocked"
}

function validateCueList(
  key: (typeof WAKE_CUE_KEYS)[number],
  raw: unknown,
): { ok: true; value: string[] } | { ok: false; detail: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      detail: `wakeUp.cue.${key} must be a non-empty array of non-empty strings.`,
    }
  }
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      return {
        ok: false,
        detail: `wakeUp.cue.${key} contains an empty or non-string entry (${JSON.stringify(entry)}).`,
      }
    }
    const trimmed = entry.trim()
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      cleaned.push(trimmed)
    }
  }
  return { ok: true, value: cleaned }
}

/** Validate and normalize a `TaskWakeCue` object. */
export function validateTaskWakeCue(
  raw: unknown,
): { ok: true; value: TaskWakeCue } | { ok: false; detail: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      detail: 'wakeUp.cue must be an object with one or more of: paths, commands, keywords, projects (for example {"keywords":["compaction"]}).',
    }
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!WAKE_CUE_KEY_SET.has(key)) {
      return {
        ok: false,
        detail: `wakeUp.cue does not allow field "${key}". Allowed cue fields: ${WAKE_CUE_KEYS.join(", ")}.`,
      }
    }
  }
  const cue: { paths?: string[]; commands?: string[]; keywords?: string[]; projects?: string[] } = {}
  for (const key of WAKE_CUE_KEYS) {
    if (obj[key] === undefined) continue
    const list = validateCueList(key, obj[key])
    if (!list.ok) return list
    cue[key] = list.value
  }
  if (Object.keys(cue).length === 0) {
    return {
      ok: false,
      detail: `wakeUp.cue must name at least one non-empty signal list (${WAKE_CUE_KEYS.join(", ")}).`,
    }
  }
  return { ok: true, value: cue }
}

/** Validate and normalize a `TaskWakeUp` object. */
export function validateTaskWakeUp(
  raw: unknown,
): { ok: true; value: TaskWakeUp } | { ok: false; detail: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      detail: 'wakeUp must be an object with "after" (YYYY-MM-DD), "cue" ({paths?,commands?,keywords?,projects?}), or both.',
    }
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!WAKE_UP_KEYS.has(key)) {
      return {
        ok: false,
        detail: `wakeUp does not allow field "${key}". Allowed fields: after, cue, snoozedUntil.`,
      }
    }
  }
  let after: string | undefined
  if (obj.after !== undefined) {
    if (typeof obj.after !== "string" || !isValidIsoCalendarDate(obj.after.trim())) {
      return {
        ok: false,
        detail: `wakeUp.after must be a valid YYYY-MM-DD calendar date, but got ${JSON.stringify(obj.after)}.`,
      }
    }
    after = obj.after.trim()
  }
  let snoozedUntil: string | undefined
  if (obj.snoozedUntil !== undefined) {
    if (typeof obj.snoozedUntil !== "string" || !isValidIsoCalendarDate(obj.snoozedUntil.trim())) {
      return {
        ok: false,
        detail: `wakeUp.snoozedUntil must be a valid YYYY-MM-DD calendar date, but got ${JSON.stringify(obj.snoozedUntil)}.`,
      }
    }
    snoozedUntil = obj.snoozedUntil.trim()
  }
  let cue: TaskWakeCue | undefined
  if (obj.cue !== undefined) {
    const parsedCue = validateTaskWakeCue(obj.cue)
    if (!parsedCue.ok) return parsedCue
    cue = parsedCue.value
  }
  if (after === undefined && cue === undefined) {
    return {
      ok: false,
      detail: 'wakeUp needs at least "after" (YYYY-MM-DD) or a non-empty "cue" ({paths?,commands?,keywords?,projects?}).',
    }
  }
  return {
    ok: true,
    value: {
      ...(after !== undefined ? { after } : {}),
      ...(cue !== undefined ? { cue } : {}),
      ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
    },
  }
}

/** Validate setting or updating a wake-up trigger against the task's resulting status. */
export function validateWakeUpForStatus(
  raw: unknown,
  resultingStatus: TaskStatus,
  taskId: string,
): { ok: true; value: TaskWakeUp } | { ok: false; detail: string } {
  if (!isWakeUpStatus(resultingStatus)) {
    return {
      ok: false,
      detail:
        `Task ${taskId} has status "${resultingStatus}", so a wake-up trigger cannot be attached ` +
        `(allowed statuses: backlog, blocked). Set --status backlog (or blocked) to defer it.`,
    }
  }
  return validateTaskWakeUp(raw)
}

/** Deep-copy a wake-up trigger so mutations never alias stored fields. */
export function cloneTaskWakeUp(wakeUp: TaskWakeUp): TaskWakeUp {
  return {
    ...(wakeUp.after !== undefined ? { after: wakeUp.after } : {}),
    ...(wakeUp.cue !== undefined
      ? {
          cue: {
            ...(wakeUp.cue.paths ? { paths: [...wakeUp.cue.paths] } : {}),
            ...(wakeUp.cue.commands ? { commands: [...wakeUp.cue.commands] } : {}),
            ...(wakeUp.cue.keywords ? { keywords: [...wakeUp.cue.keywords] } : {}),
            ...(wakeUp.cue.projects ? { projects: [...wakeUp.cue.projects] } : {}),
          },
        }
      : {}),
    ...(wakeUp.snoozedUntil !== undefined ? { snoozedUntil: wakeUp.snoozedUntil } : {}),
  }
}

/** Snooze (or clear snooze on) a waiting task carrying a wake-up trigger. */
export async function snoozeTaskRecord(
  store: Store,
  params: SnoozeTaskParams,
): Promise<WorkOutcome<Task>> {
  const stored = await store.getTask(params.taskId)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Task ${params.taskId} does not exist.` }
  }
  const task = stored.value
  const nowMs = clockMs(params.now)
  const fence = checkFence(task, params, nowMs)
  if (fence) return { ok: false, reason: "fenced", detail: fence }
  if (isTerminalStatus(task.status)) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: `Task ${task.id} is already closed (${task.status}) and cannot be snoozed.`,
    }
  }
  if (!isWakeUpStatus(task.status)) {
    return {
      ok: false,
      reason: "invalid-target",
      detail:
        `Task ${task.id} has status "${task.status}" and cannot be snoozed ` +
        `(only backlog or blocked tasks with a wake-up trigger can be snoozed).`,
    }
  }
  if (!task.wakeUp) {
    return {
      ok: false,
      reason: "invalid-target",
      detail:
        `Task ${task.id} has no wake-up trigger to snooze. ` +
        `Attach one first with \`rattorney task update ${deriveShortTaskId(task.id)} --wake-after <YYYY-MM-DD>\`.`,
    }
  }
  if (params.clear) {
    const nextWakeUp: TaskWakeUp = {
      ...(task.wakeUp.after !== undefined ? { after: task.wakeUp.after } : {}),
      ...(task.wakeUp.cue !== undefined ? { cue: cloneTaskWakeUp(task.wakeUp).cue } : {}),
    }
    const next: Task = { ...task, wakeUp: nextWakeUp, updatedAt: nowIso(params.now) }
    return await writeTask(store, next, stored.rev, { before: task, sessionId: params.sessionId })
  }
  const until = typeof params.until === "string" ? params.until.trim() : ""
  if (!isValidIsoCalendarDate(until)) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: `snoozedUntil must be a valid YYYY-MM-DD calendar date, but got ${JSON.stringify(params.until)}.`,
    }
  }
  const nextWakeUp: TaskWakeUp = { ...cloneTaskWakeUp(task.wakeUp), snoozedUntil: until }
  const next: Task = { ...task, wakeUp: nextWakeUp, updatedAt: nowIso(params.now) }
  return await writeTask(store, next, stored.rev, { before: task, sessionId: params.sessionId })
}

/**
 * Build the compact machine-wide `deferred-wakeups` snapshot for rizzstructions (`SRQ-RAT-197`).
 *
 * Includes only `backlog` and `blocked` tasks carrying a `wakeUp` trigger, omitting bodies and
 * notes and ordering deterministically by `after` date, then creation timestamp, then task ID.
 */
export function buildDeferredWakeupsSnapshot(
  tasks: readonly Task[],
  publishedAt: string = new Date().toISOString(),
): DeferredWakeupsSnapshot {
  const waiting: Array<{ readonly createdAt: string; readonly item: DeferredWakeupItem }> = []
  for (const task of tasks) {
    if (!isWakeUpStatus(task.status) || !task.wakeUp) continue
    waiting.push({
      createdAt: task.createdAt,
      item: {
        id: task.id,
        shortId: deriveShortTaskId(task.id),
        title: task.title,
        project: task.project,
        status: task.status,
        wakeUp: cloneTaskWakeUp(task.wakeUp),
      },
    })
  }
  waiting.sort((a, b) => {
    const afterA = a.item.wakeUp.after ?? "9999-99-99"
    const afterB = b.item.wakeUp.after ?? "9999-99-99"
    if (afterA !== afterB) return afterA < afterB ? -1 : 1
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0
  })
  return {
    publishedAt,
    tasks: waiting.map((entry) => entry.item),
  }
}
