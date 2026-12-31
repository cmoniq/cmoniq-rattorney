import type { BatchMarkingRead } from "../core/work-batch.js"
import type { WorkEngine, WorkOutcome } from "../core/work-engine.js"
import {
  UNFINISHED_STATUSES,
  type FocusStepActionInput,
  type Task,
  type TaskFocusStepInput,
  type TaskStatus,
} from "../core/work-model.js"
import { readConflictsWith } from "./conflicts-with-argument.js"
import { coerceJsonArray } from "./json-array.js"
import { CHAIN_RULE, REQUIREMENT_ID_RULE } from "../core/input-patterns.js"
import { TASK_REMOVE_LINK_KEYS_SCHEMA, TASK_UPSERT_LINKS_SCHEMA } from "./task-links-argument.js"
import { TAG_LIST_SCHEMA } from "../core/tags.js"
import { buildTaskRequirements } from "../core/requirement-context.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { BATCH_ARGUMENT_SCHEMA, readBatchMarkingArgument } from "./task-batch-argument.js"
import {
  HANDOFF_UPDATE_SCHEMA,
  readTaskHandoffArgument,
  type TaskHandoffRead,
} from "./task-handoff-argument.js"
import { readTaskWakeUpArgument, WAKE_UP_UPDATE_SCHEMA, type TaskWakeUpRead } from "./task-wakeup-argument.js"
import { TASK_FOCUS_ARGUMENT_SCHEMA, type TaskRequirementOptions } from "./task-create-argument.js"
import {
  VERIFICATION_ARGUMENT_SCHEMA,
  applyVerificationArgument,
  type VerificationArgument,
} from "./verification-argument.js"

/**
 * The update of a task - the shared face of the three ways to change one.
 *
 * The command line, the MCP tool and the OpenCode tool name the same thing in their own
 * words: the status, the predecessors, the project, the chain, a check, a note. The words
 * are read here once and the write happens here once, so that the functionality of an
 * update is not written twice. The rules of the update themselves live in the engine - a
 * rule that lives in one caller only is a rule the other callers do not have.
 *
 * The condition on the predecessors the caller saw (`--expect` on the command line) is the
 * one thing the tools do not take: a tool call is one command, and a command that reads
 * the state and writes the change in one step needs no condition.
 */

/** The description of the tool - the same words in the MCP server and in the OpenCode adapter. */
export const TASK_UPDATE_DESCRIPTION = "Update task fields, tags, check, or note."

/** The schema of a focusStep advancement argument on update_task. */
export const FOCUS_STEP_ARGUMENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: 'Advance active focus step: {"action":"conclude","evidence":"..."} or {"action":"skip","reason":"..."}.',
  properties: {
    step: { type: "integer", description: "Optional 1-based step guard." },
    action: { type: "string", enum: ["conclude", "skip"] },
    evidence: { type: "string" },
    reason: { type: "string" },
  },
  required: ["action"],
}

/** The schema of the arguments that name the task - the same words in both tools. */
export const TASK_UPDATE_ARGUMENT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    body: { type: "string" },
    status: { type: "string", enum: [...UNFINISHED_STATUSES] },
    blockedBy: { type: "array", items: { type: "string" } },
    conflictsWith: { type: "array", items: { type: "string" }, description: "Tasks that must not run at the same time, in any order." },
    project: { type: "string" },
    chain: { type: ["string", "null"], pattern: CHAIN_RULE.source, description: "null clears." },
    tags: { ...TAG_LIST_SCHEMA, description: "[] clears." },
    addTags: TAG_LIST_SCHEMA,
    removeTags: { type: "array", items: { type: "string" } },
    note: {
      type: "object",
      description: '{"text","kind":"handoff|problem|info"}.',
      properties: {
        text: { type: "string" },
        kind: { type: "string", enum: ["handoff", "problem", "info"] },
      },
      required: ["text"],
    },
    requirements: {
      type: "array",
      items: { type: "string", pattern: REQUIREMENT_ID_RULE.source },
    },
    verification: VERIFICATION_ARGUMENT_SCHEMA,
    batch: BATCH_ARGUMENT_SCHEMA,
    taskFocus: TASK_FOCUS_ARGUMENT_SCHEMA,
    focusStep: FOCUS_STEP_ARGUMENT_SCHEMA,
    wakeUp: WAKE_UP_UPDATE_SCHEMA,
    handoff: HANDOFF_UPDATE_SCHEMA,
    upsertLinks: TASK_UPSERT_LINKS_SCHEMA,
    removeLinkKeys: TASK_REMOVE_LINK_KEYS_SCHEMA,
  },
}

