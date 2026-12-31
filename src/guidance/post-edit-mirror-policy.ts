import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { xdgStateHome } from "@cmoniq/cmoniq-config"
import type { ContractStateActiveRequest, ContractStateRequestItem } from "../adapters/contract-state.js"

/**
 * Rattorney-owned `post-edit-mirror` guidance policy (`t-18fbe3`).
 *
 * Decides which newly modified repository files need a one-time post-edit accountability check,
 * tracks mirrored paths strictly per `(program, session)` across short-lived hook/CLI processes
 * and service restarts (zero cross-session leakage), distinguishes full vs same-turn compact
 * wording, and bounds each batch safely inside the 4,096 B `contribute.facts` envelope budget.
 */

const MAX_PATHS_PER_CHECK = 60
const MAX_PATH_LABEL_CHARS = 64
/** Leaves ample room inside `MAX_CONTRIBUTION_FACTS_BYTES` (4096 B) for `prefix`, `question`, and JSON framing. */
const MAX_BATCH_FACT_BYTES = 3200
const MAX_KNOWN_PATHS = 2000

const FULL_PREFIX = "Accountability check"
const COMPACT_PREFIX = "Post-edit check"
const FULL_QUESTION =
  "Does an active request need this change? If none does, undo it and state the consideration in the reply instead."
const COMPACT_QUESTION = "Needed by an active request?"

/** Persisted per-`(program, session)` mirror state kept in rattorney's state directory. */
export interface PostEditMirrorSessionState {
  readonly knownPaths: readonly string[]
  readonly pendingPaths: readonly string[]
  readonly inFlightPaths: readonly string[]
  readonly lastPublishedRevision?: number
  readonly lastPublishedTurnKey?: string
  readonly lastDeliveredTurnKey?: string
  readonly withdrawn?: boolean
}

/** Dynamic facts rendered into `rattorney/post-edit-mirror`. */
export interface PostEditMirrorFacts {
  readonly prefix: string
  readonly paths: readonly string[]
  readonly question: string
}

/** Policy decision produced for one published contract snapshot. */
export type PostEditMirrorDecision =
  | { readonly action: "publish"; readonly facts: PostEditMirrorFacts; readonly nextState: PostEditMirrorSessionState }
  | { readonly action: "withdraw"; readonly nextState: PostEditMirrorSessionState }
  | { readonly action: "none"; readonly nextState: PostEditMirrorSessionState }

/** Inputs to `evaluatePostEditMirrorGuidance`. */
export interface PostEditMirrorPolicyInput {
  readonly program: string
  readonly session: string
  readonly paths: readonly string[]
  readonly isChatOnly: boolean
  readonly activeRequests?: readonly ContractStateActiveRequest[]
  readonly requests?: readonly ContractStateRequestItem[]
  readonly turnKey?: string
  /** Latest confirmed `deliveredRevision` reported by rizzstructions `GET /state`, if known. */
  readonly deliveredRevision?: number
  readonly env?: NodeJS.ProcessEnv
  /** Optional explicit directory for per-session state persistence (tests). */
  readonly stateDir?: string
}

const EMPTY_STATE: PostEditMirrorSessionState = {
  knownPaths: [],
  pendingPaths: [],
  inFlightPaths: [],
}

/** In-memory mirror cache per state file path (keeps sandbox/read-only-HOME callers deterministic). */
const memoryMirrorStates = new Map<string, PostEditMirrorSessionState>()

function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdgStateHome(env), "rattorney", "post-edit-mirror")
}

function sessionStateFile(program: string, session: string, env?: NodeJS.ProcessEnv, stateDir?: string): string {
  const dir = stateDir ?? defaultStateDir(env)
  const digest = createHash("sha256").update(`${program}\0${session}`).digest("hex").slice(0, 32)
  return join(dir, `${digest}.json`)
}

