import type { FeaturesConfig } from "../charter/features.js"
import { taskPlan } from "../core/context-plans.js"
import { NON_DECISION_NOTE_KINDS } from "../core/task-notes.js"
import type { SuperviseTaskView } from "../core/supervise-view.js"
import type { VerificationStatus } from "../core/work-model.js"
import { markedJsonResult, textResult } from "./mcp-results.js"
import { SESSION_PROPERTY } from "./mcp-session.js"
import { withClaudeDeferralMeta } from "./mcp-tools.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"
import { FOCUS_STEP_ARGUMENT_SCHEMA } from "./task-update-argument.js"
import {
  resolveGitHeadSha,
  summarizeWorkTask,
  WorkHttpError,
  type WorkFocusStepInput,
  type WorkNoteInput,
  type WorkVerificationInput,
} from "./work-http-client.js"

/**
 * Single-task `work` token MCP surface (`SRQ-RAT-203`).
 *
 * When `rattorney mcp` runs with `RATTORNEY_WORK_TOKEN`, only `get_task` and a narrowed
 * `update_task` (verification, focusStep, non-decision note) are exposed and routed through
 * `/work/tasks/:id/*`. Every other tool and disallowed `update_task` field fails closed.
 */

const VERIFICATION_STATUSES = new Set<VerificationStatus>(["pending", "passed", "failed", "skipped"])
const ALLOWED_UPDATE_KEYS = new Set(["session", "id", "verification", "focusStep", "note"])
const ALLOWED_VERIFICATION_KEYS = new Set(["index", "check", "status", "comment", "revision"])
const ALLOWED_FOCUS_STEP_KEYS = new Set(["action", "step", "evidence", "reason"])
const ALLOWED_NOTE_KEYS = new Set(["text", "kind"])

const WORK_TOKEN_TOOL_DEFINITIONS = [
  {
    name: "get_task",
    description: "Read the bound task (single-task work token).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "update_task",
    description:
      "Record a verification check, focusStep advancement, or non-decision note on the bound task (single-task work token).",
    inputSchema: {
      type: "object",
      properties: {
        session: SESSION_PROPERTY,
        id: { type: "string" },
        verification: {
          type: "object",
          description: "By 1-based index or exact check text.",
          properties: {
            index: { type: "number" },
            check: { type: "string" },
            status: { type: "string", enum: ["pending", "passed", "failed", "skipped"] },
            comment: { type: "string" },
            revision: {
              type: "string",
              description: "Optional full commit SHA (defaults to git HEAD when status is passed).",
            },
          },
          required: ["status"],
        },
        focusStep: FOCUS_STEP_ARGUMENT_SCHEMA,
        note: {
          type: "object",
          description: '{"text","kind":"handoff|problem|info"}.',
          properties: {
            text: { type: "string" },
            kind: { type: "string", enum: ["handoff", "problem", "info"] },
          },
          required: ["text"],
        },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
] as const

/** Tool list returned by `tools/list` when `deps.workClient` is active. */
export function workTokenMcpTools(features: FeaturesConfig): readonly unknown[] {
  if (!features.tasks) return []
  return WORK_TOKEN_TOOL_DEFINITIONS.map((tool) => withClaudeDeferralMeta(tool))
}

function errorResponse(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

function parseVerificationArg(
  raw: unknown,
  repoRoot: string,
): { ok: true; value: WorkVerificationInput } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "verification must be an object." }
  }
  const obj = raw as Record<string, unknown>
  if (obj.newCheck !== undefined) {
    return {
      ok: false,
      message: "Renaming verification checks (verification.newCheck) is not allowed under a single-task work token.",
    }
  }
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined && !ALLOWED_VERIFICATION_KEYS.has(key)) {
      return {
        ok: false,
        message: `Field "verification.${key}" is not allowed under a single-task work token.`,
      }
    }
  }
  if (typeof obj.status !== "string" || !VERIFICATION_STATUSES.has(obj.status as VerificationStatus)) {
    return { ok: false, message: "verification.status must be one of: pending, passed, failed, skipped." }
  }
  const hasIndex = obj.index !== undefined
  const hasCheck = obj.check !== undefined
  if (hasIndex === hasCheck) {
    return { ok: false, message: "verification must specify either index or check (not both and not neither)." }
  }
  if (hasIndex && (typeof obj.index !== "number" || !Number.isInteger(obj.index))) {
    return { ok: false, message: "verification.index must be a 1-based integer." }
  }
  if (hasCheck && (typeof obj.check !== "string" || !obj.check.trim())) {
    return { ok: false, message: "verification.check must be a non-empty string." }
  }
  if (obj.comment !== undefined && typeof obj.comment !== "string") {
    return { ok: false, message: "verification.comment must be a string." }
  }
  if (obj.revision !== undefined && typeof obj.revision !== "string") {
    return { ok: false, message: "verification.revision must be a full commit SHA string." }
  }
  const status = obj.status as VerificationStatus
  const revision =
    typeof obj.revision === "string" && obj.revision.trim()
      ? obj.revision.trim()
      : status === "passed"
        ? resolveGitHeadSha(repoRoot)
        : undefined
  return {
    ok: true,
    value: {
      ...(typeof obj.index === "number" ? { index: obj.index } : {}),
      ...(typeof obj.check === "string" ? { check: obj.check } : {}),
      status,
      ...(typeof obj.comment === "string" ? { comment: obj.comment } : {}),
      ...(revision !== undefined ? { revision } : {}),
    },
  }
}

