import {
  isValidIsoCalendarDate,
  isWakeUpStatus,
  type DeferredWakeupItem,
  type TaskWakeCue,
} from "../core/task-wakeup.js"
import {
  MAX_DEFERRED_WAKEUP_COMMANDS,
  MAX_DEFERRED_WAKEUP_PATHS,
  readDeferredWakeupState,
  reconcileDeferredWakeupDelivery,
  type DeferredWakeupSessionState,
} from "./deferred-wakeup-state.js"

export {
  MAX_DEFERRED_WAKEUP_COMMANDS,
  MAX_DEFERRED_WAKEUP_PATHS,
  clearDeferredWakeupState,
  needsDeferredWakeupStatusCheck,
  readDeferredWakeupState,
  reconcileDeferredWakeupDelivery,
  writeDeferredWakeupState,
  type DeferredWakeupPublishedBatch,
  type DeferredWakeupSessionState,
} from "./deferred-wakeup-state.js"

/**
 * Rattorney-owned `deferred-wakeup` guidance policy (`SRQ-RAT-197`, `SRQ-RIZ-084`, `t-cc27f0`).
 *
 * Owns waiting-task eligibility, UTC date & snooze checks, AND semantics for `after` + `cue`,
 * active-project filtering for date-only tasks, per-turn allowance (max 2 per turn), overflow
 * counts, and exact task commands (`open` / `snooze` / `drop`).
 */

/** Maximum number of matched waiting tasks surfaced in a single turn to avoid context clutter. */
export const MAX_DEFERRED_WAKEUPS_PER_TURN = 2

const MS_PER_DAY = 86_400_000
const DEFAULT_SNOOZE_DAYS = 7
const MAX_TITLE_CHARS_FOR_LINE = 180

/** Deterministic session signals evaluated against waiting tasks (zero model calls). */
export interface DeferredWakeupSignals {
  readonly activeProjects?: readonly string[]
  readonly paths?: readonly string[]
  readonly commands?: readonly string[]
  readonly prompt?: string
  readonly openRequests?: readonly string[]
}

/** One waiting task whose wake-up trigger matched the current session context. */
export interface MatchedDeferredWakeup {
  readonly task: DeferredWakeupItem
  readonly reason: string
}

/** Bounded turn-level evaluation outcome ready to render into contribution facts. */
export interface DeferredWakeupMatchResult {
  readonly shown: readonly MatchedDeferredWakeup[]
  readonly overflowCount: number
  readonly matchProjects?: readonly string[]
}

/** Dynamic facts rendered into `rattorney/deferred-wakeup`. */
export interface DeferredWakeupFacts {
  readonly taskIds: readonly string[]
  readonly fullLines: readonly string[]
  readonly briefItems: readonly string[]
  readonly nudgeItems: readonly string[]
  readonly overflowLine: string
  readonly overflowNote: string
  readonly snoozeExample: string
}

/** Policy decision for `rattorney/deferred-wakeup`. */
export type DeferredWakeupDecision =
  | {
      readonly action: "publish"
      readonly facts: DeferredWakeupFacts
      readonly taskIds: readonly string[]
      readonly turnKey: string
      readonly matchProjects?: readonly string[]
      readonly nextState: DeferredWakeupSessionState
    }
  | { readonly action: "withdraw"; readonly nextState: DeferredWakeupSessionState }
  | { readonly action: "none"; readonly nextState: DeferredWakeupSessionState }

/** Inputs to `evaluateDeferredWakeupGuidance`. */
export interface DeferredWakeupPolicyInput {
  readonly program: string
  readonly session: string
  readonly tasks: readonly DeferredWakeupItem[]
  readonly tasksEnabled?: boolean
  readonly activeProjects?: readonly string[]
  readonly paths?: readonly string[]
  readonly command?: string
  readonly prompt?: string
  readonly openRequests?: readonly string[]
  readonly turnKey?: string
  readonly advanceTurn?: boolean
  readonly deliveredRevision?: number
  readonly hasActiveContribution?: boolean
  readonly allowProjectGatedMatch?: boolean
  readonly nowMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly stateDir?: string
}

