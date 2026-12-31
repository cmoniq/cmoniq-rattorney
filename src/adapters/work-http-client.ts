import { execFileSync } from "node:child_process"
import type { SuperviseTaskView } from "../core/supervise-view.js"
import {
  WORK_SCHEMA_VERSION,
  type FocusStepActionInput,
  type Task,
  type VerificationStatus,
} from "../core/work-model.js"
import { summarizeTask, type TaskSummary } from "../core/work-summary.js"

/**
 * HTTP client for run-issued single-task `work` tokens (`/work/tasks/:id/*`, `SRQ-RAT-203`).
 *
 * Used by both `rattorney task` and `rattorney mcp` when `RATTORNEY_WORK_TOKEN` is set, such as
 * inside an isolated coding container that holds zero full-service credentials and must never hit
 * `/store/*` or `/mcp`.
 */

const DEFAULT_WORK_TIMEOUT_MS = 15_000
const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

export interface WorkTokenConfig {
  readonly url: string
  readonly token: string
}

export interface WorkVerificationInput {
  readonly index?: number
  readonly check?: string
  readonly status: VerificationStatus
  readonly comment?: string
  readonly revision?: string
}

export interface WorkFocusStepInput {
  readonly action: FocusStepActionInput["action"]
  readonly step?: number
  readonly evidence?: string
  readonly reason?: string
}

export interface WorkNoteInput {
  readonly text: string
  readonly kind?: "handoff" | "problem" | "info"
}

export interface WorkHttpClient {
  readonly url: string
  getTask(taskId: string): Promise<SuperviseTaskView>
  updateVerification(taskId: string, input: WorkVerificationInput): Promise<SuperviseTaskView>
  updateFocusStep(taskId: string, input: WorkFocusStepInput): Promise<SuperviseTaskView>
  addNote(taskId: string, input: WorkNoteInput): Promise<SuperviseTaskView>
}

export interface WorkHttpClientOptions {
  readonly url: string
  readonly token: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

/** Error returned by `/work/*` routes or transport failures. Never embeds bearer tokens. */
export class WorkHttpError extends Error {
  readonly status: number
  readonly kind?: string
  readonly url: string

  constructor(status: number, url: string, message: string, kind?: string) {
    super(message)
    this.name = "WorkHttpError"
    this.status = status
    this.url = url
    this.kind = kind
  }
}

/**
 * Resolve explicit single-task `work` token configuration from environment (plus optional fallback
 * remote URL from config). Returns `undefined` when `RATTORNEY_WORK_TOKEN` is unset/empty.
 */
export function resolveWorkTokenConfig(
  env: NodeJS.ProcessEnv = process.env,
  fallbackRemoteUrl?: string,
): WorkTokenConfig | undefined {
  const workKey = env.RATTORNEY_WORK_TOKEN?.trim()
  if (!workKey) return undefined
  const url = env.RATTORNEY_REMOTE_URL?.trim() || fallbackRemoteUrl?.trim()
  if (!url) {
    throw new Error(
      "RATTORNEY_WORK_TOKEN is set, but no remote rattorney URL was configured (set RATTORNEY_REMOTE_URL or store.remote_url).",
    )
  }
  return { url: url.replace(/\/+$/, ""), token: workKey }
}

/**
 * Resolve the current checkout's full commit SHA without invoking any git hooks.
 *
 * Returns `undefined` when `cwd` is not a git repository or has no commits yet.
 */
export function resolveGitHeadSha(cwd: string): string | undefined {
  try {
    const raw = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "rev-parse", "--verify", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    return FULL_COMMIT_SHA_RE.test(raw) ? raw.toLowerCase() : undefined
  } catch {
    return undefined
  }
}

/** Project a `/work/tasks/:id` view into the canonical `Task` shape for rendering and summaries. */
export function superviseTaskToTask(view: SuperviseTaskView): Task {
  return {
    id: view.id,
    schemaVersion: WORK_SCHEMA_VERSION,
    type: "task",
    title: view.title,
    body: view.body,
    status: view.status,
    project: view.project,
    ...(view.chain !== undefined ? { chain: view.chain } : {}),
    ...(view.tags !== undefined ? { tags: [...view.tags] } : {}),
    blockedBy: [...view.blockedBy],
    ...(view.conflictsWith !== undefined ? { conflictsWith: [...view.conflictsWith] } : {}),
    verification: view.verification.map((item) => ({ ...item })),
    notes: view.notes.map((note) => ({ ...note })),
    ...(view.claim !== undefined ? { claim: { ...view.claim } } : {}),
    ...(view.batch !== undefined ? { batch: { ...view.batch } } : {}),
    ...(view.delivery !== undefined ? { delivery: { ...view.delivery } } : {}),
    ...(view.taskFocus !== undefined ? { taskFocus: view.taskFocus.map((step) => ({ ...step })) } : {}),
    ...(view.wakeUp !== undefined ? { wakeUp: { ...view.wakeUp } } : {}),
    ...(view.requirements !== undefined ? { requirements: view.requirements.map((r) => ({ ...r })) } : {}),
    commits: [...view.commits],
    requestIds: [],
    ...(view.veto ? { veto: { ...view.veto } } : {}),
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    ...(view.closedAt !== undefined ? { closedAt: view.closedAt } : {}),
    ...(view.resolution !== undefined ? { resolution: view.resolution } : {}),
  }
}

/** Build the compact `TaskSummary` from a `/work/tasks/:id` view. */
export function summarizeWorkTask(view: SuperviseTaskView): TaskSummary {
  return summarizeTask(superviseTaskToTask(view))
}

function parseErrorBody(
  status: number,
  endpoint: string,
  rawText: string,
): { message: string; kind?: string } {
  if (status === 401) {
    return {
      kind: "unauthorized",
      message:
        "Work token was rejected (401 unauthorized): the task claim may have been released, closed, expired, or superseded.",
    }
  }
  if (status === 403) {
    return {
      kind: "forbidden",
      message:
        "Refused under single-task work token (403 forbidden): only the bound task and its allowed progress operations (show, verify, focus-step, non-decision note) are permitted.",
    }
  }
  try {
    const parsed = JSON.parse(rawText) as { error?: unknown }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return { message: parsed.error }
    }
    if (parsed.error && typeof parsed.error === "object") {
      const errObj = parsed.error as { kind?: unknown; message?: unknown }
      if (typeof errObj.message === "string" && errObj.message.trim()) {
        return {
          message: errObj.message,
          ...(typeof errObj.kind === "string" ? { kind: errObj.kind } : {}),
        }
      }
    }
  } catch {
    // Fall back to HTTP status summary below.
  }
  return { message: `Remote rattorney service returned HTTP ${status} for ${endpoint}.` }
}

