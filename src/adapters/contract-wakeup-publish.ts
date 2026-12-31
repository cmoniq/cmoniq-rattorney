import { readFocus } from "@cmoniq/cmoniq-ide-adapter"
import { fetchRizzstructionsWithTimeout } from "../core/task-focus-publish.js"
import { buildDeferredWakeupsSnapshot, WAKE_UP_ALLOWED_STATUSES } from "../core/task-wakeup.js"
import {
  DEFERRED_WAKEUP_CONTRIBUTION_REF,
  type RattorneyContractContentRefs,
} from "../guidance/contract-contributions.js"
import { buildDeferredWakeupContributionRequest } from "../guidance/deferred-wakeup-contribution.js"
import { evaluateDeferredWakeupGuidance } from "../guidance/deferred-wakeup-policy.js"
import { needsDeferredWakeupStatusCheck, writeDeferredWakeupState } from "../guidance/deferred-wakeup-state.js"
import type { Store } from "../store/types.js"
import type { ContractStateSnapshot } from "./contract-state.js"

/** Per-event deterministic cue signals forwarded to rattorney's deferred-wakeup evaluator. */
export interface ContractWakeupSignals {
  readonly prompt?: string
  readonly command?: string
  readonly paths?: readonly string[]
  readonly turnKey?: string
  readonly advanceTurn?: boolean
  readonly activeProjects?: readonly string[]
}

/** Read observable contribution status (`deliveredRevision` and active presence) from `GET /state`. */
export async function readContributionStatusInfo(
  url: string,
  program: string,
  session: string,
  canonicalId: string,
  timeoutMs: number,
): Promise<{ readonly deliveredRevision?: number; readonly active: boolean } | undefined> {
  const query = new URLSearchParams({ program, session, contribution: canonicalId })
  try {
    const response = await fetchRizzstructionsWithTimeout(`${url}/state?${query.toString()}`, timeoutMs)
    if (!response?.ok) return undefined
    const body = (await response.json()) as {
      contribution?: { deliveredRevision?: unknown; state?: unknown }
    }
    const contribution = body.contribution
    if (!contribution) return { active: false }
    return {
      ...(typeof contribution.deliveredRevision === "number"
        ? { deliveredRevision: contribution.deliveredRevision }
        : {}),
      active: contribution.state !== "withdrawn" && contribution.state !== "expired",
    }
  } catch {
    return undefined
  }
}