interface NormalizedSignals {
  readonly activeProjects: ReadonlySet<string>
  readonly paths: readonly string[]
  readonly commands: readonly string[]
  readonly texts: readonly string[]
}

/** Evaluate which waiting (`backlog` or `blocked`) tasks should wake up right now (zero model calls). */
export function evaluateDeferredWakeupMatches(
  tasks: readonly DeferredWakeupItem[],
  signals: DeferredWakeupSignals,
  options: {
    readonly nowMs: number
    readonly nudgedTaskIds?: readonly string[]
    readonly shownThisTurn?: number
    readonly allowProjectGatedMatch?: boolean
  },
): DeferredWakeupMatchResult | undefined {
  if (!Array.isArray(tasks) || tasks.length === 0 || !Number.isFinite(options.nowMs)) return undefined

  const remainingTurnBudget = Math.max(
    0,
    MAX_DEFERRED_WAKEUPS_PER_TURN - Math.max(0, Math.floor(options.shownThisTurn ?? 0)),
  )
  if (remainingTurnBudget === 0) return undefined

  const today = new Date(options.nowMs).toISOString().slice(0, 10)
  const nudged = new Set(options.nudgedTaskIds ?? [])
  const normalized = normalizeSignals(signals)

  const matched: MatchedDeferredWakeup[] = []
  const deferredDateOnlyByProject = new Map<string, MatchedDeferredWakeup[]>()

  for (const task of tasks) {
    if (!isValidDeferredTask(task) || nudged.has(task.id)) continue
    const { after, cue, snoozedUntil } = task.wakeUp
    if (typeof snoozedUntil === "string" && isValidIsoCalendarDate(snoozedUntil) && today < snoozedUntil) continue

    const hasAfter = typeof after === "string" && isValidIsoCalendarDate(after)
    const hasCue = hasAnyCue(cue)
    if (!hasAfter && !hasCue) continue
    if (hasAfter && today < after) continue

    if (!hasCue) {
      const projectKey = task.project.trim().toLowerCase()
      if (normalized.activeProjects.has(projectKey)) {
        matched.push({ task, reason: `due since ${after} in ${task.project}` })
      } else if (options.allowProjectGatedMatch === true && normalized.activeProjects.size === 0) {
        const list = deferredDateOnlyByProject.get(projectKey) ?? []
        list.push({ task, reason: `due since ${after} in ${task.project}` })
        deferredDateOnlyByProject.set(projectKey, list)
      }
      continue
    }

    const cueReason = matchWakeCue(cue!, normalized)
    if (!cueReason) continue
    matched.push({
      task,
      reason: hasAfter ? `due since ${after} + matched ${cueReason}` : `matched ${cueReason}`,
    })
  }

  if (matched.length > 0) {
    return {
      shown: matched.slice(0, remainingTurnBudget),
      overflowCount: Math.max(0, matched.length - remainingTurnBudget),
    }
  }

  if (options.allowProjectGatedMatch === true && deferredDateOnlyByProject.size === 1) {
    const [[, entries]] = deferredDateOnlyByProject.entries()
    const canonicalProject = entries![0]!.task.project.trim()
    return {
      shown: entries!.slice(0, remainingTurnBudget),
      overflowCount: Math.max(0, entries!.length - remainingTurnBudget),
      matchProjects: [canonicalProject],
    }
  }

  return undefined
}

function truncateTitle(title: string): string {
  return title.length <= MAX_TITLE_CHARS_FOR_LINE ? title : `${title.slice(0, MAX_TITLE_CHARS_FOR_LINE - 1).trimEnd()}…`
}

