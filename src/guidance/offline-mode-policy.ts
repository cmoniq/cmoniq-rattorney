import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { xdgStateHome } from "@cmoniq/cmoniq-config"

/**
 * Rattorney-owned remote-server outage & `offline-mode` guidance policy (`t-459afd`).
 *
 * Distinguishes transient blips (`< 30 s`, silent) from sustained outages of the remote server
 * (`>= 30 s`),
 * announces one-shot recovery ONLY when offline guidance was actually delivered, and withdraws
 * silently if recovery overtakes a queued offline message before the host ever emits it.
 * State is strictly isolated per `(program, session)` and stays independent of `features.requests`
 * and `features.tasks`.
 */

/** Minimum sustained outage duration before injecting offline-mode guidance (default 30 s). */
export const DEFAULT_MIN_OUTAGE_MS = 30_000

/** Command an agent runs to verify whether the remote server answers again. */
export const BOARD_HEALTH_CHECK_COMMAND = "rattorney store health"

export type OfflineGuidancePhase = "online" | "pending" | "offline" | "recovered"

/** Persisted per-`(program, session)` remote-outage guidance state. */
export interface OfflineModeSessionState {
  readonly phase: OfflineGuidancePhase
  readonly firstSeenAt?: number
  readonly sinceIso?: string
  readonly lastPublishedRevision?: number
}

/** Dynamic facts rendered into `rattorney/offline-mode`. */
export interface OfflineModeFacts {
  readonly headline: string
  readonly details: readonly string[]
  readonly briefText: string
  readonly nudgeText: string
}

/** Policy decision for `rattorney/offline-mode`. */
export type OfflineModeDecision =
  | { readonly action: "publish"; readonly facts: OfflineModeFacts; readonly nextState: OfflineModeSessionState }
  | { readonly action: "withdraw"; readonly nextState: OfflineModeSessionState }
  | { readonly action: "none"; readonly nextState: OfflineModeSessionState }

/** Inputs to `evaluateOfflineModeGuidance`. */
export interface OfflineModePolicyInput {
  readonly program: string
  readonly session: string
  readonly offline: boolean
  readonly offlineSince?: string
  readonly nowMs?: number
  readonly minOutageMs?: number
  /** Latest confirmed `deliveredRevision` reported by rizzstructions `GET /state`, if known. */
  readonly deliveredRevision?: number
  readonly env?: NodeJS.ProcessEnv
  /** Optional explicit directory for per-session state persistence (tests). */
  readonly stateDir?: string
}

const ONLINE_STATE: OfflineModeSessionState = { phase: "online" }
const memoryOfflineStates = new Map<string, OfflineModeSessionState>()

function sessionStateFile(program: string, session: string, env?: NodeJS.ProcessEnv, stateDir?: string): string {
  const dir = stateDir ?? join(xdgStateHome(env ?? process.env), "rattorney", "offline-mode")
  const digest = createHash("sha256").update(`${program}\0${session}`).digest("hex").slice(0, 32)
  return join(dir, `${digest}.json`)
}

/** Read persisted offline-mode guidance state for `(program, session)`. */
export function readOfflineModeState(
  program: string,
  session: string,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): OfflineModeSessionState {
  const file = sessionStateFile(program, session, env, stateDir)
  if (!existsSync(file)) return memoryOfflineStates.get(file) ?? ONLINE_STATE
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<OfflineModeSessionState>
    const phase =
      raw.phase === "pending" || raw.phase === "offline" || raw.phase === "recovered" ? raw.phase : "online"
    const loaded: OfflineModeSessionState = {
      phase,
      ...(typeof raw.firstSeenAt === "number" ? { firstSeenAt: raw.firstSeenAt } : {}),
      ...(typeof raw.sinceIso === "string" ? { sinceIso: raw.sinceIso } : {}),
      ...(typeof raw.lastPublishedRevision === "number" ? { lastPublishedRevision: raw.lastPublishedRevision } : {}),
    }
    memoryOfflineStates.set(file, loaded)
    return loaded
  } catch {
    return memoryOfflineStates.get(file) ?? ONLINE_STATE
  }
}

/** Atomically persist offline-mode guidance state for `(program, session)` (mode `0o600`, fail-open). */
export function writeOfflineModeState(
  program: string,
  session: string,
  state: OfflineModeSessionState,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): void {
  const file = sessionStateFile(program, session, env, stateDir)
  if (state.phase === "online") {
    memoryOfflineStates.delete(file)
    try {
      if (existsSync(file)) rmSync(file, { force: true })
    } catch {
      // Fail-open when state dir is read-only.
    }
    return
  }
  memoryOfflineStates.set(file, state)
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    // Fail-open when state dir is read-only; in-memory state remains authoritative for this process.
  }
}

/** Clear persisted offline-mode state for a deleted session. */
export function clearOfflineModeState(
  program: string,
  session: string,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): void {
  writeOfflineModeState(program, session, ONLINE_STATE, env, stateDir)
}

/** Whether `(program, session)` currently tracks an active outage or recovery needing `GET /state` status. */
export function needsOfflineModeStatusCheck(
  program: string,
  session: string,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): boolean {
  const state = readOfflineModeState(program, session, env, stateDir)
  return (state.phase === "offline" || state.phase === "recovered") && state.lastPublishedRevision !== undefined
}

