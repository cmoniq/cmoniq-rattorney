import type { WorkEngine, WorkOutcome } from "../core/work-engine.js"
import type { Task, VerificationStatus } from "../core/work-model.js"

/**
 * The verification argument of a task update - the shared face of the two tools.
 *
 * The MCP server and the OpenCode adapter offer the same argument and the same rules:
 * a check is addressed by its 1-based index or by its exact text, a new text renames the
 * check and keeps its status and its comment, and a state without a name of its own is
 * refused rather than guessed.
 */

/** The states a check may have. */
const VERIFICATION_STATUSES: VerificationStatus[] = ["pending", "passed", "failed", "skipped"]

/** The schema of the argument - the same words in both tools. */
export const VERIFICATION_ARGUMENT_SCHEMA = {
  type: "object",
  description:
    'One done-when check of the task, addressed by its 1-based index or by its exact text. A new text renames the check and keeps its status and its comment. Example of recording a result: {"index": 2, "status": "passed", "comment": "<the command and what it printed>"}. The schema does not require a status; the service refuses a check without one.',
  properties: {
    index: { type: "number", description: "The 1-based index of the check." },
    check: { type: "string", description: "The exact text of the check." },
    newCheck: {
      type: "string",
      description: "The new text of the check - the rename keeps its status and its comment.",
    },
    status: { type: "string", enum: ["pending", "passed", "failed", "skipped"] },
    comment: { type: "string" },
  },
}

/** The argument as it comes from a tool call. */
export interface VerificationArgument {
  index?: number
  check?: string
  newCheck?: string
  status?: string
  comment?: string
}

/**
 * Apply the argument of a tool call to the checklist of a task.
 *
 * A new text renames the check; a state records the state of the check. Both together
 * rename the check and then record the state on the check that carries the new text.
 * Neither of the two is refused: an argument that says nothing is a mistake, and a
 * mistake that changes a checklist is worse than a refusal.
 */
export async function applyVerificationArgument(
  work: WorkEngine,
  taskId: string,
  argument: VerificationArgument,
  sessionId?: string,
): Promise<WorkOutcome<Task>> {
  const newCheck = typeof argument.newCheck === "string" ? argument.newCheck : undefined
  const status = typeof argument.status === "string" ? argument.status : undefined
  if (newCheck === undefined && status === undefined) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: "Name the state of the check, or the new text of the check.",
    }
  }
  if (status !== undefined && !VERIFICATION_STATUSES.includes(status as VerificationStatus)) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: `Unknown state of a check: ${status}. Known: ${VERIFICATION_STATUSES.join(", ")}.`,
    }
  }

  const target = {
    ...(typeof argument.index === "number" ? { index: argument.index } : {}),
    ...(typeof argument.check === "string" ? { check: argument.check } : {}),
  }
  const guard = sessionId !== undefined ? { sessionId } : {}

  if (newCheck === undefined) {
    return await work.updateVerification({
      taskId,
      ...target,
      status: status as VerificationStatus,
      ...(typeof argument.comment === "string" ? { comment: argument.comment } : {}),
      ...guard,
    })
  }

  const renamed = await work.renameVerification({ taskId, ...target, newCheck, ...guard })
  if (!renamed.ok || !renamed.value) return renamed
  if (status === undefined) return renamed
  return await work.updateVerification({
    taskId,
    check: newCheck.trim(),
    status: status as VerificationStatus,
    ...(typeof argument.comment === "string" ? { comment: argument.comment } : {}),
    ...guard,
  })
}