/** Build the bounded dynamic fact payload rendered into `rattorney/deferred-wakeup`. */
export function buildDeferredWakeupFacts(result: DeferredWakeupMatchResult, nowMs: number): DeferredWakeupFacts {
  const snoozeExample = new Date(nowMs + DEFAULT_SNOOZE_DAYS * MS_PER_DAY).toISOString().slice(0, 10)
  const overflowNote =
    result.overflowCount > 0
      ? ` (+${result.overflowCount} more due — run \`rattorney task list --status backlog,blocked\` to inspect all.)`
      : ""
  const overflowLine = overflowNote ? `\n${overflowNote.trim()}` : ""

  return {
    fullLines: result.shown.map(({ task, reason }) => {
      const title = truncateTitle(task.title)
      return (
        `- **${task.shortId}** (${task.project}, ${task.status}): ${title} — ${reason}. ` +
        `Open: \`rattorney task update ${task.shortId} --status open\` · ` +
        `Snooze: \`rattorney task snooze ${task.shortId} --until ${snoozeExample}\` · ` +
        `Drop: \`rattorney task close ${task.shortId} --resolution dropped\``
      )
    }),
    briefItems: result.shown.map(({ task, reason }) => {
      const title = truncateTitle(task.title)
      return (
        `${task.shortId} "${title}" (${reason}; open: \`rattorney task update ${task.shortId} --status open\`, ` +
        `snooze: \`rattorney task snooze ${task.shortId} --until ${snoozeExample}\`, ` +
        `drop: \`rattorney task close ${task.shortId} --resolution dropped\`)`
      )
    }),
    nudgeItems: result.shown.map(({ task, reason }) => `${task.shortId} "${truncateTitle(task.title)}" (${reason})`),
    taskIds: result.shown.map(({ task }) => task.id),
    overflowLine,
    overflowNote,
    snoozeExample,
  }
}

/** Evaluate `rattorney/deferred-wakeup` guidance for one `(program, session)`. */
export function evaluateDeferredWakeupGuidance(input: DeferredWakeupPolicyInput): DeferredWakeupDecision {
  const nowMs = input.nowMs ?? Date.now()
  const reconciled = reconcileDeferredWakeupDelivery(
    readDeferredWakeupState(input.program, input.session, input.env, input.stateDir),
    input.deliveredRevision,
  )

  const recentCommands = appendUniqueBounded(
    reconciled.recentCommands,
    input.command ? [input.command] : [],
    MAX_DEFERRED_WAKEUP_COMMANDS,
  )
  const recentPaths = appendUniqueBounded(reconciled.recentPaths, input.paths ?? [], MAX_DEFERRED_WAKEUP_PATHS)
  const turnCounter = input.advanceTurn === true ? reconciled.turnCounter + 1 : reconciled.turnCounter
  const turnKey = input.turnKey ?? `turn:${turnCounter}`

  const hasLiveUnconfirmed =
    reconciled.lastPublishedRevision !== undefined &&
    reconciled.withdrawn !== true &&
    (reconciled.lastChargedRevision === undefined || reconciled.lastChargedRevision < reconciled.lastPublishedRevision)

  const baseState: DeferredWakeupSessionState = { ...reconciled, recentCommands, recentPaths, turnCounter }

  if (input.tasksEnabled === false) {
    return hasLiveUnconfirmed
      ? { action: "withdraw", nextState: { ...baseState, lastPublishedSignature: undefined, withdrawn: true } }
      : { action: "none", nextState: baseState }
  }

  const shownThisTurn = baseState.shownInTurn?.turnKey === turnKey ? baseState.shownInTurn.count : 0
  const matched = evaluateDeferredWakeupMatches(
    input.tasks,
    {
      activeProjects: input.activeProjects,
      paths: recentPaths,
      commands: recentCommands,
      prompt: input.prompt,
      openRequests: input.openRequests,
    },
    {
      nowMs,
      nudgedTaskIds: baseState.nudgedTaskIds,
      shownThisTurn,
      allowProjectGatedMatch: input.allowProjectGatedMatch === true,
    },
  )

  if (!matched) {
    return hasLiveUnconfirmed
      ? { action: "withdraw", nextState: { ...baseState, lastPublishedSignature: undefined, withdrawn: true } }
      : { action: "none", nextState: baseState }
  }

  const facts = buildDeferredWakeupFacts(matched, nowMs)
  const signature = JSON.stringify({ facts, matchProjects: matched.matchProjects ?? [] })
  if (hasLiveUnconfirmed && baseState.lastPublishedSignature === signature && input.hasActiveContribution !== false) {
    return { action: "none", nextState: baseState }
  }

  return {
    action: "publish",
    facts,
    taskIds: facts.taskIds,
    turnKey,
    ...(matched.matchProjects ? { matchProjects: matched.matchProjects } : {}),
    nextState: { ...baseState, lastPublishedSignature: signature, withdrawn: false },
  }
}

