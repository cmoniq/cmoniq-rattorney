import type { BatchMarkingRead } from "../core/work-batch.js"
import type { WorkEngine, WorkOutcome } from "../core/work-engine.js"
import { UNFINISHED_STATUSES, type Task, type TaskFocusStepInput, type TaskStatus } from "../core/work-model.js"
import { readConflictsWith } from "./conflicts-with-argument.js"
import { coerceJsonArray } from "./json-array.js"
import { BATCH_ARGUMENT_SCHEMA, readBatchMarkingArgument } from "./task-batch-argument.js"
import {
  HANDOFF_CREATE_SCHEMA,
  readTaskHandoffArgument,
  type TaskHandoffRead,
} from "./task-handoff-argument.js"
import { readTaskWakeUpArgument, WAKE_UP_CREATE_SCHEMA, type TaskWakeUpRead } from "./task-wakeup-argument.js"
import {
  CHAIN_RULE,
  FOCUS_STEP_LABEL_MAX_LENGTH,
  FOCUS_STEP_PROFILE_MAX_LENGTH,
  FOCUS_STEP_REQUIRED_EVIDENCE_MAX_LENGTH,
  REQUIREMENT_ID_RULE,
  TASK_FOCUS_ABILITY_RULE,
  TASK_FOCUS_PROFILE_RULE,
} from "../core/input-patterns.js"
import { TAG_LIST_SCHEMA } from "../core/tags.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { buildTaskRequirements, type RequirementLookup } from "../core/requirement-context.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { createRequirementLookup } from "./requirement-lookup.js"
import type { RequirementProjects } from "../core/requirement-projects.js"

/**
 * The creation of a task - the shared face of the three ways to create one.
 *
 * The command line, the MCP tool and the OpenCode tool name the same thing in their own
 * words: the title, the project, the body, the chain, the predecessors, the checklist and
 * the batch marking. The words are read here once and the write happens here once, so that
 * a rule that lives in one caller only is a rule the other callers do not have.
 */

/** The description of the tool - the same words in the MCP server and in the OpenCode adapter. */
export const TASK_CREATE_DESCRIPTION = "Create a task."

const STEP_CAPABILITY_REF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    profile: {
      type: "string",
      maxLength: FOCUS_STEP_PROFILE_MAX_LENGTH,
      pattern: TASK_FOCUS_PROFILE_RULE.source,
    },
    abilities: {
      type: "array",
      items: { type: "string", pattern: TASK_FOCUS_ABILITY_RULE.source },
    },
  },
}

/** The schema of a taskFocus argument - shared across create_task and update_task. */
export const TASK_FOCUS_ARGUMENT_SCHEMA = {
  type: "array",
  description:
    "Ordered focus steps ({label, requiredEvidence?, required?, recommended?, profile?, abilities?}); required for batch/audit-plans.",
  items: {
    type: "object",
    additionalProperties: false,
    properties: {
      label: { type: "string", maxLength: FOCUS_STEP_LABEL_MAX_LENGTH },
      requiredEvidence: { type: "string", maxLength: FOCUS_STEP_REQUIRED_EVIDENCE_MAX_LENGTH },
      required: STEP_CAPABILITY_REF_SCHEMA,
      recommended: STEP_CAPABILITY_REF_SCHEMA,
      profile: {
        type: "string",
        maxLength: FOCUS_STEP_PROFILE_MAX_LENGTH,
        pattern: TASK_FOCUS_PROFILE_RULE.source,
      },
      abilities: {
        type: "array",
        items: { type: "string", pattern: TASK_FOCUS_ABILITY_RULE.source },
      },
    },
    required: ["label"],
  },
}

