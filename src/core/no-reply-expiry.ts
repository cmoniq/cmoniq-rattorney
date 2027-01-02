import {
  inspectLocalLiveSessions,
  type LocalLiveSessionsDeps,
  type LocalLiveSessionsSnapshot,
} from "@cmoniq/cmoniq-ide-adapter"
import type { Store } from "../store/types.js"
import { defaultSessionActivityDir, readSessionIdleMs } from "../worktree/session-activity.js"
import { isRequestInProgress, type MessageRecord, type RequestEntry } from "./model.js"
import type { PassiveDecisionTrigger } from "./no-reply-default.js"
import { resolveOpenQuestions } from "./questions.js"
import { recordDecision } from "./request-decisions.js"
import { buildLocalSessionHints } from "./request-triage-probes.js"

const HOUR_MS = 60 * 60_000

/** Guarded record-mutation callback supplied by `RequestContractEngine`. */
export type ChangeRecordFn = (
  recordId: string,
  mutate: (record: MessageRecord) => boolean,
) => Promise<MessageRecord | undefined>

/** Summary of one request concluded automatically by its `no-reply default` (`SRQ-RAT-217`). */
export interface ExpiredNoReplyItem {
  readonly recordId: string
  readonly requestId: string
  readonly session: string
  readonly title?: string
  readonly kind: "accepted" | "superseded"
  readonly reason: string
  readonly trigger: PassiveDecisionTrigger
  readonly at: string
}

/** Injectable probes for lazy `afterHours` expiry (`SRQ-RAT-217`, Decision 3A). */
export interface ExpireNoReplyOptions {
  readonly session?: string
  readonly nowMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly activityDir?: string
  readonly readSessionIdleMs?: (sessionId: string, nowMs: number) => number | undefined
  readonly isSessionBusy?: (sessionId: string) => Promise<boolean> | boolean
  readonly liveSnapshot?: LocalLiveSessionsSnapshot
  readonly liveDeps?: LocalLiveSessionsDeps
  readonly prefetchedRecords?: readonly MessageRecord[]
}

function concludePassiveRequest(
  req: RequestEntry,
  trigger: "session-end" | "idle-timeout",
  at: string,
): boolean {
  const def = req.noReplyDefault
  if (!def || !isRequestInProgress(req)) return false
  resolveOpenQuestions(req, "dropped", at)
  recordDecision(req, {
    request: req.id,
    kind: def.kind,
    at,
    reason: def.reason,
    trigger,
  })
  return true
}

/**
 * Conclude all in-progress requests of a session armed with `onSessionEnd !== false`
 * when the session closes cleanly (`SRQ-RAT-217`).
 */
export async function expireNoReplyOnSessionEnd(params: {
  readonly store: Store
  readonly changeRecord: ChangeRecordFn
  readonly session: string
  readonly nowMs?: number
}): Promise<ExpiredNoReplyItem[]> {
  const records = await params.store.listMessagesBySession(params.session)
  const candidates = records.filter((rec) =>
    rec.requests.some((req) => isRequestInProgress(req) && req.noReplyDefault?.onSessionEnd === true),
  )
  if (candidates.length === 0) return []

  const at = new Date(params.nowMs ?? Date.now()).toISOString()
  const expired: ExpiredNoReplyItem[] = []
  for (const rec of candidates) {
    const batch: ExpiredNoReplyItem[] = []
    await params.changeRecord(rec.id, (fresh) => {
      let changed = false
      for (const req of fresh.requests) {
        if (!isRequestInProgress(req) || req.noReplyDefault?.onSessionEnd !== true) continue
        const def = req.noReplyDefault
        if (concludePassiveRequest(req, "session-end", at)) {
          changed = true
          batch.push({
            recordId: fresh.id,
            requestId: req.id,
            session: fresh.session,
            ...(req.reading?.title ? { title: req.reading.title } : {}),
            kind: def.kind,
            reason: def.reason,
            trigger: "session-end",
            at,
          })
        }
      }
      return changed
    })
    expired.push(...batch)
  }
  return expired
}

