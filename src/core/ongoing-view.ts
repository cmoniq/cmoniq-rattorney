import { verdictOfRequest, type MessageRecord, type RequestEntry } from "./model.js"
import type { Task, TaskStatus } from "./work-model.js"
import type { Store } from "../store/types.js"

/**
 * The ongoing work of `rattorney`, reduced to what Reqcoon shows.
 *
 * The reduction is the boundary of the read-only access: the texts of the messages, the
 * decisions, the validations and the questions stay in the service. What leaves is the work
 * in flight - which request of which session works on which requirement, and since when.
 *
 * The service owns this reduction, because the service owns the records: it knows which
 * request is concluded, which one waits for an answer and which one is blocked.
 */

/** The requirement ids one request of `rattorney` names. */
export interface OngoingRequirements {
  /** The Reqcoon project the request belongs to. */
  readonly project: string
  /** The product requirement questions the request cites. */
  readonly prqs: readonly string[]
  /** The use cases the request cites. */
  readonly ucs: readonly string[]
  /** The system requirements the request cites. */
  readonly srqs: readonly string[]
}

/** One request of `rattorney` that is still in flight. */
export interface OngoingRequest {
  /** The id of the request inside its message record. */
  readonly id: string
  /** The headline of the request. */
  readonly title: string
  /** Where the request stands: reading, blocked, question, validated, unvalidated, working. */
  readonly phase: string
  /** The requirements the request cites. */
  readonly requirements: readonly OngoingRequirements[]
}

/** One message record of `rattorney`, reduced to what Reqcoon shows. */
export interface OngoingRecord {
  /** The id of the message record. */
  readonly id: string
  /** The session the request was raised in. */
  readonly session: string
  /** The branch of the checkout the session works in. */
  readonly branch?: string
  /** When the message carrying the request was received. */
  readonly receivedAt: string
  /** The files the session wrote while the request was active. */
  readonly paths: readonly string[]
  /** The requests of the record that are still in flight. */
  readonly requests: readonly OngoingRequest[]
}

/** Unfinished task statuses included in the read-only ongoing view (SRQ-RAT-003). */
const ACTIVE_ONGOING_TASK_STATUSES: readonly TaskStatus[] = ["open", "ongoing", "blocked"]

/** Machine-generated audit chain excluded from unfinished tracked task summaries. */
const AUDIT_PLANS_CHAIN = "audit-plans"

/** One unfinished non-`audit-plans` task of `rattorney`, reduced to project, status, and requirement IDs. */
export interface OngoingTask {
  readonly id: string
  readonly project: string
  readonly status: TaskStatus
  readonly requirements: readonly OngoingRequirements[]
}

/** The ongoing work of `rattorney`, as the service gives it away. */
export interface OngoingView {
  /** When the service read the records - the time of the data. */
  readonly generatedAt: string
  /** The records that carry work in flight. */
  readonly records: readonly OngoingRecord[]
  /** Unfinished non-`audit-plans` tasks reduced strictly to id, project, status, and requirement IDs. */
  readonly tasks: readonly OngoingTask[]
}

/** A string that carries something, read defensively. */
function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** A list of strings, read defensively. */
function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
}

/** The requirement ids one request names, read defensively. */
function readRequirements(raw: unknown): readonly OngoingRequirements[] {
  if (!Array.isArray(raw)) return []
  const refs: OngoingRequirements[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const project = asString(record.project)
    if (!project) continue
    refs.push({
      project,
      prqs: asStringArray(record.prqs),
      ucs: asStringArray(record.ucs),
      srqs: asStringArray(record.srqs),
    })
  }
  return refs
}

/** Whether a request waits for an answer to a question that was asked. */
function hasOpenQuestions(raw: unknown): boolean {
  if (typeof raw === "string") return raw.trim().length > 0
  if (Array.isArray(raw)) return raw.some((q) => typeof q === "string" && q.trim().length > 0)
  return false
}

/** Whether the request is concluded: it carries a decision or a concluded state. */
function isConcluded(request: RequestEntry): boolean {
  if (request.decision !== undefined && request.decision !== null) return true
  const state = request.state?.trim().toLowerCase()
  return state === "accepted" || state === "superseded"
}

/**
 * The phase of a request - where the work stands.
 *
 * A request that was never read is still being read. A request that waits for an answer is
 * a question, and a question outranks a blocked request: the answer is what unblocks it. A
 * request that was validated says so, and one that was answered but not validated waits for
 * the validation of its session.
 */
export function readPhase(request: RequestEntry, answered: boolean): string {
  if (!request.reading) return "reading"
  const awaiting = hasOpenQuestions(request.awaiting)
  if (!awaiting && verdictOfRequest(request) === "blocking") return "blocked"
  if (awaiting) return "question"
  if (request.validation) return "validated"
  if (answered) return "unvalidated"
  return "working"
}

/** The headline of a request, read defensively. */
function readTitle(request: RequestEntry): string {
  const reading = request.reading
  if (!reading) return "(untitled request)"
  return reading.title?.trim() || reading["requested-action"]?.trim() || "(untitled request)"
}

/** One message record of `rattorney`, reduced to what Reqcoon shows. */
function reduceRecord(message: MessageRecord): OngoingRecord | undefined {
  const answered = typeof message.response === "string" && message.response.trim().length > 0
  const requests: OngoingRequest[] = []
  for (const request of message.requests ?? []) {
    if (isConcluded(request)) continue
    requests.push({
      id: request.id,
      title: readTitle(request),
      phase: readPhase(request, answered),
      requirements: readRequirements(request.reading?.requirements),
    })
  }
  // A record without a request in flight is not ongoing work: it is the archive of what
  // was done, and the archive does not belong in the view of what happens now.
  if (requests.length === 0) return undefined
  return {
    id: message.id,
    session: message.session,
    ...(message.branch ? { branch: message.branch } : {}),
    receivedAt: message.received || message.updatedAt,
    paths: message.paths ?? [],
    requests,
  }
}

/** Reduce one unfinished non-`audit-plans` task to id, project, status, and cited requirements. */
function reduceTask(task: Task): OngoingTask | undefined {
  if (task.chain === AUDIT_PLANS_CHAIN) return undefined
  return {
    id: task.id,
    project: task.project,
    status: task.status,
    requirements: readRequirements(task.requirements),
  }
}

/**
 * Read the ongoing work out of the store.
 *
 * The service reads its own store: no client gets the database, and no client reads it
 * either. The view carries the work in flight, reduced unfinished non-`audit-plans` tasks,
 * and the time the data was read.
 */
export async function buildOngoingView(store: Store): Promise<OngoingView> {
  const [messages, storedTasks] = await Promise.all([
    store.listAllMessages({ openOnly: true }),
    store.listTasks({ statuses: ACTIVE_ONGOING_TASK_STATUSES }),
  ])
  const records: OngoingRecord[] = []
  for (const message of messages) {
    const record = reduceRecord(message)
    if (record) records.push(record)
  }
  const tasks: OngoingTask[] = []
  for (const stored of storedTasks) {
    const reduced = reduceTask(stored.value)
    if (reduced) tasks.push(reduced)
  }
  return { generatedAt: new Date().toISOString(), records, tasks }
}
