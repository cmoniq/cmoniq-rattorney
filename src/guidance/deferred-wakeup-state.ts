import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { xdgStateHome } from "@cmoniq/cmoniq-config"

/**
 * Per-`(program, session)` persistence and confirmed-revision accounting for `rattorney/deferred-wakeup`.
 *
 * Tracks exact `revision -> { taskIds, turnKey }` batches so confirmed `deliveredRevision` from
 * `rizzstructions` charges only the exact waiting task IDs that were emitted, never spending
 * allowance on deferred, failed, or snapshot-superseded publications.
 */

/** Maximum recent shell commands retained per session for deterministic cue matching. */
export const MAX_DEFERRED_WAKEUP_COMMANDS = 20

/** Maximum recent file paths retained per session for deterministic cue matching. */
export const MAX_DEFERRED_WAKEUP_PATHS = 50

/** Maximum tracked in-flight revision -> taskIds mappings retained per session. */
const MAX_PUBLISHED_BATCHES = 32

/** One published contribution revision paired with the exact waiting task IDs it rendered. */
export interface DeferredWakeupPublishedBatch {
  readonly revision: number
  readonly taskIds: readonly string[]
  readonly turnKey: string
}

/** Persisted per-`(program, session)` deferred wake-up state owned by rattorney. */
export interface DeferredWakeupSessionState {
  readonly nudgedTaskIds: readonly string[]
  readonly shownInTurn?: { readonly turnKey: string; readonly count: number }
  readonly recentCommands: readonly string[]
  readonly recentPaths: readonly string[]
  readonly publishedBatches: readonly DeferredWakeupPublishedBatch[]
  readonly lastPublishedRevision?: number
  readonly lastChargedRevision?: number
  readonly lastPublishedSignature?: string
  readonly turnCounter: number
  readonly withdrawn?: boolean
}

const EMPTY_STATE: DeferredWakeupSessionState = {
  nudgedTaskIds: [],
  recentCommands: [],
  recentPaths: [],
  publishedBatches: [],
  turnCounter: 0,
}

const memoryWakeupStates = new Map<string, DeferredWakeupSessionState>()

function sessionStateFile(program: string, session: string, env?: NodeJS.ProcessEnv, stateDir?: string): string {
  const dir = stateDir ?? join(xdgStateHome(env ?? process.env), "rattorney", "deferred-wakeup")
  const digest = createHash("sha256").update(`${program}\0${session}`).digest("hex").slice(0, 32)
  return join(dir, `${digest}.json`)
}

/** Read persisted deferred-wakeup state for `(program, session)`. */
export function readDeferredWakeupState(
  program: string,
  session: string,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): DeferredWakeupSessionState {
  const file = sessionStateFile(program, session, env, stateDir)
  if (!existsSync(file)) return memoryWakeupStates.get(file) ?? EMPTY_STATE
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DeferredWakeupSessionState>
    const nudgedTaskIds = Array.isArray(raw.nudgedTaskIds)
      ? raw.nudgedTaskIds.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      : []
    const recentCommands = Array.isArray(raw.recentCommands)
      ? raw.recentCommands.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      : []
    const recentPaths = Array.isArray(raw.recentPaths)
      ? raw.recentPaths.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
      : []
    const publishedBatches = Array.isArray(raw.publishedBatches)
      ? raw.publishedBatches.filter(
          (entry): entry is DeferredWakeupPublishedBatch =>
            Boolean(entry) &&
            typeof entry === "object" &&
            typeof entry.revision === "number" &&
            Number.isInteger(entry.revision) &&
            entry.revision >= 1 &&
            typeof entry.turnKey === "string" &&
            Array.isArray(entry.taskIds) &&
            entry.taskIds.every((id: unknown): id is string => typeof id === "string" && id.length > 0),
        )
      : []
    const shownInTurn =
      raw.shownInTurn &&
      typeof raw.shownInTurn === "object" &&
      typeof raw.shownInTurn.turnKey === "string" &&
      typeof raw.shownInTurn.count === "number" &&
      Number.isInteger(raw.shownInTurn.count) &&
      raw.shownInTurn.count >= 0
        ? { turnKey: raw.shownInTurn.turnKey, count: raw.shownInTurn.count }
        : undefined
    const loaded: DeferredWakeupSessionState = {
      nudgedTaskIds,
      ...(shownInTurn ? { shownInTurn } : {}),
      recentCommands,
      recentPaths,
      publishedBatches,
      ...(typeof raw.lastPublishedRevision === "number" ? { lastPublishedRevision: raw.lastPublishedRevision } : {}),
      ...(typeof raw.lastChargedRevision === "number" ? { lastChargedRevision: raw.lastChargedRevision } : {}),
      ...(typeof raw.lastPublishedSignature === "string" ? { lastPublishedSignature: raw.lastPublishedSignature } : {}),
      turnCounter:
        typeof raw.turnCounter === "number" && Number.isInteger(raw.turnCounter) && raw.turnCounter >= 0
          ? raw.turnCounter
          : 0,
      ...(raw.withdrawn === true ? { withdrawn: true } : {}),
    }
    memoryWakeupStates.set(file, loaded)
    return loaded
  } catch {
    return memoryWakeupStates.get(file) ?? EMPTY_STATE
  }
}