/** The arguments of an update of a task, as they come from a caller. */
export interface TaskUpdateArguments {
  /** The new headline of the task. */
  title?: string
  /** The replacement Markdown body of the task. */
  body?: string
  /** The new status of the task. */
  status?: TaskStatus
  /** The predecessors of the task - the whole set, an empty list clears it. */
  blockedBy?: string[]
  /** The conflicting tasks - the whole set, an empty list clears it on both sides. */
  conflictsWith?: string[]
  /**
   * The predecessors the caller saw - the write is refused when they have moved on.
   *
   * The command line names them in `--expect`; the tools do not take the condition.
   */
  expectBlockedBy?: string[]
  /** The project the task belongs to. */
  project?: string
  /** The chain of the task; null clears it. */
  chain?: string | null
  /** Full replacement tag list (`[]` clears). Mutually exclusive with `addTags`/`removeTags`. */
  tags?: readonly unknown[]
  /** Tags to add incrementally. */
  addTags?: readonly unknown[]
  /** Tags to remove incrementally. */
  removeTags?: readonly unknown[]
  /** The note to append to the task. */
  note?: { text?: string; kind?: string }
  /** The ids of the requirements that govern the task - the whole set replaces the old one. */
  requirements?: string[]
  /** The check to record on the task. */
  verification?: VerificationArgument
  /** The batch marking of the task - the reader keeps the refusal of a bad marking. */
  batch?: BatchMarkingRead
  /** Ordered focus steps to replace on the task. */
  taskFocus?: readonly TaskFocusStepInput[]
  /** Advance (conclude or skip) the active focus step of the task. */
  focusStep?: FocusStepActionInput
  /** Wake-up trigger to set or clear (`null`) on a waiting task. */
  wakeUp?: TaskWakeUpRead
  /** Structured handoff to set or clear (`null`) on an unfinished task. */
  handoff?: TaskHandoffRead
  /** External task links to upsert in place by key. */
  upsertLinks?: readonly unknown[]
  /** External task link keys to remove. */
  removeLinkKeys?: readonly unknown[]
}

/**
 * Read the arguments of an update of a task.
 *
 * An argument that is not there is not a change: the reader leaves it undefined, and the
 * field of the task stays as it is. The order of the names does not matter - the
 * predecessors are a set.
 *
 * The reader takes the arguments of the tools. The condition on the predecessors the
 * caller saw is not among them: it belongs to the command line, which reads the state
 * and writes the change in two commands.
 *
 * @param args the arguments of the call.
 * @param options the project of the task - the rule of the configuration that names the
 *   model of a marking that names none (SRQ-RAT-160).
 */