/** Evaluate and publish or withdraw `rattorney/deferred-wakeup` for one session event. */
export async function publishDeferredWakeupForSession(params: {
  readonly url: string
  readonly program: string
  readonly session: string
  readonly store: Store
  readonly tasksEnabled: boolean
  readonly snapshot?: ContractStateSnapshot
  readonly turnKey?: string
  readonly signals?: ContractWakeupSignals
  readonly contentRefs?: RattorneyContractContentRefs
  readonly env: NodeJS.ProcessEnv
  readonly wakeupStateDir?: string
  readonly nowMs: number
  readonly timeoutMs: number
}): Promise<void> {
  const { url, program, session, store, tasksEnabled, snapshot, turnKey, signals, env, wakeupStateDir, nowMs, timeoutMs } = params
  const statusCheckNeeded = needsDeferredWakeupStatusCheck(program, session, env, wakeupStateDir)
  const waitingDocs =
    tasksEnabled && typeof store.listTasks === "function"
      ? await store.listTasks({ statuses: WAKE_UP_ALLOWED_STATUSES })
      : []
  const waitingTasks = buildDeferredWakeupsSnapshot(
    waitingDocs.map((doc) => doc.value),
    new Date(nowMs).toISOString(),
  ).tasks

  const signalPaths = uniqueStrings([...(signals?.paths ?? []), ...(snapshot?.paths ?? [])])

  // Zero HTTP overhead when no waiting wake-up tasks exist and no active wake-up needs withdrawal/charging.
  if (waitingTasks.length === 0 && !statusCheckNeeded) {
    if (signals?.command || signalPaths.length > 0 || signals?.advanceTurn) {
      const decision = evaluateDeferredWakeupGuidance({
        program,
        session,
        tasks: [],
        tasksEnabled,
        paths: signalPaths,
        ...(signals?.command ? { command: signals.command } : {}),
        ...(signals?.turnKey ?? turnKey ? { turnKey: signals?.turnKey ?? turnKey } : {}),
        ...(signals?.advanceTurn ? { advanceTurn: true } : {}),
        nowMs,
        env,
        stateDir: wakeupStateDir,
      })
      writeDeferredWakeupState(program, session, decision.nextState, env, wakeupStateDir)
    }
    return
  }

  const status = statusCheckNeeded
    ? await readContributionStatusInfo(url, program, session, DEFERRED_WAKEUP_CONTRIBUTION_REF, timeoutMs)
    : undefined
  const activeProjects = await collectSessionActiveProjects(url, program, session, store, snapshot, signals?.activeProjects, env, timeoutMs)
  const openRequests = extractOpenRequestTexts(snapshot)
  const req = buildDeferredWakeupContributionRequest({
    program,
    session,
    tasks: waitingTasks,
    tasksEnabled,
    activeProjects,
    paths: signalPaths,
    ...(signals?.command ? { command: signals.command } : {}),
    ...(signals?.prompt ? { prompt: signals.prompt } : {}),
    openRequests,
    ...(signals?.turnKey ?? turnKey ? { turnKey: signals?.turnKey ?? turnKey } : {}),
    ...(signals?.advanceTurn ? { advanceTurn: true } : {}),
    ...(status?.deliveredRevision !== undefined ? { deliveredRevision: status.deliveredRevision } : {}),
    ...(status !== undefined ? { hasActiveContribution: status.active } : {}),
    allowProjectGatedMatch: activeProjects.length === 0,
    contentRefs: params.contentRefs,
    env,
    stateDir: wakeupStateDir,
    nowMs,
  })
  if (req) {
    await fetchRizzstructionsWithTimeout(`${url}/state`, timeoutMs, req as unknown as Record<string, unknown>)
  }
}

async function collectSessionActiveProjects(
  url: string,
  program: string,
  session: string,
  store: Store,
  snapshot: ContractStateSnapshot | undefined,
  explicit: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string[]> {
  const projects: string[] = [...(explicit ?? [])]
  const storedFocus = readFocus(session, env)
  for (const ability of storedFocus?.abilities ?? []) {
    if (!ability.startsWith("target:")) continue
    const rest = ability.slice("target:".length)
    if (rest && !rest.includes(":")) projects.push(rest)
  }
  if (snapshot?.requirements?.claimedTask?.project) {
    projects.push(snapshot.requirements.claimedTask.project)
  } else if (typeof store.listTasks === "function") {
    try {
      const ongoing = await store.listTasks({ statuses: ["ongoing"] })
      for (const doc of ongoing) {
        if (doc.value.claim?.sessionId === session && doc.value.project) projects.push(doc.value.project)
      }
    } catch {
      // Best-effort project enrichment.
    }
  }
  projects.push(...(await readHeldTargetHandbooks(url, program, session, timeoutMs)))
  return uniqueStrings(projects)
}

async function readHeldTargetHandbooks(
  url: string,
  program: string,
  session: string,
  timeoutMs: number,
): Promise<readonly string[]> {
  const query = new URLSearchParams({ program, session, namespace: "target" })
  try {
    const response = await fetchRizzstructionsWithTimeout(`${url}/state?${query.toString()}`, timeoutMs)
    if (!response?.ok) return []
    const body = (await response.json()) as { value?: { handbooks?: unknown } }
    if (!Array.isArray(body.value?.handbooks)) return []
    return body.value.handbooks.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
  } catch {
    return []
  }
}

function extractOpenRequestTexts(snapshot: ContractStateSnapshot | undefined): readonly string[] {
  if (!snapshot?.activeRequests?.length) return []
  return snapshot.activeRequests
    .map((req) =>
      [req.meaning, req.expectedResult]
        .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
        .join(" "),
    )
    .filter((text) => text.length > 0)
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}