function appendUniqueBounded(existing: readonly string[], additions: readonly string[], max: number): string[] {
  let list = [...existing]
  for (const raw of additions) {
    const trimmed = typeof raw === "string" ? raw.trim() : ""
    if (!trimmed) continue
    list = [...list.filter((entry) => entry !== trimmed), trimmed]
  }
  return list.length > max ? list.slice(-max) : list
}

function normalizeSignals(signals: DeferredWakeupSignals): NormalizedSignals {
  const activeProjects = new Set(
    (signals.activeProjects ?? [])
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim().toLowerCase()),
  )
  const paths = (signals.paths ?? [])
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.replace(/\\/g, "/").toLowerCase())
  const commands = (signals.commands ?? [])
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim())
  const texts = [signals.prompt, ...(signals.openRequests ?? [])].filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  )
  return { activeProjects, paths, commands, texts }
}

function matchWakeCue(cue: TaskWakeCue, signals: NormalizedSignals): string | undefined {
  for (const raw of cue.projects ?? []) {
    if (typeof raw === "string" && raw.trim() && signals.activeProjects.has(raw.trim().toLowerCase())) {
      return `project "${raw.trim()}"`
    }
  }
  for (const raw of cue.paths ?? []) {
    if (typeof raw !== "string" || !raw.trim()) continue
    const needle = raw.trim().replace(/\\/g, "/").toLowerCase()
    if (signals.paths.some((path) => path.includes(needle))) return `path "${raw.trim()}"`
  }
  for (const raw of cue.commands ?? []) {
    if (typeof raw === "string" && raw.trim() && matchesCommandPattern(raw.trim(), signals.commands)) {
      return `command "${raw.trim()}"`
    }
  }
  for (const raw of cue.keywords ?? []) {
    if (typeof raw === "string" && raw.trim() && matchesKeyword(raw.trim(), signals.texts)) {
      return `keyword "${raw.trim()}"`
    }
  }
  return undefined
}

function matchesCommandPattern(pattern: string, commands: readonly string[]): boolean {
  if (commands.length === 0) return false
  try {
    const regex = new RegExp(pattern, "i")
    return commands.some((cmd) => regex.test(cmd))
  } catch {
    const needle = pattern.toLowerCase()
    return commands.some((cmd) => cmd.toLowerCase().includes(needle))
  }
}

function matchesKeyword(keyword: string, texts: readonly string[]): boolean {
  if (texts.length === 0) return false
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const regex = new RegExp(`(?<![a-z0-9])${escaped}`, "i")
  return texts.some((text) => regex.test(text))
}

function hasAnyCue(cue: TaskWakeCue | undefined): boolean {
  if (!cue || typeof cue !== "object") return false
  return (
    (Array.isArray(cue.paths) && cue.paths.length > 0) ||
    (Array.isArray(cue.commands) && cue.commands.length > 0) ||
    (Array.isArray(cue.keywords) && cue.keywords.length > 0) ||
    (Array.isArray(cue.projects) && cue.projects.length > 0)
  )
}

function isValidDeferredTask(value: unknown): value is DeferredWakeupItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Partial<DeferredWakeupItem>
  return Boolean(
    typeof rec.id === "string" && rec.id &&
    typeof rec.shortId === "string" && rec.shortId &&
    typeof rec.title === "string" && rec.title &&
    typeof rec.project === "string" && rec.project &&
    typeof rec.status === "string" && isWakeUpStatus(rec.status) &&
    rec.wakeUp && typeof rec.wakeUp === "object" && !Array.isArray(rec.wakeUp),
  )
}