/**
 * Whether `filePath` belongs to a Git repository (linked worktree `.git` file or `.git` directory).
 *
 * Rattorney records checkout files relative to repo root; external paths are absolute and checked
 * by walking upward for `.git`.
 */
export function isFileOfRepository(filePath: string): boolean {
  if (!isAbsolute(filePath)) return true
  for (let folder = dirname(filePath); ; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return true
    if (folder === dirname(folder)) return false
  }
}

/** Compact a long path label to at most 64 characters while preserving its trailing segments. */
export function compactPathLabel(filePath: string): string {
  if (filePath.length <= MAX_PATH_LABEL_CHARS) return filePath
  const parts = filePath.split("/").filter(Boolean)
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : filePath.slice(-MAX_PATH_LABEL_CHARS)
}

function hasActiveRequests(input: Pick<PostEditMirrorPolicyInput, "activeRequests" | "requests">): boolean {
  if ((input.activeRequests?.length ?? 0) > 0) return true
  return (input.requests ?? []).some((item) => item.outcome === "in progress")
}

/** Read persisted mirror state for `(program, session)` (empty when absent or corrupt). */
export function readPostEditMirrorState(
  program: string,
  session: string,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): PostEditMirrorSessionState {
  const file = sessionStateFile(program, session, env, stateDir)
  if (!existsSync(file)) return memoryMirrorStates.get(file) ?? EMPTY_STATE
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<PostEditMirrorSessionState>
    const loaded: PostEditMirrorSessionState = {
      knownPaths: Array.isArray(raw.knownPaths) ? raw.knownPaths.filter((p): p is string => typeof p === "string") : [],
      pendingPaths: Array.isArray(raw.pendingPaths) ? raw.pendingPaths.filter((p): p is string => typeof p === "string") : [],
      inFlightPaths: Array.isArray(raw.inFlightPaths) ? raw.inFlightPaths.filter((p): p is string => typeof p === "string") : [],
      ...(typeof raw.lastPublishedRevision === "number" ? { lastPublishedRevision: raw.lastPublishedRevision } : {}),
      ...(typeof raw.lastPublishedTurnKey === "string" ? { lastPublishedTurnKey: raw.lastPublishedTurnKey } : {}),
      ...(typeof raw.lastDeliveredTurnKey === "string" ? { lastDeliveredTurnKey: raw.lastDeliveredTurnKey } : {}),
      ...(raw.withdrawn === true ? { withdrawn: true } : {}),
    }
    memoryMirrorStates.set(file, loaded)
    return loaded
  } catch {
    return memoryMirrorStates.get(file) ?? EMPTY_STATE
  }
}

/** Atomically persist mirror state for `(program, session)` with mode `0o600` (best-effort when state dir is read-only). */
export function writePostEditMirrorState(
  program: string,
  session: string,
  state: PostEditMirrorSessionState,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): void {
  const file = sessionStateFile(program, session, env, stateDir)
  const bounded: PostEditMirrorSessionState = {
    ...state,
    knownPaths: state.knownPaths.length > MAX_KNOWN_PATHS ? state.knownPaths.slice(-MAX_KNOWN_PATHS) : state.knownPaths,
  }
  memoryMirrorStates.set(file, bounded)
  try {
    const dir = dirname(file)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(bounded), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    // Fail-open in read-only or sandboxed state homes; in-memory state remains authoritative for this process.
  }
}

function selectBoundedBatch(candidates: readonly string[]): {
  readonly batch: readonly string[]
  readonly overflow: readonly string[]
} {
  const batch: string[] = []
  let usedBytes = 2
  for (let i = 0; i < candidates.length; i += 1) {
    const raw = candidates[i]!
    const label = compactPathLabel(raw)
    const entryBytes = Buffer.byteLength(JSON.stringify(label), "utf8") + (batch.length > 0 ? 1 : 0)
    if (batch.length >= MAX_PATHS_PER_CHECK || (batch.length > 0 && usedBytes + entryBytes > MAX_BATCH_FACT_BYTES)) {
      return { batch, overflow: candidates.slice(i) }
    }
    batch.push(raw)
    usedBytes += entryBytes
  }
  return { batch, overflow: [] }
}

