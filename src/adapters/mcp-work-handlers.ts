import * as plans from "../core/context-plans.js"
import {
  classifyTasks,
  EFFECTIVE_TASK_STATUSES,
  isEffectiveTaskStatus,
  loadPredecessorClosure,
  type EffectiveTaskStatus,
} from "../core/task-classification.js"
import { validateHandoffToFilter, validateHostFilter } from "../core/task-handoff.js"
import type { IncidentSeverity, IncidentStatus, TaskResolution, TaskStatus } from "../core/work-model.js"
import { summarizeIncidentWithWarnings } from "../core/incident-open-tasks.js"
import { summarizeIncident, summarizeTask } from "../core/work-summary.js"
import { WorkEngine } from "../core/work-engine.js"
import { nearestId } from "../logging/refusal-message.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { coerceJsonArray } from "./json-array.js"
import { runFocusWorkTool } from "./mcp-focus-work.js"
import { MEMORY_TOOL_HANDLERS } from "./mcp-memory-handlers.js"
import { withBatchWarning } from "./context-output.js"
import { buildRattorneyIncidentUiLink, buildRattorneyTaskUiLink } from "./tool-ui-link.js"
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
import { readTaskHandoffArgument } from "./task-handoff-argument.js"
import { inferClaimWorktree } from "../worktree/claimed-worktrees.js"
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

function filterTagsOf(args: Record<string, unknown>): string[] {
  return (coerceJsonArray<unknown>(args.tags) ?? [])
    .map((entry) => String(entry).trim())
    .filter(Boolean)
}

function rawTagListOf(args: Record<string, unknown>, key: string): readonly unknown[] | undefined {
  if (args[key] === undefined) return undefined
  return coerceJsonArray<unknown>(args[key]) ?? [args[key]]
}

function parseEffectiveStatusFilter(
  raw: unknown,
): { readonly ok: true; readonly statuses: EffectiveTaskStatus[] } | { readonly ok: false; readonly detail: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, statuses: [] }
  const entries = (
    typeof raw === "string"
      ? raw.split(",")
      : (coerceJsonArray<unknown>(raw) ?? [raw]).map((entry) => String(entry))
  )
    .map((part) => part.trim())
    .filter(Boolean)
  const valid: EffectiveTaskStatus[] = []
  for (const entry of entries) {
    if (!isEffectiveTaskStatus(entry)) {
      return {
        ok: false,
        detail: `Unknown effectiveStatus "${entry}". Valid values: ${EFFECTIVE_TASK_STATUSES.join(", ")}.`,
      }
    }
    valid.push(entry)
  }
  return { ok: true, statuses: valid }
}