export async function readTaskUpdateArguments(
  args: Record<string, unknown>,
  options?: { project?: string },
): Promise<TaskUpdateArguments> {
  const blockers = coerceJsonArray<unknown>(args.blockedBy)
  const conflictsWith = readConflictsWith(args.conflictsWith)
  const requirementIds = coerceJsonArray<unknown>(args.requirements)
  const tags = args.tags !== undefined ? coerceJsonArray<unknown>(args.tags) ?? [args.tags] : undefined
  const addTags = args.addTags !== undefined ? coerceJsonArray<unknown>(args.addTags) ?? [args.addTags] : undefined
  const removeTags =
    args.removeTags !== undefined ? coerceJsonArray<unknown>(args.removeTags) ?? [args.removeTags] : undefined
  const note = args.note as { text?: string; kind?: string } | undefined
  const verification = args.verification as VerificationArgument | undefined
  const batch = await readBatchMarkingArgument(args, { project: options?.project })
  const wakeUp = readTaskWakeUpArgument(args.wakeUp, { allowNull: true })
  const handoff = readTaskHandoffArgument(args.handoff, { allowNull: true })
  const upsertLinks =
    args.upsertLinks !== undefined ? coerceJsonArray<unknown>(args.upsertLinks) ?? [args.upsertLinks] : undefined
  const removeLinkKeys =
    args.removeLinkKeys !== undefined ? coerceJsonArray<unknown>(args.removeLinkKeys) ?? [args.removeLinkKeys] : undefined
  const taskFocus =
    args.taskFocus !== undefined
      ? (coerceJsonArray<TaskFocusStepInput>(args.taskFocus) ?? (args.taskFocus as readonly TaskFocusStepInput[]))
      : undefined
  const focusStep = parseFocusStepArgument(args.focusStep)
  return {
    ...(typeof args.title === "string" ? { title: args.title } : {}),
    ...(typeof args.body === "string" ? { body: args.body } : {}),
    ...(typeof args.status === "string" ? { status: args.status as TaskStatus } : {}),
    ...(blockers !== undefined
      ? { blockedBy: blockers.filter((b): b is string => typeof b === "string") }
      : {}),
    ...(conflictsWith ? { conflictsWith } : {}),
    ...(requirementIds !== undefined
      ? { requirements: requirementIds.filter((id): id is string => typeof id === "string") }
      : {}),
    ...(typeof args.project === "string" ? { project: args.project } : {}),
    ...(args.chain === null ? { chain: null } : typeof args.chain === "string" ? { chain: args.chain } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(addTags !== undefined ? { addTags } : {}),
    ...(removeTags !== undefined ? { removeTags } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(verification !== undefined ? { verification } : {}),
    ...(batch !== undefined ? { batch } : {}),
    ...(taskFocus !== undefined ? { taskFocus } : {}),
    ...(focusStep !== undefined ? { focusStep } : {}),
    ...(wakeUp !== undefined ? { wakeUp } : {}),
    ...(handoff !== undefined ? { handoff } : {}),
    ...(upsertLinks !== undefined ? { upsertLinks } : {}),
    ...(removeLinkKeys !== undefined ? { removeLinkKeys } : {}),
  }
}

function parseFocusStepArgument(raw: unknown): FocusStepActionInput | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (typeof parsed === "object" && parsed !== null) return parsed as FocusStepActionInput
    } catch {
      return { action: raw as FocusStepActionInput["action"] }
    }
  }
  if (typeof raw === "object" && raw !== null) return raw as FocusStepActionInput
  return { action: String(raw) as FocusStepActionInput["action"] }
}

/**
 * Apply the arguments of an update of a task.
 *
 * The write happens in one place: the engine holds the rules - the predecessors that do
 * not exist, the cycle in the graph, the predecessors that have moved on - and every
 * caller reaches them through here.
 *
 * The arguments that name the task go into one write, the check and the note follow it,
 * and the task that comes back is the one that was written.
 */
