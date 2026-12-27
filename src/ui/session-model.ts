import { basename } from "node:path"
import {
  formatValidationVerdict,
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
  REQUEST_ACCEPTED,
  REQUEST_SUPERSEDED,
  STATE_BLOCKED,
  STATE_QUESTION,
  STATE_READING,
  STATE_UNVALIDATED,
  STATE_VALIDATED,
  STATE_WORKING,
  type MessageState,
} from "../core/states.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import type { LiveRequestPhase } from "./requests-model.js"

const MAX_SESSION_PATHS = 40

/** One request entry inside a session message turn. */
export interface SessionTurnRequest {
  readonly id: string
  readonly title: string
  readonly state: RequestEntry["state"]
  readonly phase: LiveRequestPhase | "accepted" | "superseded"
  readonly requestedAction?: string
  readonly expectedResult?: string
  readonly higherGoal?: string
  readonly awaitingQuestions: readonly string[]
  readonly ambiguity?: Ambiguity
  readonly validation?: {
    readonly verdict: "completed" | "judgement needed"
    readonly evidence?: string
  }
  readonly decision?: {
    readonly kind: "accepted" | "superseded"
    readonly at: string
    readonly reason?: string
    readonly commit?: string
  }
  readonly taskId?: string
  readonly taskShortId?: string
  readonly incidentId?: string
  readonly continues?: string
  readonly requirements: readonly RequirementRefs[]
}

/** One message turn in a session timeline. */
export interface SessionMessageTurn {
  readonly id: string
  readonly index?: number
  readonly stamp: string
  readonly receivedAt: string
  readonly updatedAt: string
  readonly state: MessageState
  readonly origin?: string
  readonly ide?: string
  readonly branch?: string
  readonly repoName?: string
  readonly prompt: string
  readonly chatOnly: boolean
  readonly chatNote?: string
  readonly facts?: string
  readonly paths: readonly string[]
  readonly requests: readonly SessionTurnRequest[]
}

/** Full read-only session timeline returned by `GET /api/sessions/:sessionId`. */
export interface SessionTimelineResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly session: string
  readonly ide?: string
  readonly branch?: string
  readonly repo?: string
  readonly repoName?: string
  readonly counts: {
    readonly messages: number
    readonly requests: number
    readonly openRequests: number
    readonly decidedRequests: number
    readonly touchedPaths: number
  }
  readonly touchedPaths: readonly string[]
  readonly messages: readonly SessionMessageTurn[]
}

function deriveRepoName(repo: string | undefined): string | undefined {
  if (!repo) return undefined
  const trimmed = repo.replace(/[\\/]+$/, "")
  return trimmed ? basename(trimmed) : undefined
}

function deriveTurnRequestPhase(
  req: RequestEntry,
  msg: Pick<MessageRecord, "response">,
): LiveRequestPhase | "accepted" | "superseded" {
  if (req.decision?.kind === "accepted" || req.state === REQUEST_ACCEPTED) return "accepted"
  if (req.decision?.kind === "superseded" || req.state === REQUEST_SUPERSEDED) return "superseded"
  const phase = phaseOfRequest(req, msg)
  if (phase === STATE_VALIDATED && isJudgementNeeded(req)) return "judgement-needed"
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

function mapTurnRequest(req: RequestEntry, msg: MessageRecord): SessionTurnRequest {
  const title =
    req.reading?.title?.trim() ||
    req.reading?.["requested-action"]?.trim() ||
    "(untitled request)"
  const taskId = req.reading?.taskId?.trim() || undefined
  const validation = req.validation
    ? {
        verdict: formatValidationVerdict(req.validation.verdict),
        ...(req.validation.evidence ? { evidence: req.validation.evidence } : {}),
      }
    : undefined

  return {
    id: req.id,
    title,
    state: req.state,
    phase: deriveTurnRequestPhase(req, msg),
    ...(req.reading?.["requested-action"] ? { requestedAction: req.reading["requested-action"] } : {}),
    ...(req.reading?.["expected-result"] ? { expectedResult: req.reading["expected-result"] } : {}),
    ...(req.reading?.["higher-goal"] ? { higherGoal: req.reading["higher-goal"] } : {}),
    awaitingQuestions: questionsOfRequest(req),
    ...(req.reading?.ambiguity ? { ambiguity: req.reading.ambiguity } : {}),
    ...(validation ? { validation } : {}),
    ...(req.decision
      ? {
          decision: {
            kind: req.decision.kind,
            at: req.decision.at,
            ...(req.decision.reason ? { reason: req.decision.reason } : {}),
            ...(req.decision.commit ? { commit: req.decision.commit } : {}),
          },
        }
      : {}),
    ...(taskId ? { taskId, taskShortId: deriveShortTaskId(taskId) } : {}),
    ...(req.reading?.incidentId ? { incidentId: req.reading.incidentId } : {}),
    ...(req.continues ? { continues: req.continues } : {}),
    requirements: req.reading?.requirements ?? [],
  }
}

/** Build the read-only chronological session timeline payload for `GET /api/sessions/:sessionId`. */
export function buildSessionTimeline(
  sessionId: string,
  messages: readonly MessageRecord[],
  nowMs: number = Date.now(),
): SessionTimelineResponse {
  const sorted = [...messages].sort((a, b) => (a.stamp || a.received).localeCompare(b.stamp || b.received))
  const pathSet = new Set<string>()
  let totalRequests = 0
  let openRequests = 0
  let decidedRequests = 0
  let latestIde: string | undefined
  let latestBranch: string | undefined
  let latestRepo: string | undefined

  const turns: SessionMessageTurn[] = sorted.map((msg) => {
    if (msg.ide) latestIde = msg.ide
    if (msg.branch) latestBranch = msg.branch
    if (msg.repo) latestRepo = msg.repo
    for (const p of msg.paths ?? []) pathSet.add(p)

    const requests = (msg.requests ?? []).map((req) => {
      totalRequests += 1
      const mapped = mapTurnRequest(req, msg)
      if (mapped.phase === "accepted" || mapped.phase === "superseded") decidedRequests += 1
      else openRequests += 1
      return mapped
    })

    const repoName = deriveRepoName(msg.repo)
    return {
      id: msg.id,
      ...(msg.index !== undefined ? { index: msg.index } : {}),
      stamp: msg.stamp,
      receivedAt: msg.received || msg.updatedAt,
      updatedAt: msg.updatedAt || msg.received,
      state: msg.state,
      ...(msg.origin ? { origin: msg.origin } : {}),
      ...(msg.ide ? { ide: msg.ide } : {}),
      ...(msg.branch ? { branch: msg.branch } : {}),
      ...(repoName ? { repoName } : {}),
      prompt: msg.prompt ?? "",
      chatOnly: isChatOnlyRecord(msg),
      ...(msg.message?.chat ? { chatNote: msg.message.chat } : {}),
      ...(msg.message?.facts ? { facts: msg.message.facts } : {}),
      paths: [...(msg.paths ?? [])],
      requests,
    }
  })

  const touchedPaths = [...pathSet].slice(0, MAX_SESSION_PATHS)
  const repoName = deriveRepoName(latestRepo)

  return {
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    session: sessionId,
    ...(latestIde ? { ide: latestIde } : {}),
    ...(latestBranch ? { branch: latestBranch } : {}),
    ...(latestRepo ? { repo: latestRepo } : {}),
    ...(repoName ? { repoName } : {}),
    counts: {
      messages: turns.length,
      requests: totalRequests,
      openRequests,
      decidedRequests,
      touchedPaths: pathSet.size,
    },
    touchedPaths,
    messages: turns,
  }
}
