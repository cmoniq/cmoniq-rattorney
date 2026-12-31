import { basename } from "node:path"
import {
  isChatOnlyRecord,
  isJudgementNeeded,
  phaseOfRequest,
  questionsOfRequest,
  type Ambiguity,
  type MessageRecord,
  type RequestEntry,
  type RequirementRefs,
} from "../core/model.js"
import {
  REQUEST_ACCEPTED, REQUEST_SUPERSEDED, STATE_BLOCKED, STATE_QUESTION,
  STATE_READING, STATE_UNVALIDATED, STATE_VALIDATED, STATE_WORKING, type MessageState,
} from "../core/states.js"
import type { NoReplyDefault } from "../core/no-reply-default.js"
import type { RequestStaleSignal } from "../core/request-triage.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { LocalSessionControlSummary } from "./live-session-control.js"

/** Live operational phase of an in-flight request in the UI pipeline. */
export type LiveRequestPhase =
  | "reading"
  | "working"
  | "question"
  | "blocked"
  | "unvalidated"
  | "judgement-needed"
  | "validated"

const PHASE_PRIORITY: Readonly<Record<LiveRequestPhase, number>> = {
  question: 0,
  blocked: 1,
  "judgement-needed": 2,
  unvalidated: 3,
  working: 4,
  reading: 5,
  validated: 6,
}

const ATTENTION_PHASES: ReadonlySet<LiveRequestPhase> = new Set([
  "question",
  "blocked",
  "judgement-needed",
  "unvalidated",
])

const MAX_RECENT_PATHS = 20
const MAX_PROMPT_PREVIEW_CHARS = 180

/** One active/in-flight request rendered in the Live Requests visualization. */
export interface LiveRequestItem {
  readonly id: string
  readonly messageId: string
  readonly session: string
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly repoName?: string
  readonly title: string
  readonly requestedAction?: string
  readonly expectedResult?: string
  readonly higherGoal?: string
  readonly promptPreview: string
  readonly phase: LiveRequestPhase
  readonly messageState: MessageState
  readonly needsAttention: boolean
  readonly awaitingQuestions: readonly string[]
  readonly ambiguity?: Ambiguity
  readonly validation?: {
    readonly verdict: "completed" | "judgement needed"
    readonly evidence?: string
  }
  readonly taskId?: string
  readonly taskShortId?: string
  readonly incidentId?: string
  readonly tags: readonly string[]
  readonly continues?: string
  readonly requirements: readonly RequirementRefs[]
  readonly pathsCount: number
  readonly paths: readonly string[]
  readonly receivedAt: string
  readonly updatedAt: string
  readonly localControl?: LocalSessionControlSummary
  readonly staleSignals?: readonly RequestStaleSignal[]
  readonly noReplyDefault?: NoReplyDefault
}

/** One active agent session grouping its current in-flight requests. */
export interface LiveSessionGroup {
  readonly session: string
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly repoName?: string
  readonly messageId: string
  readonly messageState: MessageState
  readonly promptPreview: string
  readonly pathsCount: number
  readonly paths: readonly string[]
  readonly updatedAt: string
  readonly receivedAt: string
  readonly needsAttentionCount: number
  readonly workingCount: number
  readonly requests: readonly LiveRequestItem[]
  readonly localControl?: LocalSessionControlSummary
  readonly staleSignals?: readonly RequestStaleSignal[]
  readonly noReplyDefault?: NoReplyDefault
}

/** Phase-level pipeline counts for the live visualization header. */
export interface LiveRequestsCounts {
  readonly sessions: number
  readonly total: number
  readonly needsAttention: number
  readonly byPhase: Readonly<Record<LiveRequestPhase, number>>
}

/** Full JSON payload answered by `GET /api/requests` and pushed on `GET /api/requests/stream`. */
export interface LiveRequestsResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly digest: string
  readonly counts: LiveRequestsCounts
  readonly sessions: readonly LiveSessionGroup[]
  readonly requests: readonly LiveRequestItem[]
}

function isRequestConcluded(request: RequestEntry): boolean {
  if (request.decision !== undefined && request.decision !== null) return true
  return request.state === REQUEST_ACCEPTED || request.state === REQUEST_SUPERSEDED
}

function deriveLivePhase(request: RequestEntry, message: Pick<MessageRecord, "response">): LiveRequestPhase {
  const phase = phaseOfRequest(request, message)
  if (phase === STATE_VALIDATED && isJudgementNeeded(request)) return "judgement-needed"
  switch (phase) {
    case STATE_READING:
      return "reading"
    case STATE_BLOCKED:
      return "blocked"
    case STATE_QUESTION:
      return "question"
    case STATE_UNVALIDATED:
      return "unvalidated"
    case STATE_VALIDATED:
      return "validated"
    case STATE_WORKING:
    default:
      return "working"
  }
}

