import type { Store } from "../store/types.js"
import {
  findOpenRemediationTasks,
  formatOpenRemediationTasksWarning,
} from "./incident-open-tasks.js"
import {
  WORK_SCHEMA_VERSION,
  makeIncidentId,
  type Incident,
  type IncidentStatus,
} from "./work-model.js"
import type { WorkOutcome, WriteOptions } from "./work-outcome.js"
import { writeIncident } from "./work-store.js"

/**
 * The incidents of the work engine, as functions of the store.
 *
 * An incident is a problem under investigation - it lives in its own database and has its
 * own lifecycle. The functions live apart from the engine, so that the engine holds the
 * work on tasks and the file stays within its size budget.
 */

/** The fields a caller may change on an incident. */
export interface IncidentPatch {
  title?: string
  severity?: Incident["severity"]
  status?: IncidentStatus
  evidence?: string
  rootCause?: string
  remediationTaskIds?: string[]
  requestIds?: string[]
  commits?: string[]
  requirements?: Incident["requirements"]
}

/** The fields a caller names when it creates an incident. */
export interface CreateIncidentInput {
  id?: string
  title: string
  project: string
  severity?: Incident["severity"]
  status?: IncidentStatus
  requirements?: Incident["requirements"]
  evidence?: string
  rootCause?: string
  remediationTaskIds?: string[]
  requestIds?: string[]
  commits?: string[]
  now?: Date
}

/**
 * Create an incident.
 *
 * The id is derived from the date and the title when the caller does not name one, so a
 * second incident with the same title on the same day is refused as an existing document.
 */
export async function createIncident(
  store: Store,
  input: CreateIncidentInput,
): Promise<WorkOutcome<Incident>> {
  const now = input.now ?? new Date()
  const id = input.id ?? makeIncidentId(now, input.title)
  const stamp = now.toISOString()
  const incident: Incident = {
    id,
    schemaVersion: WORK_SCHEMA_VERSION,
    type: "incident",
    title: input.title,
    severity: input.severity ?? "medium",
    status: input.status ?? "open",
    project: input.project,
    ...(input.requirements ? { requirements: input.requirements } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
    ...(input.rootCause ? { rootCause: input.rootCause } : {}),
    remediationTaskIds: [...(input.remediationTaskIds ?? [])],
    requestIds: [...(input.requestIds ?? [])],
    commits: [...(input.commits ?? [])],
    createdAt: stamp,
    updatedAt: stamp,
  }
  return await writeIncident(store, incident, undefined, `Incident ${id} already exists.`)
}

/** Read one incident. */
export async function getIncident(store: Store, id: string): Promise<Incident | undefined> {
  const stored = await store.getIncident(id)
  return stored?.value
}

/** List the incidents, optionally of one project and one status. */
export async function listIncidents(
  store: Store,
  filter?: { project?: string; status?: IncidentStatus },
): Promise<Incident[]> {
  const docs = await store.listIncidents(filter)
  return docs.map((doc) => doc.value)
}

/** Change the fields of an incident. */
export async function updateIncident(
  store: Store,
  id: string,
  patch: IncidentPatch,
  opts?: WriteOptions,
): Promise<WorkOutcome<Incident>> {
  const stored = await store.getIncident(id)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Incident ${id} does not exist.` }
  }
  const incident = stored.value
  const next: Incident = { ...incident }
  if (patch.title !== undefined) next.title = patch.title
  if (patch.severity !== undefined) next.severity = patch.severity
  if (patch.status !== undefined) next.status = patch.status
  if (patch.evidence !== undefined) next.evidence = patch.evidence
  if (patch.rootCause !== undefined) next.rootCause = patch.rootCause
  if (patch.remediationTaskIds !== undefined) next.remediationTaskIds = [...patch.remediationTaskIds]
  if (patch.requestIds !== undefined) next.requestIds = [...patch.requestIds]
  if (patch.commits !== undefined) next.commits = [...patch.commits]
  if (patch.requirements !== undefined) next.requirements = patch.requirements
  next.updatedAt = (opts?.now ?? new Date()).toISOString()
  if (patch.status === "resolved" && incident.status !== "resolved") {
    next.resolvedAt = next.updatedAt
  }
  const outcome = await writeIncident(store, next, stored.rev)
  return patch.status === "resolved" ? await withOpenRemediationWarnings(store, outcome) : outcome
}

/** Name the task that remediates an incident (the link is added once). */
export async function linkIncidentTask(
  store: Store,
  incidentId: string,
  taskId: string,
): Promise<WorkOutcome<Incident>> {
  const stored = await store.getIncident(incidentId)
  if (!stored) {
    return { ok: false, reason: "not-found", detail: `Incident ${incidentId} does not exist.` }
  }
  const incident = stored.value
  if (incident.remediationTaskIds.includes(taskId)) {
    return { ok: true, value: incident }
  }
  return await updateIncident(store, incidentId, {
    remediationTaskIds: [...incident.remediationTaskIds, taskId],
  })
}

/** Close an incident: the status becomes `resolved`, the root cause is recorded. */
export async function resolveIncident(
  store: Store,
  params: { incidentId: string; rootCause?: string; now?: Date },
): Promise<WorkOutcome<Incident>> {
  const stored = await store.getIncident(params.incidentId)
  if (!stored) {
    return {
      ok: false,
      reason: "not-found",
      detail: `Incident ${params.incidentId} does not exist.`,
    }
  }
  const incident = stored.value
  const stamp = (params.now ?? new Date()).toISOString()
  const next: Incident = {
    ...incident,
    status: "resolved",
    ...(params.rootCause !== undefined ? { rootCause: params.rootCause } : {}),
    resolvedAt: stamp,
    updatedAt: stamp,
  }
  const outcome = await writeIncident(store, next, stored.rev)
  return await withOpenRemediationWarnings(store, outcome)
}

/** Attach non-blocking warnings when a resolved incident still links unfinished remediation tasks. */
async function withOpenRemediationWarnings(
  store: Store,
  outcome: WorkOutcome<Incident>,
): Promise<WorkOutcome<Incident>> {
  if (!outcome.ok || !outcome.value) return outcome
  const openRemediationTasks = await findOpenRemediationTasks(store, outcome.value)
  const warning = formatOpenRemediationTasksWarning(outcome.value.id, openRemediationTasks)
  if (!warning) return outcome
  return { ...outcome, openRemediationTasks, warning }
}
