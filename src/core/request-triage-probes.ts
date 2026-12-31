import { existsSync } from "node:fs"
import type {
  AgenticIde,
  LocalLiveSessionsSnapshot,
  LocalSessionHint,
} from "@cmoniq/cmoniq-ide-adapter"
import { gitInCheckout } from "../hooks/git-commands.js"
import { primaryCheckoutOf } from "../primary/primary-checkout.js"
import type { Store } from "../store/types.js"
import { findSessionWorktree } from "../worktree/find-session-worktree.js"
import { findLandedMark, isHeadInBase } from "../worktree/worktree-safety.js"
import type { MessageRecord } from "./model.js"
import { deriveShortTaskId, isShortTaskId, shortTaskHash } from "./task-short-id.js"
import type { Task } from "./work-model.js"

const KNOWN_AGENTIC_IDES: ReadonlySet<AgenticIde> = new Set([
  "opencode",
  "claude-code",
  "antigravity",
  "codex",
])

/** Local live-session state correlated via `ide-adapter` (`SRQ-AIA-026`). */
export type RequestTriageProcessState = "running-busy" | "running-idle" | "not-running" | "unknown"

/** Linked session worktree state observed on the local machine. */
export type RequestTriageWorktreeState =
  | "present-clean"
  | "present-dirty"
  | "landed"
  | "missing"
  | "unknown"

/** Correlated worktree state for a session's open request. */
export interface RequestTriageWorktreeInfo {
  readonly state: RequestTriageWorktreeState
  readonly path?: string
  readonly commitsAhead?: number
}

/** Normalize a stored message IDE string to a supported `AgenticIde`. */
export function asKnownIde(raw: string | undefined): AgenticIde | undefined {
  if (!raw) return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === "claude") return "claude-code"
  return KNOWN_AGENTIC_IDES.has(normalized as AgenticIde) ? (normalized as AgenticIde) : undefined
}

function readNumericField(
  fields: Record<string, unknown> | undefined,
  keys: readonly string[],
): number | undefined {
  if (!fields) return undefined
  for (const key of keys) {
    const val = fields[key]
    if (typeof val === "number" && Number.isInteger(val) && val > 0) return val
  }
  return undefined
}

/** Build deduplicated `ide-adapter` local live-session hints from open message records. */
export function buildLocalSessionHints(records: readonly MessageRecord[]): LocalSessionHint[] {
  const bySession = new Map<string, LocalSessionHint>()
  for (const record of records) {
    const ide = asKnownIde(record.ide)
    if (!ide || bySession.has(record.session)) continue
    const idePid = readNumericField(record.fields, ["idePid", "pid", "parentPid"])
    bySession.set(record.session, {
      sessionId: record.session,
      ide,
      ...(idePid !== undefined ? { idePid } : {}),
      ...(record.repo ? { cwd: record.repo } : {}),
    })
  }
  return [...bySession.values()]
}

function isLinkedSessionWorktreeRecord(record: MessageRecord): boolean {
  const repo = record.repo?.replace(/\\/g, "/") ?? ""
  if (repo.includes("/.worktrees/") || repo.includes(".worktrees/")) return true
  if (record.branch?.startsWith("session/")) return true
  return false
}

/** Inspect local git worktree cleanliness/landing state for a session record (fail-open). */
export function defaultInspectWorktree(record: MessageRecord, nowMs: number): RequestTriageWorktreeInfo {
  const repo = record.repo?.trim()
  if (!repo) return { state: "unknown" }

  const looksLikeSessionWorktree = isLinkedSessionWorktreeRecord(record)
  if (!existsSync(repo)) {
    return looksLikeSessionWorktree ? { state: "missing", path: repo } : { state: "unknown", path: repo }
  }

  try {
    const primary = primaryCheckoutOf(repo)
    const linked = primary ? findSessionWorktree(primary, record.session) : undefined
    const targetPath = linked?.path ?? repo
    if (!existsSync(targetPath)) {
      return looksLikeSessionWorktree ? { state: "missing", path: targetPath } : { state: "unknown", path: targetPath }
    }
    const statusOut = gitInCheckout(targetPath, ["status", "--porcelain"])
    if (statusOut.trim().length > 0) return { state: "present-dirty", path: targetPath }

    const head = linked?.head ?? gitInCheckout(targetPath, ["rev-parse", "HEAD"]).trim()
    const branch = linked?.branch || record.branch || ""
    if (primary && branch && head && findLandedMark(primary, branch, head, nowMs)) {
      return { state: "landed", path: targetPath, commitsAhead: 0 }
    }
    if (primary && head && isHeadInBase(primary, head)) {
      return { state: "present-clean", path: targetPath, commitsAhead: 0 }
    }
    return { state: "present-clean", path: targetPath }
  } catch {
    return { state: "unknown", path: repo }
  }
}

/** Batch-resolve full and short (`t-xxxxxx`) task IDs from the store (fail-open). */
export async function defaultLoadTasksById(
  store: Store,
  rawIds: readonly string[],
): Promise<ReadonlyMap<string, Task> | undefined> {
  if (rawIds.length === 0) return new Map()
  try {
    const fullIds: string[] = []
    const shortIds: string[] = []
    for (const raw of new Set(rawIds)) {
      if (isShortTaskId(raw)) shortIds.push(raw)
      else fullIds.push(raw)
    }

    const resolvedMap = new Map<string, Task>()
    if (shortIds.length > 0) {
      const allIds = store.listTaskIds
        ? await store.listTaskIds()
        : (await store.listTasks()).map((doc) => doc.value.id)
      for (const shortId of shortIds) {
        const hex = shortId.slice(2)
        const matches = allIds.filter((id) => shortTaskHash(id).startsWith(hex))
        if (matches.length === 1) {
          fullIds.push(matches[0]!)
          const doc = await store.getTask(matches[0]!)
          if (doc?.value) {
            resolvedMap.set(shortId, doc.value)
            resolvedMap.set(doc.value.id, doc.value)
          }
        }
      }
    }

    const uniqueFull = [...new Set(fullIds)].filter((id) => !resolvedMap.has(id))
    if (uniqueFull.length > 0) {
      const docs = await store.listTasks({ ids: uniqueFull })
      for (const doc of docs) {
        resolvedMap.set(doc.value.id, doc.value)
        resolvedMap.set(deriveShortTaskId(doc.value.id), doc.value)
      }
    }
    return resolvedMap
  } catch {
    return undefined
  }
}

/** Map a local live-session snapshot entry + IDE availability to `RequestTriageProcessState`. */
export function resolveProcessState(
  record: MessageRecord,
  snapshot: LocalLiveSessionsSnapshot | undefined,
): RequestTriageProcessState {
  if (!snapshot) return "unknown"
  const cap = snapshot.bySessionId[record.session]
  if (cap) {
    if (cap.running) return cap.status === "busy" ? "running-busy" : "running-idle"
    return "not-running"
  }
  const ide = asKnownIde(record.ide)
  if (!ide) return "unknown"
  const avail = snapshot.availability[ide]
  if (!avail?.binaryAvailable) return "unknown"
  if (ide === "opencode" && avail.daemonReachable === false) return "unknown"
  return "not-running"
}