function compactPromptPreview(prompt: string | undefined): string {
  const normalized = (prompt ?? "").replace(/\s+/g, " ").trim()
  if (!normalized) return "(no prompt text)"
  if (normalized.length <= MAX_PROMPT_PREVIEW_CHARS) return normalized
  return `${normalized.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1)}…`
}

/** Resolve a readable repository name from a checkout or `.worktrees/<uuid>` path (`SRQ-RAT-212`). */
export function deriveRepoName(repo: string | undefined): string | undefined {
  if (!repo) return undefined
  const trimmed = repo.replace(/[\\/]+$/, "")
  if (!trimmed) return undefined
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length >= 3 && segments[segments.length - 2] === ".worktrees") {
    return segments[segments.length - 3]
  }
  if (segments.length >= 2 && segments[segments.length - 2]!.endsWith(".worktrees")) {
    const parent = segments[segments.length - 2]!.slice(0, -".worktrees".length)
    if (parent) return parent
  }
  return basename(trimmed)
}

function deriveRequestTitle(request: RequestEntry, promptPreview: string): string {
  const title = request.reading?.title?.trim()
  if (title) return title
  const action = request.reading?.["requested-action"]?.trim()
  if (action) return action.length <= 80 ? action : `${action.slice(0, 79)}…`
  return promptPreview
}

/** Optional tag lookup tables used to inherit tags from linked tasks and incidents. */
export interface LiveRequestTagLookup {
  readonly taskTags?: ReadonlyMap<string, readonly string[]>
  readonly incidentTags?: ReadonlyMap<string, readonly string[]>
}

function collectInheritedTags(
  taskId: string | undefined,
  incidentId: string | undefined,
  lookup: LiveRequestTagLookup | undefined,
): string[] {
  if (!lookup) return []
  const seen = new Set<string>()
  const out: string[] = []
  const append = (list: readonly string[] | undefined): void => {
    if (!list) return
    for (const tag of list) {
      if (!tag || seen.has(tag)) continue
      seen.add(tag)
      out.push(tag)
    }
  }
  if (taskId) append(lookup.taskTags?.get(taskId))
  if (incidentId) append(lookup.incidentTags?.get(incidentId))
  return out
}

function buildLiveItem(
  message: MessageRecord,
  request: RequestEntry,
  promptPreview: string,
  tagLookup?: LiveRequestTagLookup,
): LiveRequestItem {
  const phase = deriveLivePhase(request, message)
  const taskId = request.reading?.taskId?.trim() || undefined
  const incidentId = request.reading?.incidentId?.trim() || undefined
  const tags = collectInheritedTags(taskId, incidentId, tagLookup)
  const paths = (message.paths ?? []).slice(0, MAX_RECENT_PATHS)
  const repoName = deriveRepoName(message.repo)
  const awaitingQuestions = questionsOfRequest(request)
  const validation = request.validation
    ? {
        verdict: isJudgementNeeded(request) ? ("judgement needed" as const) : ("completed" as const),
        ...(request.validation.evidence ? { evidence: request.validation.evidence } : {}),
      }
    : undefined

  return {
    id: request.id,
    messageId: message.id,
    session: message.session,
    ...(message.ide ? { ide: message.ide } : {}),
    ...(message.branch ? { branch: message.branch } : {}),
    ...(message.repo ? { repo: message.repo } : {}),
    ...(repoName ? { repoName } : {}),
    title: deriveRequestTitle(request, promptPreview),
    ...(request.reading?.["requested-action"] ? { requestedAction: request.reading["requested-action"] } : {}),
    ...(request.reading?.["expected-result"] ? { expectedResult: request.reading["expected-result"] } : {}),
    ...(request.reading?.["higher-goal"] ? { higherGoal: request.reading["higher-goal"] } : {}),
    promptPreview,
    phase,
    messageState: message.state,
    needsAttention: ATTENTION_PHASES.has(phase),
    awaitingQuestions,
    ...(request.reading?.ambiguity ? { ambiguity: request.reading.ambiguity } : {}),
    ...(validation ? { validation } : {}),
    ...(request.noReplyDefault ? { noReplyDefault: request.noReplyDefault } : {}),
    ...(taskId ? { taskId, taskShortId: deriveShortTaskId(taskId) } : {}),
    ...(incidentId ? { incidentId } : {}),
    tags,
    ...(request.continues ? { continues: request.continues } : {}),
    requirements: request.reading?.requirements ?? [],
    pathsCount: message.paths?.length ?? 0,
    paths,
    receivedAt: message.received || message.updatedAt,
    updatedAt: message.updatedAt || message.received,
  }
}