export async function applyTaskUpdateArguments(
  work: WorkEngine,
  taskId: string,
  args: TaskUpdateArguments,
  sessionId?: string,
  options: TaskRequirementOptions = {},
): Promise<WorkOutcome<Task>> {
  if (args.batch && !args.batch.ok) {
    return { ok: false, reason: "invalid-target", detail: args.batch.detail }
  }
  if (args.wakeUp && !args.wakeUp.ok) {
    return { ok: false, reason: "invalid-target", detail: args.wakeUp.detail }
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
  const requirements = await buildTaskRequirements({
    ids: args.requirements,
    projects: options.projects,
    lookup: options.lookup,
    session: options.session ?? sessionId,
  })
  if (!requirements.ok) {
    return { ok: false, reason: "invalid-target", detail: requirements.detail }
  }
  const patch = {
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.body !== undefined ? { body: args.body } : {}),
    ...(args.status !== undefined ? { status: args.status } : {}),
    ...(args.blockedBy !== undefined ? { blockedBy: args.blockedBy } : {}),
    ...(args.conflictsWith !== undefined ? { conflictsWith: args.conflictsWith } : {}),
    ...(args.project !== undefined ? { project: args.project } : {}),
    ...(args.chain !== undefined ? { chain: args.chain } : {}),
    ...(args.tags !== undefined ? { tags: args.tags } : {}),
    ...(args.addTags !== undefined ? { addTags: args.addTags } : {}),
    ...(args.removeTags !== undefined ? { removeTags: args.removeTags } : {}),
    ...(args.batch && args.batch.ok ? { batch: args.batch.marking } : {}),
    ...(args.taskFocus !== undefined ? { taskFocus: args.taskFocus } : {}),
    ...(args.wakeUp && args.wakeUp.ok ? { wakeUp: args.wakeUp.value } : {}),
    ...(args.handoff && args.handoff.ok ? { handoff: args.handoff.value } : {}),
    ...(args.upsertLinks !== undefined ? { upsertLinks: args.upsertLinks } : {}),
    ...(args.removeLinkKeys !== undefined ? { removeLinkKeys: args.removeLinkKeys } : {}),
    ...(requirements.value.requirements ? { requirements: requirements.value.requirements } : {}),
    ...(requirements.value.context ? { requirementContext: requirements.value.context } : {}),
  }
  const changesTask =
    Object.keys(patch).length > 0 ||
    args.verification !== undefined ||
    args.note !== undefined ||
    args.focusStep !== undefined
  if (!changesTask) {
    return {
      ok: false,
      reason: "invalid-target",
      detail:
        "Name what changes: status, blockedBy, conflictsWith, project, chain, tags, addTags, removeTags, requirements, batch, taskFocus, focusStep, wakeUp, handoff, upsertLinks, removeLinkKeys, note or verification.",
    }
  }

  let task: Task | undefined
  let warning: string | undefined
  if (Object.keys(patch).length > 0) {
    const res = await work.updateTask(taskId, patch, {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(args.expectBlockedBy !== undefined ? { expectBlockedBy: args.expectBlockedBy } : {}),
    })
    if (!res.ok || !res.value) {
      if (res.violations?.length) reportInputRefusals(res.violations)
      return {
        ok: false,
        reason: res.reason,
        detail: res.detail ?? `Task ${taskId} could not be updated.`,
        ...(res.violations ? { violations: res.violations } : {}),
      }
    }
    task = res.value
    warning = res.warning
  }
  if (args.verification !== undefined) {
    const res = await applyVerificationArgument(work, taskId, args.verification, sessionId)
    if (!res.ok || !res.value) {
      return {
        ok: false,
        reason: res.reason,
        detail: res.detail ?? `The check of task ${taskId} could not be updated.`,
      }
    }
    task = res.value
  }
  if (args.note !== undefined && typeof args.note.text === "string") {
    const res = await work.addTaskNote({
      taskId,
      text: args.note.text,
      ...(args.note.kind === "handoff" || args.note.kind === "problem" || args.note.kind === "info"
        ? { kind: args.note.kind }
        : {}),
    })
    if (!res.ok || !res.value) {
      return {
        ok: false,
        reason: res.reason,
        detail: res.detail ?? `The note of task ${taskId} could not be added.`,
      }
    }
    task = res.value
  }
  let missingRequiredCapabilities: WorkOutcome<Task>["missingRequiredCapabilities"]
  let reassignmentHint: string | undefined
  if (args.focusStep !== undefined) {
    const res = await work.updateFocusStep({
      taskId,
      ...args.focusStep,
      ...(sessionId !== undefined ? { sessionId } : {}),
    })
    if (!res.ok || !res.value) {
      if (res.violations?.length) reportInputRefusals(res.violations)
      return {
        ok: false,
        reason: res.reason,
        detail: res.detail ?? `The focus step of task ${taskId} could not be updated.`,
        ...(res.violations ? { violations: res.violations } : {}),
      }
    }
    task = res.value
    if (res.warning) warning = [warning, res.warning].filter(Boolean).join(" ")
    if (res.missingRequiredCapabilities) missingRequiredCapabilities = res.missingRequiredCapabilities
    if (res.reassignmentHint) reassignmentHint = res.reassignmentHint
  }
  return {
    ok: true,
    value: task,
    ...(warning ? { warning } : {}),
    ...(missingRequiredCapabilities ? { missingRequiredCapabilities } : {}),
    ...(reassignmentHint ? { reassignmentHint } : {}),
  }
}