/** The schema of the arguments that create a task - the same words in both tools. */
export const TASK_CREATE_ARGUMENT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    project: { type: "string" },
    body: { type: "string" },
    status: { type: "string", enum: [...UNFINISHED_STATUSES] },
    chain: { type: "string", pattern: CHAIN_RULE.source },
    tags: TAG_LIST_SCHEMA,
    blockedBy: { type: "array", items: { type: "string" } },
    conflictsWith: { type: "array", items: { type: "string" }, description: "Tasks that must not run at the same time, in any order." },
    verification: { type: "array", items: { type: "string" } },
    requirements: {
      type: "array",
      items: { type: "string", pattern: REQUIREMENT_ID_RULE.source },
    },
    batch: BATCH_ARGUMENT_SCHEMA,
    taskFocus: TASK_FOCUS_ARGUMENT_SCHEMA,
    wakeUp: WAKE_UP_CREATE_SCHEMA,
    handoff: HANDOFF_CREATE_SCHEMA,
  },
  required: ["title", "project"],
}

/** The arguments of the creation of a task, as they come from a caller. */
export interface TaskCreateArguments {
  title: string
  project: string
  body?: string
  status?: TaskStatus
  chain?: string
  tags?: readonly unknown[]
  blockedBy?: string[]
  conflictsWith?: string[]
  verification?: string[]
  /** The ids of the requirements that govern the task. */
  requirements?: string[]
  /** The batch marking of the task - the reader keeps the refusal of a bad marking. */
  batch?: BatchMarkingRead
  /** Ordered focus steps for the task. */
  taskFocus?: readonly TaskFocusStepInput[]
  /** Optional wake-up trigger on a waiting task - the reader keeps the refusal of a bad trigger. */
  wakeUp?: TaskWakeUpRead
  /** Optional structured handoff on an unfinished task - the reader keeps the refusal of a bad handoff. */
  handoff?: TaskHandoffRead
}

/**
 * What the reader of the arguments needs to know about the workspace.
 *
 * The ids of the requirements are resolved against the projects of the workspace, and the text
 * hashes of the requirement context come from reqcoon.
 */
export interface TaskRequirementOptions {
  /** The Reqcoon projects of the workspace. */
  readonly projects?: RequirementProjects
  /** The answers of the workspace about the requirements. */
  readonly lookup?: RequirementLookup
  /** The session the call belongs to. */
  readonly session?: string
}

/**
 * The options of the requirement ids of a task, as the workspace answers them.
 *
 * The ids of the requirements are resolved against the projects of the workspace, and the text
 * hashes of the requirement context come from reqcoon.
 */
export function requirementOptionsOf(root: string = process.cwd()): TaskRequirementOptions {
  return {
    projects: requirementProjectsFor(root),
    lookup: createRequirementLookup({ root }),
  }
}

/**
 * Read the arguments of the creation of a task.
 *
 * The arrays are read leniently: a name that is not a string names nothing. The batch
 * marking keeps its refusal, because a marking that cannot be read must not become a task
 * that is quietly not batch work.
 *
 * @param args the arguments of the call.
 */