/**
 * Evaluate whether `rattorney/post-edit-mirror` should publish a new check, withdraw, or stay silent.
 *
 * Pure with respect to persistence: returns `nextState` so the caller commits state with the exact
 * allocated revision once ready.
 */
export function evaluatePostEditMirrorGuidance(input: PostEditMirrorPolicyInput): PostEditMirrorDecision {
  const prior = readPostEditMirrorState(input.program, input.session, input.env, input.stateDir)

  const delivered =
    prior.lastPublishedRevision !== undefined &&
    input.deliveredRevision !== undefined &&
    input.deliveredRevision >= prior.lastPublishedRevision

  const inFlight = delivered ? [] : [...prior.inFlightPaths]
  const lastDeliveredTurnKey = delivered
    ? (prior.lastPublishedTurnKey ?? prior.lastDeliveredTurnKey)
    : prior.lastDeliveredTurnKey

  const knownSet = new Set(prior.knownPaths)
  const pending = [...prior.pendingPaths]
  for (const path of input.paths) {
    if (!path || knownSet.has(path)) continue
    knownSet.add(path)
    if (isFileOfRepository(path)) pending.push(path)
  }
  const knownPaths = [...knownSet]

  const eligible = input.isChatOnly || hasActiveRequests(input)
  if (!eligible) {
    // Edits while no request is active must not be asked about now or carried into later requests.
    const nextState: PostEditMirrorSessionState = {
      knownPaths,
      pendingPaths: [],
      inFlightPaths: [],
      ...(prior.lastPublishedRevision !== undefined ? { lastPublishedRevision: prior.lastPublishedRevision } : {}),
      ...(lastDeliveredTurnKey !== undefined ? { lastDeliveredTurnKey } : {}),
      withdrawn: true,
    }
    if (prior.lastPublishedRevision !== undefined && prior.withdrawn !== true) {
      return { action: "withdraw", nextState }
    }
    return { action: "none", nextState }
  }

  // If the prior batch is still in flight and no new files arrived, let rizzstructions deliver it as-is.
  if (inFlight.length > 0 && pending.length === 0) {
    return {
      action: "none",
      nextState: {
        ...prior,
        knownPaths,
        pendingPaths: [],
        inFlightPaths: inFlight,
        ...(lastDeliveredTurnKey !== undefined ? { lastDeliveredTurnKey } : {}),
      },
    }
  }

  const combined = [...inFlight, ...pending]
  if (combined.length === 0) {
    return {
      action: "none",
      nextState: {
        ...prior,
        knownPaths,
        pendingPaths: [],
        inFlightPaths: [],
        ...(lastDeliveredTurnKey !== undefined ? { lastDeliveredTurnKey } : {}),
      },
    }
  }

  const { batch, overflow } = selectBoundedBatch(combined)
  const isRepeatInTurn =
    input.turnKey !== undefined && lastDeliveredTurnKey !== undefined && lastDeliveredTurnKey === input.turnKey

  const nextState: PostEditMirrorSessionState = {
    knownPaths,
    pendingPaths: overflow,
    inFlightPaths: batch,
    ...(prior.lastPublishedRevision !== undefined ? { lastPublishedRevision: prior.lastPublishedRevision } : {}),
    ...(input.turnKey !== undefined ? { lastPublishedTurnKey: input.turnKey } : {}),
    ...(lastDeliveredTurnKey !== undefined ? { lastDeliveredTurnKey } : {}),
    withdrawn: false,
  }

  return {
    action: "publish",
    facts: {
      prefix: isRepeatInTurn ? COMPACT_PREFIX : FULL_PREFIX,
      paths: batch.map(compactPathLabel),
      question: isRepeatInTurn ? COMPACT_QUESTION : FULL_QUESTION,
    },
    nextState,
  }
}
