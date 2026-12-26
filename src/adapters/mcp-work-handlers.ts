import * as plans from "../core/context-plans.js"
import { MemoryEngine, memorySearchOmittedNote } from "../core/memory-engine.js"
import { summarizeMemory } from "../core/memory-summary.js"
import type { IncidentSeverity, IncidentStatus, TaskResolution, TaskStatus } from "../core/work-model.js"
import { summarizeIncidentWithWarnings } from "../core/incident-open-tasks.js"
import { summarizeIncident, summarizeTask } from "../core/work-summary.js"
import { WorkEngine } from "../core/work-engine.js"
import { coerceJsonArray } from "./json-array.js"
import { nearestId } from "../logging/refusal-message.js"
import { runFocusWorkTool } from "./mcp-focus-work.js"
import { withBatchWarning } from "./context-output.js"
import { jsonResult, markedJsonResult, textResult } from "./mcp-results.js"
import { evaluateCloseTaskCheckIn } from "../lifecycle/telemetry.js"
import { resolveSession } from "./mcp-session.js"
import { runGetTaskHistory } from "./mcp-task-history.js"
import { runGetTask } from "./mcp-task.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"
import { mergeFeatures } from "../charter/features.js"
import { isReqcoonActive } from "../charter/reqcoon-registry.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { createRequirementLookup } from "./requirement-lookup.js"
import {
  applyTaskCreateArguments,
  readTaskCreateArguments,
  type TaskRequirementOptions,
} from "./task-create-argument.js"
import {
  applyTaskUpdateArguments,
  readTaskUpdateArguments,
} from "./task-update-argument.js"

/**
 * The work tools of the MCP server.
 *
 * The read tools answer with the compact summary; only `get_task`, `get_incident` and `get_memory` carry the whole record.
 */

/**
 * What the reader of the task arguments needs to know about the workspace.
 *
 * The ids of the requirements are resolved against the projects of the workspace, and the text
 * hashes of the requirement context come from reqcoon.
 */
function requirementOptionsOf(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): TaskRequirementOptions {
  const features = mergeFeatures(deps.features)
  const root = deps.repoRoot
  if (!isReqcoonActive(features, deps.env) || !root) return {}
  return {
    projects: requirementProjectsFor(root),
    lookup: createRequirementLookup({ root }),
    session: typeof args.session === "string" ? args.session : undefined,
  }
}
const AUDIT_PLANS_CHAIN = "audit-plans"

async function runListTasks(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const explicitChain = typeof args.chain === "string" && args.chain.length > 0 ? args.chain : undefined
  const includeAll = args.includeAll === true
  const rawTasks = await work.listTasks({
    ...(typeof args.project === "string" ? { project: args.project } : {}),
    ...(explicitChain ? { chain: explicitChain } : {}),
    ...(typeof args.status === "string" ? { status: args.status as TaskStatus } : {}),
  })
  const tasks = explicitChain || includeAll ? rawTasks : rawTasks.filter((t) => t.chain !== AUDIT_PLANS_CHAIN)
  return jsonResult(tasks.map(summarizeTask))
}

async function runListReadyTasks(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const tasks = await work.listReadyTasks({
    ...(typeof args.project === "string" ? { project: args.project } : {}),
    ...(typeof args.chain === "string" ? { chain: args.chain } : {}),
  })
  return jsonResult(tasks.map(summarizeTask))
}

async function runListIncidents(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const incidents = await work.listIncidents({
    ...(typeof args.project === "string" ? { project: args.project } : {}),
  })
  const filtered =
    typeof args.status === "string"
      ? incidents.filter((incident) => incident.status === args.status)
      : incidents
  return jsonResult(filtered.map(summarizeIncident))
}

async function runGetIncident(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  if (!id) return textResult("An incident id is required.")
  const incident = await work.getIncident(id)
  if (!incident) {
    const known = await work.listIncidents()
    const nearest = nearestId(id, known.map((entry) => entry.id))
    return textResult(
      nearest === undefined
        ? `Incident ${id} does not exist.`
        : `Incident ${id} does not exist. Did you mean ${nearest}?`,
    )
  }
  return jsonResult(incident)
}