export async function readTaskCreateArguments(args: Record<string, unknown>): Promise<TaskCreateArguments> {
  const checks = coerceJsonArray<unknown>(args.verification) ?? []
  const blockers = coerceJsonArray<unknown>(args.blockedBy) ?? []
  const conflictsWith = readConflictsWith(args.conflictsWith)
  const requirementIds = coerceJsonArray<unknown>(args.requirements) ?? []
  const tags = args.tags !== undefined ? coerceJsonArray<unknown>(args.tags) ?? [args.tags] : undefined
  const project = typeof args.project === "string" ? args.project.trim() : ""
  const batch = await readBatchMarkingArgument(args, { project })
  const wakeUp = readTaskWakeUpArgument(args.wakeUp, { allowNull: false })
  const handoff = readTaskHandoffArgument(args.handoff, { allowNull: false })
  const taskFocus =
    args.taskFocus !== undefined
      ? (coerceJsonArray<TaskFocusStepInput>(args.taskFocus) ?? (args.taskFocus as readonly TaskFocusStepInput[]))
      : undefined
  return {
    title: typeof args.title === "string" ? args.title.trim() : "",
    project: typeof args.project === "string" ? args.project.trim() : "",
    ...(typeof args.body === "string" ? { body: args.body } : {}),
    ...(typeof args.status === "string" ? { status: args.status as TaskStatus } : {}),
    ...(typeof args.chain === "string" ? { chain: args.chain } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(blockers.length > 0
      ? { blockedBy: blockers.filter((id): id is string => typeof id === "string") }
      : {}),
    ...(conflictsWith?.length ? { conflictsWith } : {}),
    ...(checks.length > 0
      ? { verification: checks.filter((check): check is string => typeof check === "string") }
      : {}),
    ...(requirementIds.length > 0
      ? { requirements: requirementIds.filter((id): id is string => typeof id === "string") }
      : {}),
    ...(batch !== undefined ? { batch } : {}),
    ...(taskFocus !== undefined ? { taskFocus } : {}),
    ...(wakeUp !== undefined ? { wakeUp } : {}),
    ...(handoff !== undefined ? { handoff } : {}),
  }
}

/**
 * Create a task from the arguments of a caller.
 *
 * The write happens in one place: the engine holds the rules - the predecessor that does
 * not exist, the cycle in the graph - and every caller reaches them through here.
 *
 * @param work the engine that holds the rules.
 * @param args the arguments of the call.
 * @param options what the reader of the arguments needs to know about the workspace.
 */
export async function applyTaskCreateArguments(
  work: WorkEngine,
  args: TaskCreateArguments,
  options: TaskRequirementOptions = {},
): Promise<WorkOutcome<Task>> {
  if (!args.title || !args.project) {
    return { ok: false, reason: "invalid-target", detail: "A task needs a title and a project." }
  }
  if (args.batch && !args.batch.ok) {
    return { ok: false, reason: "invalid-target", detail: args.batch.detail }
  }
  if (args.wakeUp && !args.wakeUp.ok) {
    return { ok: false, reason: "invalid-target", detail: args.wakeUp.detail }
  }
  if (args.wakeUp?.ok && args.wakeUp.value === null) {
    return { ok: false, reason: "invalid-target", detail: "wakeUp cannot be null on create." }
  }
  if (args.handoff && !args.handoff.ok) {
    if (args.handoff.violations?.length) reportInputRefusals(args.handoff.violations)
    return {
      ok: false,
      reason: "invalid-target",
      detail: args.handoff.detail,
      ...(args.handoff.violations ? { violations: [...args.handoff.violations] } : {}),
    }
  }
  if (args.handoff?.ok && args.handoff.value === null) {
    return { ok: false, reason: "invalid-target", detail: "handoff cannot be null on create." }
  }
  if (args.status !== undefined && !UNFINISHED_STATUSES.includes(args.status)) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: `Task status ${args.status} is not allowed on create; use one of: ${UNFINISHED_STATUSES.join(", ")}.`,
    }
  }
  const requirements = await buildTaskRequirements({
    ids: args.requirements,
    projects: options.projects,
    lookup: options.lookup,
    session: options.session,
  })
  if (!requirements.ok) {
    return { ok: false, reason: "invalid-target", detail: requirements.detail }
  }
  const res = await work.createTask({
    title: args.title,
    project: args.project,
    ...(args.body !== undefined ? { body: args.body } : {}),
    ...(args.status !== undefined ? { status: args.status } : {}),
    ...(args.chain !== undefined ? { chain: args.chain } : {}),
    ...(args.tags !== undefined ? { tags: args.tags } : {}),
    blockedBy: args.blockedBy ?? [],
    ...(args.conflictsWith?.length ? { conflictsWith: args.conflictsWith } : {}),
    verification: (args.verification ?? []).map((check) => ({ check })),
    ...(requirements.value.requirements ? { requirements: requirements.value.requirements } : {}),
    ...(requirements.value.context ? { requirementContext: requirements.value.context } : {}),
    ...(args.batch && args.batch.ok ? { batch: args.batch.marking } : {}),
    ...(args.taskFocus !== undefined ? { taskFocus: args.taskFocus } : {}),
    ...(args.wakeUp?.ok && args.wakeUp.value !== null ? { wakeUp: args.wakeUp.value } : {}),
    ...(args.handoff?.ok && args.handoff.value !== null ? { handoff: args.handoff.value } : {}),
    ...(options.session ? { sessionId: options.session } : {}),
  })
  // The refusal of a value of the input specification is an event of its own: the archive
  // names the field that breaks the rule and the rule itself.
  if (res.violations?.length) reportInputRefusals(res.violations)
  return res
}