/** Atomically persist deferred-wakeup state for `(program, session)` (mode `0o600`, fail-open). */
export function writeDeferredWakeupState(
  program: string,
  session: string,
  state: DeferredWakeupSessionState,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): void {
  const file = sessionStateFile(program, session, env, stateDir)
  const bounded: DeferredWakeupSessionState = {
    ...state,
    recentCommands: state.recentCommands.slice(-MAX_DEFERRED_WAKEUP_COMMANDS),
    recentPaths: state.recentPaths.slice(-MAX_DEFERRED_WAKEUP_PATHS),
    publishedBatches: state.publishedBatches.slice(-MAX_PUBLISHED_BATCHES),
  }
  memoryWakeupStates.set(file, bounded)
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(bounded), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    // Fail-open in read-only or sandboxed state homes; in-memory state stays authoritative for this process.
  }
}

/** Clear persisted deferred-wakeup state when a session ends or is deleted. */
export function clearDeferredWakeupState(
  program: string,
  session: string,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): void {
  const file = sessionStateFile(program, session, env, stateDir)
  memoryWakeupStates.delete(file)
  try {
    if (existsSync(file)) rmSync(file, { force: true })
  } catch {
    // Fail-open when state dir is read-only.
  }
}

/** Whether `(program, session)` has an unconfirmed deferred-wakeup batch that needs a `GET /state` status check. */
export function needsDeferredWakeupStatusCheck(
  program: string,
  session: string,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): boolean {
  const state = readDeferredWakeupState(program, session, env, stateDir)
  return (
    state.lastPublishedRevision !== undefined &&
    state.withdrawn !== true &&
    (state.lastChargedRevision === undefined || state.lastChargedRevision < state.lastPublishedRevision)
  )
}

/**
 * Reconcile confirmed `deliveredRevision` from rizzstructions against exact published batches.
 *
 * Only charges the exact `taskIds` and `turnKey` of `deliveredRevision`, so deferred, failed,
 * or snapshot-superseded revisions never mark unrelated task IDs seen or spend turn allowance.
 */
export function reconcileDeferredWakeupDelivery(
  prior: DeferredWakeupSessionState,
  deliveredRevision: number | undefined,
): DeferredWakeupSessionState {
  if (deliveredRevision === undefined) return prior
  if (prior.lastChargedRevision !== undefined && deliveredRevision <= prior.lastChargedRevision) return prior

  const batch = prior.publishedBatches.find((entry) => entry.revision === deliveredRevision)
  if (!batch) {
    return {
      ...prior,
      lastChargedRevision: deliveredRevision,
      publishedBatches: prior.publishedBatches.filter((entry) => entry.revision > deliveredRevision),
    }
  }

  const nudged = new Set(prior.nudgedTaskIds)
  for (const id of batch.taskIds) nudged.add(id)
  const sameTurn = prior.shownInTurn?.turnKey === batch.turnKey
  const shownInTurn = {
    turnKey: batch.turnKey,
    count: (sameTurn ? prior.shownInTurn!.count : 0) + batch.taskIds.length,
  }
  return {
    ...prior,
    nudgedTaskIds: [...nudged],
    shownInTurn,
    lastChargedRevision: deliveredRevision,
    publishedBatches: prior.publishedBatches.filter((entry) => entry.revision > deliveredRevision),
  }
}
