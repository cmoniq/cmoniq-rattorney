/**
 * The read budget: the reads an agent may spend before it records the rattorney reading.
 *
 * The limit comes from the charter (clause "contract.reads-before-reading"), which defaults to
 * `0` (no budget) so diagnosis stays unconstrained until the first consequential commitment.
 * When a developer configures a positive limit, reads past the limit are refused only after a
 * warning notice reached a confirmed host handoff boundary (SRQ-RAT-140).
 */

import type { Charter } from "../charter/types.js"

/** The clause that carries the number of reads before the rattorney reading. */
export const READ_BUDGET_CLAUSE_ID = "contract.reads-before-reading"

/**
 * The number of reads the charter allows before the rattorney reading.
 *
 * Zero means "no budget": the clause is missing, disabled, or carries no usable limit.
 */
export function readLimitOf(charter: Charter): number {
  const clause = charter.clauses.find((c) => c.id === READ_BUDGET_CLAUSE_ID)
  if (!clause) return 0
  if (clause.enabled === false) return 0
  if (typeof clause.limit !== "number") return 0
  if (!Number.isFinite(clause.limit) || clause.limit < 0) return 0
  return Math.floor(clause.limit)
}

/** The warning that rides on an allowed read: it asks for the reading and names what is left. */
export function readBudgetWarning(limit: number, used: number, recordId: string): string {
  const left = Math.max(limit - used, 0)
  return (
    `rattorney: read ${used} of ${limit} before the rattorney reading of ${recordId}; ` +
    `record the rattorney reading with read_request first. ${left} reads left.`
  )
}

/** The refusal of a read past the limit: the cause, the values, and the way out. */
export function readBudgetRefusal(limit: number, recordId: string): string {
  return (
    `REFUSED: the read is not allowed.\n` +
    `The rattorney reading of ${recordId} is missing, and the ${limit} reads before it are used up.\n` +
    `Call read_request to record the reading of the message ` +
    `(or set "chat": "no task - read-only" for a message that raises no task).\n` +
    `The rule lives in the charter clause "${READ_BUDGET_CLAUSE_ID}".`
  )
}

/** The result of a tool call as OpenCode V2 hands it to the hook `execute.after`. */
interface CompletedToolCall {
  status?: string
  result?: { output?: unknown; content?: unknown }
}

/**
 * Adds the warning to the result of a completed read.
 *
 * OpenCode V2 takes back the `result` that the hook changed, and the model reads its `content`
 * when that holds parts, else its `output`. Returns false when no result can carry the warning.
 */
export function addToReadResult(event: unknown, warning: string): boolean {
  const call = event as CompletedToolCall
  if (call.status !== "completed" || !call.result) return false
  const { content, output } = call.result
  if (typeof content === "string") {
    call.result = { ...call.result, content: `${content}\n\n${warning}` }
    return true
  }
  if (Array.isArray(content) && content.length > 0) {
    call.result = { ...call.result, content: [...content, { type: "text", text: warning }] }
    return true
  }
  if (typeof output === "string") {
    call.result = { ...call.result, output: `${output}\n\n${warning}` }
    return true
  }
  return false
}
