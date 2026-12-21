/**
 * The room plan of a batch task: the 5-hour windows in which the task may run.
 *
 * Only quotapus writes the plan - it is the one that knows the room left in the
 * subscription of the developer. rattorney reads it and nothing more: the plan decides
 * whether a batch task may be worked on now (SRQ-RAT-145).
 */

/** One window of the plan: the 5-hour window of the subscription in which the task runs. */
export interface RoomPlanWindow {
  /** The start of the window (ISO time). */
  start: string
  /** The end of the window (ISO time). */
  end: string
}

/** The kinds of a room plan. */
export type RoomPlanKind = "windows" | "next-week" | "unknown" | "unconfigured-model"

/** When a batch task may run. */
export interface RoomPlan {
  kind: RoomPlanKind
  /** The windows in which the task runs - only for the kind `windows`. */
  windows?: RoomPlanWindow[]
  /** Why the room is unknown - only for the kinds `unknown` and `unconfigured-model`. */
  reason?: string
  /** When the plan was written (ISO time). */
  writtenAt: string
}

/** The outcome of reading a written room plan. */
export type RoomPlanRead = { ok: true; plan: RoomPlan } | { ok: false; detail: string }

function isIsoTime(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
}

/**
 * Read a written room plan.
 *
 * The plan comes from quotapus as JSON, so it is checked before it enters the store: a
 * plan whose windows cannot be read would silently keep a batch task out of the ready
 * list, and the reason would be invisible.
 *
 * @param value the JSON quotapus wrote.
 * @param now the time the plan was written, when the JSON does not name one.
 */
export function readRoomPlan(value: unknown, now: Date = new Date()): RoomPlanRead {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, detail: "A room plan is a JSON object with a kind." }
  }
  const raw = value as Record<string, unknown>
  const kind = raw.kind
  if (
    kind !== "windows" &&
    kind !== "next-week" &&
    kind !== "unknown" &&
    kind !== "unconfigured-model"
  ) {
    return {
      ok: false,
      detail: `The kind of a room plan is "windows", "next-week", "unknown" or "unconfigured-model", but it is ${JSON.stringify(kind)}.`,
    }
  }
  const writtenAt = raw.writtenAt === undefined ? now.toISOString() : raw.writtenAt
  if (!isIsoTime(writtenAt)) {
    return { ok: false, detail: `The time the room plan was written is not a time: ${JSON.stringify(raw.writtenAt)}.` }
  }
  if (kind === "unknown" || kind === "unconfigured-model") {
    const reason = typeof raw.reason === "string" ? raw.reason.trim() : ""
    if (!reason) {
      return {
        ok: false,
        detail: `A room plan of the kind "${kind}" names the reason why the room is unknown.`,
      }
    }
    return { ok: true, plan: { kind, reason, writtenAt } }
  }
  if (kind === "next-week") {
    return { ok: true, plan: { kind, writtenAt } }
  }
  const windows = Array.isArray(raw.windows) ? raw.windows : []
  if (windows.length === 0) {
    return { ok: false, detail: "A room plan of the kind \"windows\" names at least one window." }
  }
  const read: RoomPlanWindow[] = []
  for (const entry of windows) {
    if (typeof entry !== "object" || entry === null) {
      return { ok: false, detail: "A window of the room plan is an object with a start and an end." }
    }
    const window = entry as Record<string, unknown>
    if (!isIsoTime(window.start) || !isIsoTime(window.end)) {
      return { ok: false, detail: "The start and the end of a window are times." }
    }
    if (Date.parse(window.end) <= Date.parse(window.start)) {
      return { ok: false, detail: `The window ${window.start} - ${window.end} ends before it starts.` }
    }
    read.push({ start: window.start, end: window.end })
  }
  return { ok: true, plan: { kind, windows: read, writtenAt } }
}

/**
 * Whether a room plan holds the current 5-hour window.
 *
 * A batch task without a plan is never ready: quotapus decides when a batch task runs,
 * and a task nobody planned is not planned for now. The same holds for a task whose model
 * left the configuration: quotapus has no room for it, so the task waits for a model that
 * runs it.
 */
export function roomPlanIncludesNow(plan: RoomPlan | undefined, nowMs: number): boolean {
  if (!plan || plan.kind !== "windows" || !plan.windows) return false
  return plan.windows.some((window) => {
    const start = Date.parse(window.start)
    const end = Date.parse(window.end)
    return start <= nowMs && nowMs < end
  })
}