function buildReadingPlaceholder(message: MessageRecord, promptPreview: string): LiveRequestItem {
  const paths = (message.paths ?? []).slice(0, MAX_RECENT_PATHS)
  const repoName = deriveRepoName(message.repo)
  return {
    id: `${message.stamp}_reading`,
    messageId: message.id,
    session: message.session,
    ...(message.ide ? { ide: message.ide } : {}),
    ...(message.branch ? { branch: message.branch } : {}),
    ...(message.repo ? { repo: message.repo } : {}),
    ...(repoName ? { repoName } : {}),
    title: promptPreview,
    promptPreview,
    phase: "reading",
    messageState: message.state,
    needsAttention: false,
    awaitingQuestions: [],
    tags: [],
    requirements: [],
    pathsCount: message.paths?.length ?? 0,
    paths,
    receivedAt: message.received || message.updatedAt,
    updatedAt: message.updatedAt || message.received,
  }
}

/** Build the read-only Live Requests overview payload for active sessions and in-flight requests. */
export function buildLiveRequestsOverview(
  messages: readonly MessageRecord[],
  nowMs: number = Date.now(),
  tagLookup?: LiveRequestTagLookup,
): LiveRequestsResponse {
  const byPhase: Record<LiveRequestPhase, number> = {
    reading: 0,
    working: 0,
    question: 0,
    blocked: 0,
    unvalidated: 0,
    "judgement-needed": 0,
    validated: 0,
  }

  const allRequests: LiveRequestItem[] = []
  const sessionMap = new Map<string, { message: MessageRecord; promptPreview: string; requests: LiveRequestItem[] }>()

  for (const message of messages) {
    if (isChatOnlyRecord(message)) continue
    const promptPreview = compactPromptPreview(message.prompt)
    const activeRequests: LiveRequestItem[] = []

    for (const req of message.requests ?? []) {
      if (isRequestConcluded(req)) continue
      activeRequests.push(buildLiveItem(message, req, promptPreview, tagLookup))
    }

    if (activeRequests.length === 0 && message.state === STATE_READING && (message.requests?.length ?? 0) === 0) {
      activeRequests.push(buildReadingPlaceholder(message, promptPreview))
    }

    if (activeRequests.length === 0) continue

    for (const item of activeRequests) {
      byPhase[item.phase] += 1
      allRequests.push(item)
    }

    const existing = sessionMap.get(message.session)
    if (!existing) {
      sessionMap.set(message.session, { message, promptPreview, requests: [...activeRequests] })
    } else {
      existing.requests.push(...activeRequests)
      if ((message.updatedAt || message.received).localeCompare(existing.message.updatedAt || existing.message.received) > 0) {
        existing.message = message
        existing.promptPreview = promptPreview
      }
    }
  }

  const compareRequest = (a: LiveRequestItem, b: LiveRequestItem): number => {
    const p = PHASE_PRIORITY[a.phase] - PHASE_PRIORITY[b.phase]
    if (p !== 0) return p
    return b.updatedAt.localeCompare(a.updatedAt)
  }

  allRequests.sort(compareRequest)

  const sessions: LiveSessionGroup[] = []
  for (const [session, entry] of sessionMap.entries()) {
    entry.requests.sort(compareRequest)
    const needsAttentionCount = entry.requests.filter((r) => r.needsAttention).length
    const workingCount = entry.requests.filter((r) => r.phase === "working" || r.phase === "reading").length
    const repoName = deriveRepoName(entry.message.repo)
    sessions.push({
      session,
      ...(entry.message.ide ? { ide: entry.message.ide } : {}),
      ...(entry.message.branch ? { branch: entry.message.branch } : {}),
      ...(entry.message.repo ? { repo: entry.message.repo } : {}),
      ...(repoName ? { repoName } : {}),
      messageId: entry.message.id,
      messageState: entry.message.state,
      promptPreview: entry.promptPreview,
      pathsCount: entry.message.paths?.length ?? 0,
      paths: (entry.message.paths ?? []).slice(0, MAX_RECENT_PATHS),
      updatedAt: entry.message.updatedAt || entry.message.received,
      receivedAt: entry.message.received || entry.message.updatedAt,
      needsAttentionCount,
      workingCount,
      requests: entry.requests,
    })
  }

  sessions.sort((a, b) => {
    if (a.needsAttentionCount !== b.needsAttentionCount) return b.needsAttentionCount - a.needsAttentionCount
    return b.updatedAt.localeCompare(a.updatedAt)
  })

  const needsAttention =
    byPhase.question + byPhase.blocked + byPhase["judgement-needed"] + byPhase.unvalidated

  const digest = allRequests
    .map((r) => `${r.id}:${r.phase}:${r.updatedAt}:${r.pathsCount}:${r.awaitingQuestions.length}:${r.tags.join(",")}`)
    .join("|")

  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    digest,
    counts: {
      sessions: sessions.length,
      total: allRequests.length,
      needsAttention,
      byPhase,
    },
    sessions,
    requests: allRequests,
  }
}