async function runCreateTask(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const parsed = await readTaskCreateArguments(args)
  const res = await applyTaskCreateArguments(work, parsed, requirementOptionsOf(args, deps))
  const warning = parsed.batch?.warning
  if (!res.ok || !res.value) {
    return textResult(withBatchWarning(warning, res.detail ?? "The task could not be created."))
  }
  return markedJsonResult(plans.taskPlan(res.value), summarizeTask(res.value), warning)
}

async function runClaimTask(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const res = await work.claimTask({
    taskId: id,
    sessionId: await resolveSession(args, deps),
    ...(typeof args.worktree === "string" ? { worktree: args.worktree } : {}),
    ...(typeof args.branch === "string" ? { branch: args.branch } : {}),
    ...(typeof args.leaseMinutes === "number"
      ? { leaseMs: args.leaseMinutes * 60_000 }
      : {}),
  })
  if (!res.ok || !res.value) return textResult(res.detail ?? `Task ${id} could not be claimed.`)
  return jsonResult(summarizeTask(res.value))
}

async function runReleaseTask(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const res = await work.releaseTask({
    taskId: id,
    sessionId: await resolveSession(args, deps),
    force: args.force === true,
  })
  if (!res.ok || !res.value) return textResult(res.detail ?? `Task ${id} could not be released.`)
  return jsonResult(summarizeTask(res.value))
}

async function runUpdateTask(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  // The project of the task decides the model of a marking that names none: it is the
  // project the task moves to, or the project it belongs to (SRQ-RAT-160).
  const stored = await work.getTask(id)
  const parsed = await readTaskUpdateArguments(args, {
    project: typeof args.project === "string" ? args.project : stored?.project,
  })
  const res = await applyTaskUpdateArguments(
    work,
    id,
    parsed,
    await resolveSession(args, deps),
    requirementOptionsOf(args, deps),
  )
  const warning = parsed.batch?.warning
  if (!res.ok) {
    return textResult(withBatchWarning(warning, res.detail ?? `Task ${id} could not be updated.`))
  }
  const current = res.value ?? stored
  return markedJsonResult(
    current ? plans.taskPlan(current) : plans.taskPlan({ id }),
    current ? summarizeTask(current) : { id },
    warning,
  )
}

async function runCloseTask(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const resolution = (args.resolution ?? "completed") as TaskResolution
  const sessionId = await resolveSession(args, deps)
  const res = await work.closeTask({
    taskId: id,
    resolution,
    sessionId,
    force: args.force === true,
  })
  if (!res.ok || !res.value) {
    const blocking = (res.blocking ?? []).map((item) => `#${item.index} ${item.check} (${item.status})`)
    const detail = res.detail ?? `Task ${id} could not be closed.`
    return textResult(blocking.length > 0 ? `${detail} Open checks: ${blocking.join(", ")}.` : detail)
  }
  const advisory = evaluateCloseTaskCheckIn({ resolution, sessionId })
  if (advisory !== null) {
    return {
      content: [
        { type: "text", text: JSON.stringify(summarizeTask(res.value), null, 2) },
        { type: "text", text: advisory },
      ],
    }
  }
  return jsonResult(summarizeTask(res.value))
}

async function runReportIncident(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const title = typeof args.title === "string" ? args.title.trim() : ""
  const project = typeof args.project === "string" ? args.project.trim() : ""
  if (!title || !project) return textResult("An incident needs a title and a project.")
  const res = await work.createIncident({
    title,
    project,
    severity: (args.severity ?? "medium") as IncidentSeverity,
    ...(typeof args.evidence === "string" ? { evidence: args.evidence } : {}),
  })
  if (!res.ok || !res.value) return textResult(res.detail ?? "The incident could not be opened.")
  return jsonResult(summarizeIncident(res.value))
}

async function runUpdateIncident(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  let incident = await work.updateIncident(id, {
    ...(typeof args.status === "string" ? { status: args.status as IncidentStatus } : {}),
    ...(typeof args.rootCause === "string" ? { rootCause: args.rootCause } : {}),
  })
  if (!incident.ok || !incident.value) {
    return textResult(incident.detail ?? `Incident ${id} could not be updated.`)
  }
  if (typeof args.linkTask === "string" && args.linkTask.trim()) {
    const linked = await work.linkIncidentTask(id, args.linkTask.trim())
    if (!linked.ok || !linked.value) {
      return textResult(linked.detail ?? `Incident ${id} could not link the task.`)
    }
    incident = linked
  }
  const openTasks =
    args.status === "resolved" ? await work.findOpenRemediationTasks(incident.value!) : []
  return jsonResult(summarizeIncidentWithWarnings(incident.value!, openTasks))
}

