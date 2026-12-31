import { deriveShortTaskId } from "../core/task-short-id.js"
import { isTerminalStatus, type Task, type TaskStatus, type TaskVerificationItem } from "../core/work-model.js"
import { summarizeVerification } from "../core/work-summary.js"
import { outboxKey, type OfflineDb, type OutboxEntry } from "../store/offline/outbox.js"

export interface ConflictSideSummary {
  readonly status?: string
  readonly resolution?: string
  readonly closed?: boolean
  readonly closedAt?: string
  readonly updatedAt?: string
  readonly title?: string
}
export type ConflictFieldCategory = "status" | "content" | "metadata"
export interface ConflictFieldChange {
  readonly field: string
  readonly label: string
  readonly category: ConflictFieldCategory
  readonly remoteSummary?: string
  readonly localSummary?: string
}
export interface ParkedConflictDiffSummary {
  readonly remote?: ConflictSideSummary
  readonly local?: ConflictSideSummary
  readonly remoteRev?: string
  readonly baseRev?: string
  readonly remoteClosed: boolean
  readonly metadataOnlyLocal: boolean
  readonly changedFields: readonly ConflictFieldChange[]
  readonly summaryText: string
}
export interface ParkedConflictSummary {
  readonly conflictId: string
  readonly db: OfflineDb
  readonly recordId: string
  readonly shortId?: string
  readonly title?: string
  readonly reason: string
  readonly at: string
  readonly session?: string
  readonly resolveCommand: string
  readonly keepCommand: string
  readonly diff?: ParkedConflictDiffSummary
}

const MAX_SNIPPET_CHARS = 96

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function compactSnippet(text: string | undefined, maxChars = MAX_SNIPPET_CHARS): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim()
  if (!normalized) return "none"
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, maxChars - 1)}…`
}

function canonicalEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== typeof right) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, idx) => canonicalEqual(item, right[idx]))
  }
  if (typeof left === "object" && typeof right === "object") {
    const a = left as Record<string, unknown>
    const b = right as Record<string, unknown>
    const aKeys = Object.keys(a).filter((k) => a[k] !== undefined)
    const bKeys = Object.keys(b).filter((k) => b[k] !== undefined)
    return aKeys.length === bKeys.length &&
      aKeys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && canonicalEqual(a[k], b[k]))
  }
  return false
}

function extractSideSummary(db: OfflineDb, raw: unknown): ConflictSideSummary | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const title = asString(rec.title)
  const updatedAt = asString(rec.updatedAt)
  const status = asString(rec.status)
  if (db === "tasks") {
    const resolution = asString(rec.resolution)
    const closedAt = asString(rec.closedAt)
    return {
      ...(status ? { status } : {}), ...(resolution ? { resolution } : {}),
      closed: status ? isTerminalStatus(status as TaskStatus) : false,
      ...(closedAt ? { closedAt } : {}), ...(updatedAt ? { updatedAt } : {}), ...(title ? { title } : {}),
    }
  }
  if (db === "incidents") {
    const closedAt = asString(rec.resolvedAt)
    return {
      ...(status ? { status } : {}), closed: status === "resolved",
      ...(closedAt ? { closedAt } : {}), ...(updatedAt ? { updatedAt } : {}), ...(title ? { title } : {}),
    }
  }
  return { closed: false, ...(updatedAt ? { updatedAt } : {}), ...(title ? { title } : {}) }
}

function summarizeStatus(rec: Record<string, unknown>): string {
  const status = asString(rec.status)
  if (!status) return "none"
  const resolution = asString(rec.resolution)
  return resolution && resolution !== status ? `${status} (${resolution})` : status
}

function summarizeBody(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : ""
  if (!text) return "empty"
  const lines = text.split(/\r?\n/).length
  if (text.length <= 72 && lines === 1) return text
  return `${lines} line${lines === 1 ? "" : "s"} (${text.length} chars) · ${compactSnippet(text, 56)}`
}

function summarizeVerificationField(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "none"
  const sum = summarizeVerification(value as TaskVerificationItem[])
  const extras = [
    sum.failed > 0 ? `${sum.failed} failed` : "",
    sum.pending > 0 ? `${sum.pending} pending` : "",
    sum.skipped > 0 ? `${sum.skipped} skipped` : "",
  ].filter(Boolean)
  return `${sum.passed}/${sum.total} passed${extras.length > 0 ? ` (${extras.join(", ")})` : ""}`
}

function summarizeNotesField(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "none"
  const lastText = asString(asRecord(value[value.length - 1])?.text)
  const base = `${value.length} note${value.length === 1 ? "" : "s"}`
  return lastText ? `${base} (latest: ${compactSnippet(lastText, 56)})` : base
}

function summarizeHandoffField(value: unknown): string {
  const rec = asRecord(value)
  if (!rec) return "none"
  const prefix = asString(rec.host) ? `${asString(rec.to) ?? "handoff"} @ ${asString(rec.host)}` : (asString(rec.to) ?? "handoff")
  const summary = asString(rec.summary)
  return summary ? `${prefix}: ${compactSnippet(summary, 56)}` : prefix
}

function summarizeTaskIdList(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "none"
  const shorts = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(deriveShortTaskId)
  if (shorts.length === 0) return "none"
  return shorts.length <= 3 ? shorts.join(", ") : `${shorts.slice(0, 3).join(", ")} +${shorts.length - 3}`
}

function summarizeRoomPlan(plan: unknown): string {
  const rec = asRecord(plan)
  if (!rec) return "none"
  const kind = asString(rec.kind) ?? "plan"
  const windows = Array.isArray(rec.windows) ? rec.windows.length : 0
  return kind === "windows" && windows > 0 ? `windows (${windows})` : kind
}

function summarizeBatch(value: unknown): string {
  const rec = asRecord(value)
  if (!rec) return "none"
  return `${asString(rec.model) ?? "batch"}${rec.roomPlan ? ` · plan:${summarizeRoomPlan(rec.roomPlan)}` : ""}`
}

function summarizeClaim(value: unknown): string {
  const rec = asRecord(value)
  if (!rec) return "none"
  const sid = asString(rec.sessionId) ?? "claimed"
  const shortSid = sid.length > 14 ? `${sid.slice(0, 12)}…` : sid
  return typeof rec.attempt === "number" ? `${shortSid} (#${rec.attempt})` : shortSid
}