function parseFocusStepArg(
  raw: unknown,
): { ok: true; value: WorkFocusStepInput } | { ok: false; message: string } {
  let obj: unknown = raw
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw) as unknown
    } catch {
      return { ok: false, message: "focusStep must be an object (or JSON object string)." }
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, message: "focusStep must be an object." }
  }
  const record = obj as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (record[key] !== undefined && !ALLOWED_FOCUS_STEP_KEYS.has(key)) {
      return {
        ok: false,
        message: `Field "focusStep.${key}" is not allowed under a single-task work token.`,
      }
    }
  }
  if (record.action !== "conclude" && record.action !== "skip") {
    return { ok: false, message: 'focusStep.action must be "conclude" or "skip".' }
  }
  if (record.step !== undefined && (typeof record.step !== "number" || !Number.isInteger(record.step))) {
    return { ok: false, message: "focusStep.step must be a 1-based integer." }
  }
  if (record.evidence !== undefined && typeof record.evidence !== "string") {
    return { ok: false, message: "focusStep.evidence must be a string." }
  }
  if (record.reason !== undefined && typeof record.reason !== "string") {
    return { ok: false, message: "focusStep.reason must be a string." }
  }
  return {
    ok: true,
    value: {
      action: record.action,
      ...(typeof record.step === "number" ? { step: record.step } : {}),
      ...(typeof record.evidence === "string" ? { evidence: record.evidence } : {}),
      ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    },
  }
}

function parseNoteArg(
  raw: unknown,
): { ok: true; value: WorkNoteInput } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "note must be an object." }
  }
  const obj = raw as Record<string, unknown>
  if (obj.kind === "decision" || obj.approvalId !== undefined || obj.contentHash !== undefined) {
    return {
      ok: false,
      message: "Recording decision notes or approval metadata is not allowed under a single-task work token.",
    }
  }
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined && !ALLOWED_NOTE_KEYS.has(key)) {
      return {
        ok: false,
        message: `Field "note.${key}" is not allowed under a single-task work token.`,
      }
    }
  }
  if (typeof obj.text !== "string" || !obj.text.trim()) {
    return { ok: false, message: "note.text must be a non-empty string." }
  }
  if (obj.kind !== undefined) {
    if (typeof obj.kind !== "string" || !(NON_DECISION_NOTE_KINDS as readonly string[]).includes(obj.kind)) {
      return {
        ok: false,
        message: `Invalid note.kind "${String(obj.kind)}"; expected one of: ${NON_DECISION_NOTE_KINDS.join(", ")}.`,
      }
    }
  }
  return {
    ok: true,
    value: {
      text: obj.text,
      ...(obj.kind !== undefined ? { kind: obj.kind as "handoff" | "problem" | "info" } : {}),
    },
  }
}