/** Create an HTTP client targeting `/work/tasks/:id/*` with a single-task `work` bearer token. */
export function createWorkHttpClient(options: WorkHttpClientOptions): WorkHttpClient {
  const baseUrl = options.url.replace(/\/+$/, "")
  const timeoutMs = options.timeoutMs ?? DEFAULT_WORK_TIMEOUT_MS
  const fetchImpl = options.fetchImpl ?? fetch

  async function requestTask(method: "GET" | "POST", path: string, body?: unknown): Promise<SuperviseTaskView> {
    const endpoint = `${baseUrl}${path}`
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.token}`,
      Accept: "application/json",
    }
    if (body !== undefined) headers["Content-Type"] = "application/json"

    let res: Response
    try {
      // connection: outside — the service of rattorney itself
      res = await fetchImpl(endpoint, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err)
      throw new WorkHttpError(0, endpoint, `Could not reach rattorney work endpoint ${endpoint}: ${cause}`, "network")
    }

    const rawText = await res.text()
    if (!res.ok) {
      const parsed = parseErrorBody(res.status, endpoint, rawText)
      throw new WorkHttpError(res.status, endpoint, parsed.message, parsed.kind)
    }

    let payload: { task?: unknown }
    try {
      payload = JSON.parse(rawText) as { task?: unknown }
    } catch {
      throw new WorkHttpError(res.status, endpoint, `Invalid JSON response from ${endpoint}.`, "invalid_response")
    }
    if (!payload.task || typeof payload.task !== "object") {
      throw new WorkHttpError(res.status, endpoint, `Response from ${endpoint} did not contain a task.`, "invalid_response")
    }
    return payload.task as SuperviseTaskView
  }

  function encodedId(taskId: string): string {
    const trimmed = taskId.trim()
    if (!trimmed) {
      throw new WorkHttpError(400, `${baseUrl}/work/tasks/`, "A non-empty task id is required.", "invalid_request")
    }
    return encodeURIComponent(trimmed)
  }

  return {
    url: baseUrl,
    getTask(taskId) {
      return requestTask("GET", `/work/tasks/${encodedId(taskId)}`)
    },
    updateVerification(taskId, input) {
      const body: Record<string, unknown> = { status: input.status }
      if (input.index !== undefined) body.index = input.index
      if (input.check !== undefined) body.check = input.check
      if (input.comment !== undefined) body.comment = input.comment
      if (input.revision !== undefined) body.revision = input.revision
      return requestTask("POST", `/work/tasks/${encodedId(taskId)}/verification`, body)
    },
    updateFocusStep(taskId, input) {
      const body: Record<string, unknown> = { action: input.action }
      if (input.step !== undefined) body.step = input.step
      if (input.evidence !== undefined) body.evidence = input.evidence
      if (input.reason !== undefined) body.reason = input.reason
      return requestTask("POST", `/work/tasks/${encodedId(taskId)}/focus-step`, body)
    },
    addNote(taskId, input) {
      const body: Record<string, unknown> = { text: input.text }
      if (input.kind !== undefined) body.kind = input.kind
      return requestTask("POST", `/work/tasks/${encodedId(taskId)}/notes`, body)
    },
  }
}
