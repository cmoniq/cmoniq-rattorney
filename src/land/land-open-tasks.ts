import { git } from "../hooks/git-commands.js"
import { deriveShortTaskId, resolveShortTaskId } from "../core/task-short-id.js"
import { isClaimActive, type Task } from "../core/work-model.js"
import { summarizeVerification, type TaskVerificationSummary } from "../core/work-summary.js"
import type { Store } from "../store/types.js"
import type { LandResult } from "./land-branch.js"

/**
 * Post-landing detection of open/ongoing tasks referenced in landed commit subjects (`{t-xxxxxx}`)
 * or still claimed by the landing session (SRQ-RAT-168).
 */

/** Matches task tags in commit headers such as `{t-e7c998}` (matches `DEFAULT_TASK_ID_PATTERN`). */
const COMMIT_TASK_TAG_RE = /\{(t-[0-9a-f]{6,64})\}/gi

export type LandOpenTaskSource = "commit" | "session"

/** Structured warning for one open/ongoing task left behind after a landing. */
export interface LandOpenTaskWarning {
  readonly id: string
  readonly shortId: string
  readonly status: "open" | "ongoing"
  readonly title: string
  readonly verificationSummary: TaskVerificationSummary
  /** How the landing surfaced this task: commit subject tag, active session claim, or both. */
  readonly matchedBy: readonly LandOpenTaskSource[]
  /** Commands that resolve the open task (verify remaining checks and/or close). */
  readonly wayOut: readonly string[]
}

/** Extract deduplicated lowercase short task IDs (`t-xxxxxx`) from `{t-...}` tags in commit subjects. */
export function extractCommitTaskShortIds(subjects: readonly string[]): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const subject of subjects) {
    COMMIT_TASK_TAG_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = COMMIT_TASK_TAG_RE.exec(subject)) !== null) {
      const shortId = match[1].toLowerCase()
      if (!seen.has(shortId)) {
        seen.add(shortId)
        found.push(shortId)
      }
    }
  }
  return found
}

/** Resolve the effective session ID for a landing (explicit flag > `session/<id>` branch > env). */
export function resolveLandSessionId(
  explicitSessionId: string | undefined,
  branch: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = explicitSessionId?.trim()
  if (explicit) return explicit
  if (branch.startsWith("session/")) {
    const slug = branch.slice("session/".length).trim()
    if (slug) return slug
  }
  const fromEnv = (env.RATTORNEY_SESSION_ID || env.OPENCODE_SESSION_ID || "").trim()
  return fromEnv || undefined
}

/** Read the subject lines of commits carried by a landing from the surviving checkout. */
export function readLandedCommitSubjects(
  gitRoot: string,
  result: Pick<LandResult, "baseSha" | "landedSha" | "commits">,
): string[] {
  if (result.baseSha && result.landedSha) {
    try {
      const out = git(gitRoot, ["log", "--format=%s", `${result.baseSha}..${result.landedSha}`])
      const lines = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "")
      if (lines.length > 0) return lines
    } catch {
      // Fall back to original commit SHAs below.
    }
  }
  const subjects: string[] = []
  for (const sha of result.commits) {
    try {
      const subject = git(gitRoot, ["log", "-1", "--format=%s", sha]).trim()
      if (subject) subjects.push(subject)
    } catch {
      // Ignore unreachable commit SHAs; open-task reporting is strictly non-blocking.
    }
  }
  return subjects
}

/** Build the concrete CLI way-out commands for one unfinished task after landing. */
export function wayOutCommandsForOpenTask(
  shortId: string,
  verification: TaskVerificationSummary,
): string[] {
  if (verification.pending > 0 || verification.failed > 0) {
    return [
      `rattorney task verify ${shortId} --index <n> --status passed`,
      `rattorney task close ${shortId}`,
    ]
  }
  return [`rattorney task close ${shortId}`]
}

/**
 * Match open/ongoing tasks referenced by landed commit subjects (`{t-xxxxxx}`) or still claimed
 * by the landing session.
 *
 * Explicitly released tasks (`status: "open"` with an expired claim) are excluded from the
 * session match, while tasks tagged in a landed commit still warn if they remain `open`/`ongoing`.
 */
export function findLandOpenTasks(params: {
  readonly tasks: readonly Task[]
  readonly commitSubjects: readonly string[]
  readonly sessionId?: string
  readonly nowMs?: number
}): LandOpenTaskWarning[] {
  const nowMs = params.nowMs ?? Date.now()
  const taskList = [...params.tasks]
  const byId = new Map<string, Task>(taskList.map((task) => [task.id, task]))
  const matched = new Map<string, { task: Task; sources: Set<LandOpenTaskSource> }>()

  const addMatch = (task: Task, source: LandOpenTaskSource): void => {
    if (task.status !== "open" && task.status !== "ongoing") return
    let entry = matched.get(task.id)
    if (!entry) {
      entry = { task, sources: new Set<LandOpenTaskSource>() }
      matched.set(task.id, entry)
    }
    entry.sources.add(source)
  }

  for (const shortId of extractCommitTaskShortIds(params.commitSubjects)) {
    const resolved = resolveShortTaskId(taskList, shortId)
    if (resolved.ok && resolved.id) {
      const task = byId.get(resolved.id)
      if (task) addMatch(task, "commit")
    }
  }

  const sessionId = params.sessionId?.trim()
  if (sessionId) {
    for (const task of taskList) {
      if (task.status !== "open" && task.status !== "ongoing") continue
      if (task.claim?.sessionId !== sessionId) continue
      if (task.status === "ongoing" || isClaimActive(task.claim, nowMs)) {
        addMatch(task, "session")
      }
    }
  }

  return [...matched.values()].map(({ task, sources }) => {
    const shortId = deriveShortTaskId(task.id)
    const verificationSummary = summarizeVerification(task.verification)
    return {
      id: task.id,
      shortId,
      status: task.status as "open" | "ongoing",
      title: task.title,
      verificationSummary,
      matchedBy: [...sources],
      wayOut: wayOutCommandsForOpenTask(shortId, verificationSummary),
    }
  })
}

/**
 * Inspect landed commits and the landing session against the task store for open/ongoing tasks.
 *
 * Non-blocking: store failures return an empty list so a completed landing is never obscured.
 */
export async function collectLandOpenTasks(params: {
  readonly store: Store
  readonly gitRoot: string
  readonly result: Pick<LandResult, "baseSha" | "landedSha" | "commits">
  readonly sessionId?: string
  readonly branch: string
  readonly env?: NodeJS.ProcessEnv
  readonly nowMs?: number
}): Promise<LandOpenTaskWarning[]> {
  const effectiveSession = resolveLandSessionId(params.sessionId, params.branch, params.env)
  const commitSubjects = readLandedCommitSubjects(params.gitRoot, params.result)
  if (extractCommitTaskShortIds(commitSubjects).length === 0 && !effectiveSession) return []
  try {
    const docs = await params.store.listTasks({ statuses: ["backlog", "open", "ongoing", "blocked"] })
    return findLandOpenTasks({
      tasks: docs.map((doc) => doc.value),
      commitSubjects,
      sessionId: effectiveSession,
      nowMs: params.nowMs,
    })
  } catch {
    return []
  }
}