/** Handle `tools/call` when `deps.workClient` is active (single-task work token mode). */
export async function answerWorkTokenToolCall(
  id: string | number | null,
  toolName: string,
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
  features: FeaturesConfig,
): Promise<JsonRpcResponse> {
  const workClient = deps.workClient!
  if (!features.tasks) {
    return errorResponse(
      id,
      -32002,
      `Tool "${toolName}" is disabled because feature "tasks" is off.`,
    )
  }
  if (toolName !== "get_task" && toolName !== "update_task") {
    return errorResponse(
      id,
      -32002,
      `Tool "${toolName}" is not available under a single-task work token. Allowed tools: get_task, update_task.`,
    )
  }

  const taskId = typeof args.id === "string" ? args.id.trim() : ""
  if (!taskId) {
    return errorResponse(id, -32602, "A non-empty task id is required.")
  }

  try {
    if (toolName === "get_task") {
      if (args.diff === true || (typeof args.since === "string" && args.since.trim())) {
        return errorResponse(
          id,
          -32602,
          "get_task with diff/since is not available under a single-task work token; omit diff and since.",
        )
      }
      const task = await workClient.getTask(taskId)
      return { jsonrpc: "2.0", id, result: markedJsonResult(taskPlan(task), task) }
    }

    // Narrowed update_task: validate every field before dispatching any HTTP write.
    for (const key of Object.keys(args)) {
      if (args[key] !== undefined && !ALLOWED_UPDATE_KEYS.has(key)) {
        return errorResponse(
          id,
          -32602,
          `Field "${key}" on update_task is not allowed under a single-task work token. Allowed fields: verification, focusStep, note.`,
        )
      }
    }

    const hasVerification = args.verification !== undefined
    const hasFocusStep = args.focusStep !== undefined
    const hasNote = args.note !== undefined
    if (!hasVerification && !hasFocusStep && !hasNote) {
      return errorResponse(
        id,
        -32602,
        "Name at least one allowed change under a single-task work token: verification, focusStep, or note.",
      )
    }

    const repoRoot = deps.repoRoot ?? process.cwd()
    let verification: WorkVerificationInput | undefined
    if (hasVerification) {
      const parsed = parseVerificationArg(args.verification, repoRoot)
      if (!parsed.ok) return errorResponse(id, -32602, parsed.message)
      verification = parsed.value
    }

    let focusStep: WorkFocusStepInput | undefined
    if (hasFocusStep) {
      const parsed = parseFocusStepArg(args.focusStep)
      if (!parsed.ok) return errorResponse(id, -32602, parsed.message)
      focusStep = parsed.value
    }

    let note: WorkNoteInput | undefined
    if (hasNote) {
      const parsed = parseNoteArg(args.note)
      if (!parsed.ok) return errorResponse(id, -32602, parsed.message)
      note = parsed.value
    }

    let latest: SuperviseTaskView | undefined
    if (verification) latest = await workClient.updateVerification(taskId, verification)
    if (focusStep) latest = await workClient.updateFocusStep(taskId, focusStep)
    if (note) latest = await workClient.addNote(taskId, note)

    const resultTask = latest!
    return {
      jsonrpc: "2.0",
      id,
      result: markedJsonResult(taskPlan(resultTask), summarizeWorkTask(resultTask)),
    }
  } catch (err) {
    if (err instanceof WorkHttpError && err.status >= 400 && err.status < 500) {
      const code = err.status === 409 ? -32001 : err.status === 401 || err.status === 403 ? -32002 : -32602
      return errorResponse(id, code, err.message)
    }
    const message = err instanceof Error ? err.message : String(err)
    const notice = `[rattorney] WARNING (${toolName}, fail-open): ${message}`
    deps.warn?.(notice)
    return { jsonrpc: "2.0", id, result: textResult(notice) }
  }
}