function resolveOutageStart(
  offlineSince: string | undefined,
  prior: OfflineModeSessionState,
  nowMs: number,
): { readonly startMs: number; readonly sinceIso: string } {
  const raw = offlineSince?.trim()
  if (raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return { startMs: parsed, sinceIso: raw }
  }
  if (prior.firstSeenAt !== undefined && prior.sinceIso) {
    return { startMs: prior.firstSeenAt, sinceIso: prior.sinceIso }
  }
  return { startMs: nowMs, sinceIso: new Date(nowMs).toISOString() }
}

/** Build the sustained-outage facts rendered into `rattorney/offline-mode`. */
export function buildOfflineFacts(sinceIso: string): OfflineModeFacts {
  return {
    headline: `Offline mode is active (the remote server has been unreachable since ${sinceIso}; local SQLite handles session contracts and the commit ledger while shared work items queue in the local cache):`,
    details: [
      `- Check whether the remote server answers again with \`${BOARD_HEALTH_CHECK_COMMAND}\` before assuming it is still down (do not probe raw ports or diagnose the containers of the remote server).`,
      `- Land normally with \`rattorney land\` when the git remote is reachable. If the git remote is also unreachable, keep commits safely on the session branch (never advance local \`main\` without pushing); start dependent follow-up work via \`rattorney worktree create <next> --from <current-branch>\`.`,
      `- Do not report the unreachable remote server as a blocker or finding, and do not offer A/B options to start services — include a single-line notice only (e.g. \`Offline since ${sinceIso}: remote server unreachable; shared work items queued for rattorney sync.\`).`,
    ],
    briefText: `Offline mode active (remote server down since ${sinceIso}; check with \`${BOARD_HEALTH_CHECK_COMMAND}\`): land via rattorney land if remote is reachable (otherwise keep commits on the session branch) and include a one-line offline notice.`,
    nudgeText: `Offline mode (down since ${sinceIso}; check: \`${BOARD_HEALTH_CHECK_COMMAND}\`): land via rattorney land when online or keep commits on the session branch, with a one-line notice.`,
  }
}

/** Build the one-shot recovery facts rendered into `rattorney/offline-mode`. */
export function buildRecoveryFacts(sinceIso: string): OfflineModeFacts {
  return {
    headline: `The remote server answers again (the outage since ${sinceIso} has ended) — offline mode is over.`,
    details: [
      "- Resume normal online operation: use the live task and request service and normal `rattorney land`.",
      `- Run \`${BOARD_HEALTH_CHECK_COMMAND}\` if you need to check sync status or queued writes.`,
    ],
    briefText: `The remote server answers again (outage since ${sinceIso} ended); resume normal online operation.`,
    nudgeText: "Remote server answers again; offline mode is over.",
  }
}

/**
 * Evaluate remote-outage guidance for `(program, session)`.
 *
 * - Transient outage (`< minOutageMs`): silent (`none`); clears quietly if recovered before threshold.
 * - Sustained outage (`>= minOutageMs`): publishes offline guidance once and lets `per-turn` cadence
 *   shorten subsequent turns while the outage persists.
 * - Recovery after a confirmed delivered outage: publishes a one-shot recovery notice, then withdraws
 *   silently once confirmed delivered so online prompts pay zero tokens.
 * - Recovery overtaking a queued (undelivered) offline message: withdraws immediately with zero
 *   spurious recovery notice.
 */
export function evaluateOfflineModeGuidance(input: OfflineModePolicyInput): OfflineModeDecision {
  const nowMs = input.nowMs ?? Date.now()
  const minOutageMs = input.minOutageMs ?? DEFAULT_MIN_OUTAGE_MS
  const prior = readOfflineModeState(input.program, input.session, input.env, input.stateDir)

  if (input.offline) {
    const { startMs, sinceIso } = resolveOutageStart(input.offlineSince, prior, nowMs)
    if (nowMs - startMs < minOutageMs) {
      const nextState: OfflineModeSessionState = { phase: "pending", firstSeenAt: startMs, sinceIso }
      // If a stale recovery notice was sitting active when a new brief outage began, withdraw it cleanly.
      if (prior.phase === "recovered" && prior.lastPublishedRevision !== undefined) {
        return { action: "withdraw", nextState }
      }
      return { action: "none", nextState }
    }
    if (prior.phase === "offline" && prior.sinceIso === sinceIso && prior.lastPublishedRevision !== undefined) {
      return { action: "none", nextState: prior }
    }
    return {
      action: "publish",
      facts: buildOfflineFacts(sinceIso),
      nextState: { phase: "offline", firstSeenAt: startMs, sinceIso },
    }
  }

  if (prior.phase === "online") return { action: "none", nextState: ONLINE_STATE }
  if (prior.phase === "pending") return { action: "none", nextState: ONLINE_STATE }

  const confirmedDelivered =
    prior.lastPublishedRevision !== undefined &&
    input.deliveredRevision !== undefined &&
    input.deliveredRevision >= prior.lastPublishedRevision

  if (prior.phase === "offline") {
    if (!confirmedDelivered) {
      // Queued offline message was overtaken by recovery before emission: drop it silently, zero recovery notice.
      return { action: "withdraw", nextState: ONLINE_STATE }
    }
    const sinceIso = prior.sinceIso ?? new Date(nowMs).toISOString()
    return {
      action: "publish",
      facts: buildRecoveryFacts(sinceIso),
      nextState: { phase: "recovered", firstSeenAt: prior.firstSeenAt, sinceIso },
    }
  }

  // prior.phase === "recovered": withdraw silently once confirmed delivered; otherwise let it deliver on next prompt.
  if (confirmedDelivered) {
    return { action: "withdraw", nextState: ONLINE_STATE }
  }
  return { action: "none", nextState: prior }
}