function summarizeStringArray(value: unknown, singular: string): string {
  if (!Array.isArray(value) || value.length === 0) return "none"
  const items = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
  if (items.length === 0) return "none"
  return items.length <= 4 && items.join(", ").length <= 64 ? items.join(", ") : `${items.length} ${singular}${items.length === 1 ? "" : "s"}`
}

function summarizeCountList(value: unknown, singular: string): string {
  return Array.isArray(value) && value.length > 0 ? `${value.length} ${singular}${value.length === 1 ? "" : "s"}` : "none"
}

function summarizeDelivery(value: unknown): string {
  const rec = asRecord(value)
  if (!rec) return "none"
  const next = asString(rec.next)
  const landed = asString(rec.landedSha)
  return landed ? `${next ?? "delivery"} · landed ${landed.slice(0, 8)}` : next ? `next: ${next}` : "set"
}

function summarizeWakeUp(value: unknown): string {
  const rec = asRecord(value)
  if (!rec) return "none"
  const parts = [
    asString(rec.after) ? `after ${asString(rec.after)}` : "",
    asString(rec.snoozedUntil) ? `snoozed ${asString(rec.snoozedUntil)}` : "",
    rec.cue ? "cue" : "",
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(" · ") : "set"
}

function summarizeTaskFocus(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "none"
  const done = value.filter((s) => {
    const st = asString(asRecord(s)?.status)
    return st === "completed" || st === "skipped"
  }).length
  return `${done}/${value.length} done`
}

type FieldRule = readonly [field: string, label: string, category: ConflictFieldCategory, fmt: (v: unknown) => string]

function collectChanges(remote: Record<string, unknown>, local: Record<string, unknown>, rules: readonly FieldRule[]): ConflictFieldChange[] {
  const out: ConflictFieldChange[] = []
  for (const [field, label, category, fmt] of rules) {
    if (canonicalEqual(remote[field], local[field])) continue
    out.push({ field, label, category, remoteSummary: fmt(remote[field]), localSummary: fmt(local[field]) })
  }
  return out
}

const TASK_CONTENT_RULES: readonly FieldRule[] = [
  ["title", "title", "content", (v) => compactSnippet(asString(v), 72)],
  ["body", "body", "content", summarizeBody],
  ["verification", "verification", "content", summarizeVerificationField],
  ["notes", "notes", "content", summarizeNotesField],
  ["handoff", "handoff", "content", summarizeHandoffField],
  ["blockedBy", "blockedBy", "content", summarizeTaskIdList],
  ["conflictsWith", "conflictsWith", "content", summarizeTaskIdList],
  ["commits", "commits", "content", (v) => summarizeCountList(v, "commit")],
  ["requirements", "requirements", "content", (v) => summarizeCountList(v, "requirement")],
  ["delivery", "delivery", "content", summarizeDelivery],
  ["veto", "veto", "content", (v) => {
    const rec = asRecord(v)
    if (!rec) return "none"
    const r = asString(rec.reason)
    return r ? `vetoed: ${compactSnippet(r, 60)}` : "vetoed"
  }],
  ["taskFocus", "taskFocus", "content", summarizeTaskFocus],
  ["links", "links", "content", (v) => summarizeCountList(v, "link")],
  ["project", "project", "content", (v) => asString(v) ?? "none"],
  ["chain", "chain", "content", (v) => asString(v) ?? "none"],
]

const TASK_META_RULES: readonly FieldRule[] = [
  ["claim", "claim", "metadata", summarizeClaim],
  ["reservation", "reservation", "metadata", (v) => (asString(asRecord(v)?.sessionId) ? "reserved" : "none")],
  ["tags", "tags", "metadata", (v) => summarizeStringArray(v, "tag")],
  ["wakeUp", "wakeUp", "metadata", summarizeWakeUp],
  ["requestIds", "requestIds", "metadata", (v) => summarizeCountList(v, "request")],
]

const INCIDENT_RULES: readonly FieldRule[] = [
  ["status", "status", "status", (v) => asString(v) ?? "none"],
  ["severity", "severity", "content", (v) => asString(v) ?? "none"],
  ["title", "title", "content", (v) => compactSnippet(asString(v), 72)],
  ["rootCause", "rootCause", "content", summarizeBody],
  ["evidence", "evidence", "content", summarizeBody],
  ["remediationTasks", "remediationTasks", "content", summarizeTaskIdList],
  ["project", "project", "content", (v) => asString(v) ?? "none"],
  ["tags", "tags", "metadata", (v) => summarizeStringArray(v, "tag")],
  ["commits", "commits", "metadata", (v) => summarizeCountList(v, "commit")],
  ["requestIds", "requestIds", "metadata", (v) => summarizeCountList(v, "request")],
]

const MEMORY_RULES: readonly FieldRule[] = [
  ["title", "title", "content", (v) => compactSnippet(asString(v), 72)],
  ["body", "body", "content", summarizeBody],
  ["kind", "kind", "content", (v) => asString(v) ?? "none"],
  ["supersedes", "supersedes", "content", (v) => summarizeCountList(v, "memory")],
  ["tags", "tags", "metadata", (v) => summarizeStringArray(v, "tag")],
  ["date", "date", "metadata", (v) => asString(v) ?? "none"],
]

function diffTaskRecords(remote: Record<string, unknown>, local: Record<string, unknown>): ConflictFieldChange[] {
  const out: ConflictFieldChange[] = []
  if (!canonicalEqual(remote.status, local.status) || !canonicalEqual(remote.resolution, local.resolution)) {
    out.push({ field: "status", label: "status", category: "status", remoteSummary: summarizeStatus(remote), localSummary: summarizeStatus(local) })
  }
  out.push(...collectChanges(remote, local, TASK_CONTENT_RULES))

  // Distinguish scheduling-only `batch.roomPlan` changes from broader batch config changes.
  const rBatch = asRecord(remote.batch)
  const lBatch = asRecord(local.batch)
  if (!canonicalEqual(rBatch, lBatch)) {
    const sameCore =
      Boolean(rBatch && lBatch) &&
      canonicalEqual(rBatch?.model, lBatch?.model) &&
      canonicalEqual(rBatch?.roomEstimate, lBatch?.roomEstimate) &&
      canonicalEqual(rBatch?.shareLeftAtClaim, lBatch?.shareLeftAtClaim) &&
      canonicalEqual(rBatch?.shareLeftAtClose, lBatch?.shareLeftAtClose) &&
      canonicalEqual(rBatch?.measuredUse, lBatch?.measuredUse)
    if (sameCore && !canonicalEqual(rBatch?.roomPlan, lBatch?.roomPlan)) {
      out.push({
        field: "batch.roomPlan",
        label: "roomPlan",
        category: "metadata",
        remoteSummary: summarizeRoomPlan(rBatch?.roomPlan),
        localSummary: summarizeRoomPlan(lBatch?.roomPlan),
      })
    } else {
      out.push({ field: "batch", label: "batch", category: "metadata", remoteSummary: summarizeBatch(rBatch), localSummary: summarizeBatch(lBatch) })
    }
  }
  out.push(...collectChanges(remote, local, TASK_META_RULES))
  return out
}

function buildDiffSummaryText(changedFields: readonly ConflictFieldChange[], remoteClosed: boolean, hasBoth: boolean): string {
  if (!hasBoth) return "remote version unavailable in local cache"
  if (changedFields.length === 0) return "no field differences detected"
  const nonStatus = changedFields.filter((c) => c.category !== "status")
  if (nonStatus.length === 0) return remoteClosed ? "status only (remote already closed)" : "status only"
  if (nonStatus.length === 1) return `${nonStatus[0]!.label} only`
  const ordered = [...nonStatus.filter((c) => c.category === "content"), ...nonStatus.filter((c) => c.category === "metadata")]
  const shown = ordered.slice(0, 3).map((c) => c.label)
  return `${shown.join(", ")}${ordered.length > 3 ? ` +${ordered.length - 3} more` : ""}`
}

/** Compute a secret-free remote-vs-local diff summary for a parked offline sync conflict (`SRQ-RAT-214`). */
export function buildParkedConflictDiff(input: {
  readonly db: OfflineDb
  readonly remoteValue?: unknown
  readonly localValue?: unknown
  readonly remoteRev?: string
  readonly baseRev?: string
}): ParkedConflictDiffSummary {
  const remote = extractSideSummary(input.db, input.remoteValue)
  const local = extractSideSummary(input.db, input.localValue)
  const remoteRec = asRecord(input.remoteValue)
  const localRec = asRecord(input.localValue)
  const hasBoth = Boolean(remoteRec && localRec)

  const changedFields: ConflictFieldChange[] = hasBoth
    ? input.db === "tasks"
      ? diffTaskRecords(remoteRec!, localRec!)
      : input.db === "incidents"
        ? collectChanges(remoteRec!, localRec!, INCIDENT_RULES)
        : collectChanges(remoteRec!, localRec!, MEMORY_RULES)
    : []

  const remoteClosed = Boolean(remote?.closed)
  const nonStatusChanges = changedFields.filter((c) => c.category !== "status")
  const metadataOnlyLocal =
    hasBoth &&
    changedFields.length > 0 &&
    (changedFields.every((c) => c.category === "metadata") ||
      (remoteClosed && !local?.closed && nonStatusChanges.every((c) => c.category === "metadata")))

  return {
    ...(remote ? { remote } : {}),
    ...(local ? { local } : {}),
    ...(input.remoteRev ? { remoteRev: input.remoteRev } : {}),
    ...(input.baseRev ? { baseRev: input.baseRev } : {}),
    remoteClosed,
    metadataOnlyLocal,
    changedFields,
    summaryText: buildDiffSummaryText(changedFields, remoteClosed, hasBoth),
  }
}

/** Build a secret-free `ParkedConflictSummary` (including remote-vs-local diff) from a parked outbox entry. */
export function buildParkedConflictSummary(entry: OutboxEntry, fallbackRemoteValue?: unknown): ParkedConflictSummary {
  const localValue = entry.latest ?? entry.conflict?.refusedValue
  const remoteValue = entry.conflict?.boardValue ?? fallbackRemoteValue
  const title = asString(asRecord(localValue)?.title) ?? asString(asRecord(remoteValue)?.title)
  const shortId = entry.db === "tasks" ? deriveShortTaskId(entry.recordId) : undefined
  const conflictId = outboxKey(entry.db, entry.recordId)
  const diff = buildParkedConflictDiff({
    db: entry.db,
    remoteValue,
    localValue,
    ...(entry.conflict?.boardRev ? { remoteRev: entry.conflict.boardRev } : {}),
    ...(entry.base ? { baseRev: entry.base } : {}),
  })
  return {
    conflictId,
    db: entry.db,
    recordId: entry.recordId,
    ...(shortId ? { shortId } : {}),
    ...(title ? { title } : {}),
    reason: entry.conflict?.reason ?? entry.reason ?? "Write conflicted with remote revision",
    at: entry.conflict?.at ?? entry.updatedAt,
    ...(entry.conflict?.session ? { session: entry.conflict.session } : {}),
    resolveCommand: `rattorney conflict resolve --id ${conflictId} --keep remote`,
    keepCommand: `rattorney conflict resolve --id ${conflictId} --keep local`,
    diff,
  }
}

export type { Task }