async function runListTasks(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const explicitChain = typeof args.chain === "string" && args.chain.length > 0 ? args.chain : undefined
  const includeAll = args.includeAll === true
  const tags = filterTagsOf(args)
  const parsedEffective = parseEffectiveStatusFilter(args.effectiveStatus)
  if (!parsedEffective.ok) return textResult(parsedEffective.detail)
  const parsedHandoffTo = validateHandoffToFilter(args.handoffTo)
  if (!parsedHandoffTo.ok) return textResult(parsedHandoffTo.detail)
  const parsedHost = validateHostFilter(args.host)
  if (!parsedHost.ok) return textResult(parsedHost.detail)
  const rawTasks = await work.listTasks({
    ...(typeof args.project === "string" ? { project: args.project } : {}),
    ...(explicitChain ? { chain: explicitChain } : {}),
    ...(typeof args.status === "string" ? { status: args.status as TaskStatus } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(parsedHandoffTo.value ? { handoffTo: parsedHandoffTo.value } : {}),
    ...(parsedHost.value ? { host: parsedHost.value } : {}),
  })
  const scoped = explicitChain || includeAll ? rawTasks : rawTasks.filter((t) => t.chain !== AUDIT_PLANS_CHAIN)
  const nowMs = Date.now()
  const closure = await loadPredecessorClosure(deps.store, scoped)
  const classified = classifyTasks(scoped, closure, nowMs)
  const effectiveSet = parsedEffective.statuses.length > 0 ? new Set(parsedEffective.statuses) : undefined
  const tasks = effectiveSet
    ? scoped.filter((task) => effectiveSet.has(classified.get(task.id)!.effectiveStatus))
    : scoped
  return jsonResult(tasks.map((task) => summarizeTask(task, classified.get(task.id), nowMs)))
}

async function runListReadyTasks(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const tags = filterTagsOf(args)
  const parsedHost = validateHostFilter(args.host)
  if (!parsedHost.ok) return textResult(parsedHost.detail)
  const tasks = await work.listReadyTasks({
    ...(typeof args.project === "string" ? { project: args.project } : {}),
    ...(typeof args.chain === "string" ? { chain: args.chain } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(parsedHost.value ? { host: parsedHost.value } : {}),
  })
  const nowMs = Date.now()
  const closure = await loadPredecessorClosure(deps.store, tasks)
  const classified = classifyTasks(tasks, closure, nowMs)
  return jsonResult(tasks.map((task) => summarizeTask(task, classified.get(task.id), nowMs)))
}

async function runListIncidents(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const tags = filterTagsOf(args)
  const incidents = await work.listIncidents({
    ...(typeof args.project === "string" ? { project: args.project } : {}),
    ...(tags.length > 0 ? { tags } : {}),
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
  const reqOpts = requirementOptionsOf(args, deps)
  const session = reqOpts.session ?? (args.handoff !== undefined ? await resolveSession(args, deps) : undefined)
  const res = await applyTaskCreateArguments(work, parsed, session ? { ...reqOpts, session } : reqOpts)
  const warning = parsed.batch?.warning
  if (!res.ok || !res.value) return textResult(withBatchWarning(warning, res.detail ?? "The task could not be created."))
  const summary = summarizeTask(res.value)
  const uiLink = buildRattorneyTaskUiLink(summary, deps.env)
  return markedJsonResult(plans.taskPlan(res.value), uiLink ? { ...summary, uiLink } : summary, warning)
}

async function runClaimTask(args: Record<string, unknown>, deps: RattorneyMcpDeps): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const sessionId = await resolveSession(args, deps)
  const explicitWorktree = typeof args.worktree === "string" && args.worktree.trim() ? args.worktree : undefined
  const explicitBranch = typeof args.branch === "string" && args.branch.trim() ? args.branch : undefined
  const inferred = !explicitWorktree || !explicitBranch ? inferClaimWorktree(sessionId, deps.repoRoot) : {}
  const worktree = explicitWorktree ?? inferred.worktree
  const branch = explicitBranch ?? inferred.branch
  const res = await work.claimTask({
    taskId: id,
    sessionId,
    ...(worktree ? { worktree } : {}),
    ...(branch ? { branch } : {}),
    ...(typeof args.leaseMinutes === "number" ? { leaseMs: args.leaseMinutes * 60_000 } : {}),
    ...(args.ignoreHandoff === true ? { ignoreHandoff: true } : {}),
  })
  if (!res.ok || !res.value) return textResult(res.detail ?? `Task ${id} could not be claimed.`)
  return jsonResult(summarizeTask(res.value))
}

async function runReleaseTask(args: Record<string, unknown>, deps: RattorneyMcpDeps): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const handoff = readTaskHandoffArgument(args.handoff, { allowNull: false })
  if (handoff && !handoff.ok) {
    if (handoff.violations?.length) reportInputRefusals(handoff.violations)
    return textResult(handoff.detail)
  }
  const res = await work.releaseTask({
    taskId: id,
    sessionId: await resolveSession(args, deps),
    force: args.force === true,
    ...(handoff?.ok && handoff.value !== null ? { handoff: handoff.value } : {}),
    ...(args.note !== undefined ? { note: args.note as string } : {}),
    ...(typeof args.status === "string" ? { status: args.status as TaskStatus } : {}),
  })
  if (res.violations?.length) reportInputRefusals(res.violations)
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
  const tags = rawTagListOf(args, "tags")
  const res = await work.createIncident({
    title,
    project,
    severity: (args.severity ?? "medium") as IncidentSeverity,
    ...(typeof args.evidence === "string" ? { evidence: args.evidence } : {}),
    ...(tags !== undefined ? { tags } : {}),
  })
  if (res.violations?.length) reportInputRefusals(res.violations)
  if (!res.ok || !res.value) return textResult(res.detail ?? "The incident could not be opened.")
  const summary = summarizeIncident(res.value)
  const uiLink = buildRattorneyIncidentUiLink(summary, deps.env)
  return jsonResult(uiLink ? { ...summary, uiLink } : summary)
}

async function runUpdateIncident(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const work = deps.work ?? new WorkEngine(deps.store)
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const tags = rawTagListOf(args, "tags")
  const addTags = rawTagListOf(args, "addTags")
  const removeTags = rawTagListOf(args, "removeTags")
  let incident = await work.updateIncident(id, {
    ...(typeof args.status === "string" ? { status: args.status as IncidentStatus } : {}),
    ...(typeof args.rootCause === "string" ? { rootCause: args.rootCause } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(addTags !== undefined ? { addTags } : {}),
    ...(removeTags !== undefined ? { removeTags } : {}),
  })
  if (incident.violations?.length) reportInputRefusals(incident.violations)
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
  ...MEMORY_TOOL_HANDLERS,
}

