import type { MessageRecord } from "./model.js"
import { newMarkId, type ContextLandmarkSpec, type ContextPlan } from "./context-marks.js"

/** Only the landmarks and task section consumed by squirrelevant (.specify/context.md). */
export function readingPlan(res: {
  readonly record?: MessageRecord
  readonly raisedIds?: readonly string[]
  readonly appliedDecisions?: readonly string[]
}): ContextPlan | undefined {
  const record = res.record
  if (!record) return undefined
  const messageId = record.id
  const landmarks: ContextLandmarkSpec[] = [
    { kind: "rattorney.message", origin: messageId, id: newMarkId() },
  ]
  for (const requestId of res.appliedDecisions ?? []) {
    landmarks.push({ kind: "rattorney.decision", origin: requestId, id: newMarkId() })
  }
  for (const requestId of res.raisedIds ?? []) {
    const request = record.requests.find((entry) => entry.id === requestId)
    const refs = request?.landmarks?.continues ? [request.landmarks.continues] : []
    landmarks.push({
      kind: "rattorney.request",
      origin: requestId,
      id: request?.landmarks?.request ?? newMarkId(),
      refs,
    })
  }
  return { landmarks }
}

/** The plan of the questions that are asked on a request. */
export function questionPlan(res: {
  readonly requestId?: string
  readonly questions?: readonly string[]
}): ContextPlan | undefined {
  if (!res.requestId) return undefined
  const requestId = res.requestId
  const landmarks: ContextLandmarkSpec[] = (res.questions ?? []).map(() => ({
    kind: "rattorney.question",
    origin: requestId,
    id: newMarkId(),
  }))
  return { landmarks }
}

export function verdictPlan(res: { readonly requestId?: string }): ContextPlan | undefined {
  if (!res.requestId) return undefined
  return { landmarks: [{ kind: "rattorney.validation", origin: res.requestId, id: newMarkId() }] }
}

/** One validation landmark per validated request in a batch validate_request call. */
export function batchVerdictPlan(requestIds: readonly string[]): ContextPlan | undefined {
  if (requestIds.length === 0) return undefined
  return {
    landmarks: requestIds.map((requestId) => ({
      kind: "rattorney.validation",
      origin: requestId,
      id: newMarkId(),
    })),
  }
}

/** The plan of the closing of requests: a landmark of the kind `rattorney.decision` per request. */
export function decisionPlan(requestIds: readonly string[]): ContextPlan {
  const landmarks: ContextLandmarkSpec[] = requestIds.map((requestId) => ({
    kind: "rattorney.decision",
    origin: requestId,
    id: newMarkId(),
  }))
  return { landmarks }
}

export function taskPlan(task: { readonly id: string }): ContextPlan {
  return { landmarks: [], section: { kind: "rattorney.task", origin: task.id } }
}

export function commitPlan(requestId: string): ContextPlan {
  return { landmarks: [{ kind: "rattorney.commit", origin: requestId, id: newMarkId() }] }
}