function isDueForIdleExpiry(
  record: MessageRecord,
  req: RequestEntry,
  sessionActivityMs: number | undefined,
  nowMs: number,
): boolean {
  const afterHours = req.noReplyDefault?.afterHours
  if (afterHours === undefined || !isRequestInProgress(req)) return false
  const armedMs = Date.parse(req.noReplyDefault!.armedAt)
  const updatedMs = Date.parse(record.updatedAt || record.received)
  let lastActivityMs = Number.isFinite(armedMs) ? armedMs : updatedMs
  if (Number.isFinite(updatedMs) && updatedMs > lastActivityMs) lastActivityMs = updatedMs
  if (sessionActivityMs !== undefined && sessionActivityMs > lastActivityMs) lastActivityMs = sessionActivityMs
  if (!Number.isFinite(lastActivityMs)) return false
  return nowMs - lastActivityMs >= afterHours * HOUR_MS
}

/**
 * Lazily conclude in-progress requests whose `onNoReply.afterHours` idle window has elapsed
 * while the owning session is not `busy` (`SRQ-RAT-217`, Decision 3A).
 *
 * Performs zero probes and zero store writes when no open request carries `afterHours`.
 */
export async function expireIdleNoReplyDefaults(params: {
  readonly store: Store
  readonly changeRecord: ChangeRecordFn
  readonly options?: ExpireNoReplyOptions
}): Promise<ExpiredNoReplyItem[]> {
  const opts = params.options ?? {}
  const records =
    opts.prefetchedRecords ??
    (opts.session !== undefined
      ? await params.store.listMessagesBySession(opts.session)
      : await params.store.listAllMessages({ openOnly: true }))

  const candidateRecords = records.filter((rec) =>
    rec.requests.some((req) => isRequestInProgress(req) && req.noReplyDefault?.afterHours !== undefined),
  )
  if (candidateRecords.length === 0) return []

  const nowMs = opts.nowMs ?? Date.now()
  const activityDir = opts.activityDir ?? defaultSessionActivityDir(opts.env)
  const readIdle =
    opts.readSessionIdleMs ?? ((sid: string, ts: number) => readSessionIdleMs(activityDir, sid, ts))

  const activityMsBySession = new Map<string, number | undefined>()
  const dueRecords: MessageRecord[] = []
  for (const rec of candidateRecords) {
    if (!activityMsBySession.has(rec.session)) {
      let idleMs: number | undefined
      try {
        idleMs = readIdle(rec.session, nowMs)
      } catch {
        idleMs = undefined
      }
      activityMsBySession.set(rec.session, idleMs !== undefined ? nowMs - idleMs : undefined)
    }
    const actMs = activityMsBySession.get(rec.session)
    if (rec.requests.some((req) => isDueForIdleExpiry(rec, req, actMs, nowMs))) {
      dueRecords.push(rec)
    }
  }
  if (dueRecords.length === 0) return []

  let liveSnapshot = opts.liveSnapshot
  if (!liveSnapshot && !opts.isSessionBusy) {
    try {
      const hints = buildLocalSessionHints(dueRecords)
      if (hints.length > 0) {
        liveSnapshot = await inspectLocalLiveSessions({
          hints,
          deps: { ...(opts.env ? { env: opts.env } : {}), now: () => nowMs, ...opts.liveDeps },
        })
      }
    } catch {
      liveSnapshot = undefined
    }
  }

  const busyBySession = new Map<string, boolean>()
  const checkBusy = async (sessionId: string): Promise<boolean> => {
    if (busyBySession.has(sessionId)) return busyBySession.get(sessionId)!
    let busy = false
    try {
      if (opts.isSessionBusy) {
        busy = Boolean(await opts.isSessionBusy(sessionId))
      } else {
        const cap = liveSnapshot?.bySessionId[sessionId]
        busy = Boolean(cap?.running && cap.status === "busy")
      }
    } catch {
      busy = false
    }
    busyBySession.set(sessionId, busy)
    return busy
  }

  const at = new Date(nowMs).toISOString()
  const expired: ExpiredNoReplyItem[] = []
  for (const rec of dueRecords) {
    if (await checkBusy(rec.session)) continue
    const actMs = activityMsBySession.get(rec.session)
    const batch: ExpiredNoReplyItem[] = []
    await params.changeRecord(rec.id, (fresh) => {
      let changed = false
      for (const req of fresh.requests) {
        if (!isDueForIdleExpiry(fresh, req, actMs, nowMs)) continue
        const def = req.noReplyDefault!
        if (concludePassiveRequest(req, "idle-timeout", at)) {
          changed = true
          batch.push({
            recordId: fresh.id,
            requestId: req.id,
            session: fresh.session,
            ...(req.reading?.title ? { title: req.reading.title } : {}),
            kind: def.kind,
            reason: def.reason,
            trigger: "idle-timeout",
            at,
          })
        }
      }
      return changed
    })
    expired.push(...batch)
  }
  return expired
}

