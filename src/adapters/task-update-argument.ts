import type { BatchMarkingRead } from "../core/work-batch.js"
import type { WorkEngine, WorkOutcome } from "../core/work-engine.js"
import {
  UNFINISHED_STATUSES,
  type FocusStepActionInput,
  type Task,
  type TaskFocusStepInput,
  type TaskStatus,
} from "../core/work-model.js"
import { coerceJsonArray } from "./json-array.js"
import { CHAIN_RULE, REQUIREMENT_ID_RULE } from "../core/input-patterns.js"
import { buildTaskRequirements } from "../core/requirement-context.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { BATCH_ARGUMENT_SCHEMA, readBatchMarkingArgument } from "./task-batch-argument.js"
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
export const TASK_UPDATE_DESCRIPTION =
  "Update a task: set its status or its predecessors, move it to another project or chain, record one done-when check, or append a note."

/** The schema of a focusStep advancement argument on update_task. */
export const FOCUS_STEP_ARGUMENT_SCHEMA = {
  type: "object",
  description:
    'Conclude or skip the active focus step in strict order. Example: {"action": "conclude", "evidence": "explored files"} or {"action": "skip", "reason": "not applicable"}.',
  properties: {
    step: { type: "integer", description: "Optional 1-based step guard; refused if != active step." },
    action: {
      type: "string",
      enum: ["conclude", "skip"],
      description: "Whether to conclude or skip the active focus step.",
    },
    evidence: { type: "string", description: "Required non-empty evidence note when action is conclude." },
    reason: { type: "string", description: "Required non-empty skip reason when action is skip." },
  },
  required: ["action"],
}

/** The schema of the arguments that name the task - the same words in both tools. */
export const TASK_UPDATE_ARGUMENT_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: [...UNFINISHED_STATUSES], description: "The new status of the task." },
    blockedBy: {
      type: "array",
      items: { type: "string" },
      description: "The predecessor task ids that must be resolved first.",
    },
    project: {
      type: "string",
      description: "The Reqcoon project the task belongs to. An empty project is refused.",
    },
    chain: {
      type: ["string", "null"],
      pattern: CHAIN_RULE.source,
      description: "The chain label of the task; null clears the chain.",
    },
    note: {
      type: "object",
      description:
        'An object, not a string. Example: {"text": "stage 1 landed", "kind": "handoff"}',
      properties: {
        text: { type: "string" },
        kind: { type: "string", enum: ["handoff", "problem", "info"] },
      },
      required: ["text"],
    },
    requirements: {
      type: "array",
      items: { type: "string", pattern: REQUIREMENT_ID_RULE.source },
      description:
        'Requirement ids that govern the task, e.g. ["SRQ-RAT-140", "UC-RAT-001"]. Only the ones that really apply.',
    },
    verification: VERIFICATION_ARGUMENT_SCHEMA,
    batch: BATCH_ARGUMENT_SCHEMA,
    taskFocus: TASK_FOCUS_ARGUMENT_SCHEMA,
    focusStep: FOCUS_STEP_ARGUMENT_SCHEMA,
  },
}

/** The arguments of an update of a task, as they come from a caller. */
export interface TaskUpdateArguments {
  /** The new status of the task. */
  status?: TaskStatus
  /** The predecessors of the task - the whole set, an empty list clears it. */
  blockedBy?: string[]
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
  const requirementIds = coerceJsonArray<unknown>(args.requirements)
  const note = args.note as { text?: string; kind?: string } | undefined
  const verification = args.verification as VerificationArgument | undefined
  const batch = await readBatchMarkingArgument(args, { project: options?.project })
  const taskFocus =
    args.taskFocus !== undefined
      ? (coerceJsonArray<TaskFocusStepInput>(args.taskFocus) ?? (args.taskFocus as readonly TaskFocusStepInput[]))
      : undefined
  const focusStep = parseFocusStepArgument(args.focusStep)
  return {
    ...(typeof args.status === "string" ? { status: args.status as TaskStatus } : {}),
    ...(blockers !== undefined
      ? { blockedBy: blockers.filter((b): b is string => typeof b === "string") }
      : {}),
    ...(requirementIds !== undefined
      ? { requirements: requirementIds.filter((id): id is string => typeof id === "string") }
      : {}),
    ...(typeof args.project === "string" ? { project: args.project } : {}),
    ...(args.chain === null ? { chain: null } : typeof args.chain === "string" ? { chain: args.chain } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(verification !== undefined ? { verification } : {}),
    ...(batch !== undefined ? { batch } : {}),
    ...(taskFocus !== undefined ? { taskFocus } : {}),
    ...(focusStep !== undefined ? { focusStep } : {}),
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
    ...(args.status !== undefined ? { status: args.status } : {}),
    ...(args.blockedBy !== undefined ? { blockedBy: args.blockedBy } : {}),
    ...(args.project !== undefined ? { project: args.project } : {}),
    ...(args.chain !== undefined ? { chain: args.chain } : {}),
    ...(args.batch && args.batch.ok ? { batch: args.batch.marking } : {}),
    ...(args.taskFocus !== undefined ? { taskFocus: args.taskFocus } : {}),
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
        "Name what changes: status, blockedBy, project, chain, requirements, batch, taskFocus, focusStep, note or verification.",
    }
  }

  let task: Task | undefined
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
  if (args.focusStep !== undefined) {
    const res = await work.updateFocusStep({
      taskId,
      ...args.focusStep,
      ...(sessionId !== undefined ? { sessionId } : {}),
    })
    if (!res.ok || !res.value) {
      return {
        ok: false,
        reason: res.reason,
        detail: res.detail ?? `The focus step of task ${taskId} could not be updated.`,
      }
    }
    task = res.value
  }
  return { ok: true, value: task }
}