/** The memory engine of the call - the deps may carry one, otherwise it is built from the store. */
function memoryEngine(deps: RattorneyMcpDeps): MemoryEngine {
  return deps.memories ?? new MemoryEngine(deps.store)
}

/** The maximum number of documents a listing carries, when the caller names one. */
function listingLimit(args: Record<string, unknown>): number | undefined {
  const raw = args.limit
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined
  return raw
}

/** The tags of a call - a transport may deliver them as an array or as a JSON string. */
function tagsOf(args: Record<string, unknown>): string[] {
  return (coerceJsonArray<string>(args.tags) ?? []).map((tag) => String(tag).trim()).filter(Boolean)
}

async function runAddMemory(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const body = typeof args.body === "string" ? args.body : ""
  if (!body.trim()) {
    return textResult("A memory needs a body: it is the Markdown that is kept, verbatim.")
  }
  const tags = tagsOf(args)
  const supersedes = (coerceJsonArray<string>(args.supersedes) ?? [])
    .map((id) => String(id).trim())
    .filter(Boolean)
  const memory = await memoryEngine(deps).add({
    body,
    ...(typeof args.title === "string" ? { title: args.title } : {}),
    ...(typeof args.date === "string" ? { date: args.date } : {}),
    ...(tags.length ? { tags } : {}),
    ...(typeof args.id === "string" ? { id: args.id } : {}),
    ...(supersedes.length ? { supersedes } : {}),
  })
  return jsonResult(summarizeMemory(memory))
}

async function runListMemories(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const tags = tagsOf(args)
  const docs = await memoryEngine(deps).list({
    ...(tags.length ? { tags } : {}),
    ...(typeof args.since === "string" ? { since: args.since } : {}),
    ...(typeof args.until === "string" ? { until: args.until } : {}),
    ...(typeof args.supersedes === "string" ? { supersedes: args.supersedes } : {}),
  })
  const limit = listingLimit(args)
  const shown = limit ? docs.slice(0, limit) : docs
  return jsonResult(shown.map((doc) => summarizeMemory(doc.value)))
}

async function runGetMemory(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const id = typeof args.id === "string" ? args.id : ""
  const doc = await memoryEngine(deps).get(id)
  if (!doc) return textResult(`No memory with the id ${id}.`)
  // The full memory: the body is what the caller came for.
  return jsonResult(doc.value)
}

async function runSearchMemories(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const query = typeof args.query === "string" ? args.query : ""
  const tags = tagsOf(args)
  const limit = listingLimit(args)
  const result = await memoryEngine(deps).searchDetailed({
    query,
    ...(tags.length ? { tags } : {}),
    ...(typeof args.since === "string" ? { since: args.since } : {}),
    ...(typeof args.until === "string" ? { until: args.until } : {}),
    ...(limit ? { limit } : {}),
  })
  const summaries = result.memories.map((doc) => summarizeMemory(doc.value))
  if (result.omitted > 0) {
    return {
      content: [
        { type: "text", text: JSON.stringify(summaries, null, 2) },
        { type: "text", text: memorySearchOmittedNote(result) },
      ],
    }
  }
  return jsonResult(summaries)
}

/** The work tool of a call - the name decides the handler. */

export const WORK_TOOL_HANDLERS: Record<
  string,
  (args: Record<string, unknown>, deps: RattorneyMcpDeps) => Promise<JsonRpcResponse["result"]>
> = {
  focus_work: runFocusWorkTool,
  list_tasks: runListTasks,
  list_ready_tasks: runListReadyTasks,
  get_task: runGetTask,
  get_task_history: runGetTaskHistory,
  list_incidents: runListIncidents,
  get_incident: runGetIncident,
  create_task: runCreateTask,
  claim_task: runClaimTask,
  release_task: runReleaseTask,
  update_task: runUpdateTask,
  close_task: runCloseTask,
  report_incident: runReportIncident,
  update_incident: runUpdateIncident,
  add_memory: runAddMemory,
  list_memories: runListMemories,
  get_memory: runGetMemory,
  search_memories: runSearchMemories,
}