/**
 * Collect and mark as noticed any requests in `session` that auto-concluded via `no-reply default`
 * since the developer's last turn (`SRQ-RAT-217`, Decision 3A passive next-prompt notice).
 */
export async function consumePassiveExpiryNotices(params: {
  readonly store: Store
  readonly changeRecord: ChangeRecordFn
  readonly session: string
  readonly nowIso?: string
}): Promise<ExpiredNoReplyItem[]> {
  const records = await params.store.listMessagesBySession(params.session)
  const pending = records.filter((rec) =>
    rec.requests.some((req) => Boolean(req.decision?.trigger) && !req.decision?.noticedAt),
  )
  if (pending.length === 0) return []

  const noticedAt = params.nowIso ?? new Date().toISOString()
  const items: ExpiredNoReplyItem[] = []
  for (const rec of pending) {
    const batch: ExpiredNoReplyItem[] = []
    await params.changeRecord(rec.id, (fresh) => {
      let changed = false
      for (const req of fresh.requests) {
        const dec = req.decision
        if (!dec?.trigger || dec.noticedAt) continue
        dec.noticedAt = noticedAt
        changed = true
        batch.push({
          recordId: fresh.id,
          requestId: req.id,
          session: fresh.session,
          ...(req.reading?.title ? { title: req.reading.title } : {}),
          kind: dec.kind,
          reason: dec.reason ?? "",
          trigger: dec.trigger,
          at: dec.at,
        })
      }
      return changed
    })
    items.push(...batch)
  }
  return items
}

/** Format passive next-prompt notice lines announcing auto-concluded requests (`SRQ-RAT-217`, `SRQ-RAT-228`, `SRQ-RAT-232`). */
export function formatPassiveExpiryNotice(items: readonly ExpiredNoReplyItem[]): string | undefined {
  if (items.length === 0) return undefined
  const lines = items.map((item) => {
    const label = item.title ? `"${item.title}"` : "an earlier request"
    if (item.trigger === "session-end-unvalidated") {
      return `- ${label} auto-concluded as ${item.kind} at ${item.at} because the previous session ended without validation (${item.reason}).`
    }
    if (item.trigger === "task-transition") {
      return `- ${label} auto-concluded as ${item.kind} at ${item.at} (${item.reason}).`
    }
    const why = item.trigger === "session-end" ? "session close" : "idle timeout"
    return `- ${label} auto-concluded as ${item.kind} at ${item.at} via no-reply default (${why}: ${item.reason}).`
  })
  const allNoReply = items.every((item) => item.trigger === "session-end" || item.trigger === "idle-timeout")
  const allUnvalidated = items.every((item) => item.trigger === "session-end-unvalidated")
  const allTaskTransition = items.every((item) => item.trigger === "task-transition")
  const header = allNoReply
    ? "Earlier request(s) auto-concluded via no-reply default:"
    : allUnvalidated
      ? "Earlier request(s) auto-concluded when the previous session ended without validation:"
      : allTaskTransition
        ? "Earlier request(s) auto-concluded when their linked task changed while this session was not running:"
        : "Earlier request(s) auto-concluded passively:"
  return `${header}\n${lines.join("\n")}`
}
