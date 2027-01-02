import type { AbilityCatalogData } from "../core/task-focus.js"
import { readBatchMarking, type BatchMarking } from "../core/work-batch.js"
import type { WorkEngine } from "../core/work-engine.js"
import { isClaimActive, type VerificationStatus } from "../core/work-model.js"
import type { HttpAccess } from "./http-auth.js"

/**
 * Payload allowlists, parsers, and batch-clear scoping helpers for `/supervise/*` writes (`SRQ-RAT-201`).
 */

export const AUDIT_PLANS_CHAIN = "audit-plans"

export const ALLOWED_PATCH_KEYS = new Set([
  "title",
  "body",
  "status",
  "project",
  "chain",
  "tags",
  "addTags",
  "removeTags",
  "blockedBy",
  "conflictsWith",
  "batch",
  "taskFocus",
  "wakeUp",
  "handoff",
  "sessionId",
  "attempt",
  "force",
])

export const FORBIDDEN_CREATE_KEYS = new Set(["veto", "delivery", "claim", "commits", "requestIds"])

export function parseIsolatedBatchMarking(
  raw: unknown,
  requireIsolation: boolean,
): { readonly ok: true; readonly marking: BatchMarking } | { readonly ok: false; readonly message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "batch must be an object with model and roomEstimate." }
  }
  const obj = raw as Record<string, unknown>
  if (requireIsolation && obj.requiresIsolation === false) {
    return {
      ok: false,
      message: "Every batch mark made with the supervise token requires isolation (requiresIsolation cannot be false).",
    }
  }
  const read = readBatchMarking(obj.model, obj.roomEstimate, {
    requiresIsolation: requireIsolation ? true : obj.requiresIsolation,
  })
  if (!read.ok) return { ok: false, message: read.detail }
  return {
    ok: true,
    marking: requireIsolation ? { ...read.marking, requiresIsolation: true } : read.marking,
  }
}

export type BatchPatchResolution =
  | { readonly ok: true; readonly batch: BatchMarking | null }
  | { readonly ok: false; readonly status: 400 | 403 | 409; readonly kind: string; readonly message: string }

/**
 * Validate and authorize `PATCH /supervise/tasks/:id`'s `batch` field (`SRQ-RAT-201`).
 *
 * `full` may clear any batch mark (`batch: null`). `supervise` may clear `batch: null` strictly
 * on unclaimed non-audit tasks carrying `batch.requiresIsolation === true`.
 */
export async function resolveSuperviseBatchPatch(
  rawBatch: unknown,
  access: HttpAccess,
  taskId: string,
  work: WorkEngine,
  nowMs: number,
): Promise<BatchPatchResolution> {
  if (rawBatch === null) {
    if (access === "supervise") {
      const current = await work.getTask(taskId)
      if (!current?.batch?.requiresIsolation || current.chain === AUDIT_PLANS_CHAIN) {
        return {
          ok: false,
          status: 403,
          kind: "forbidden",
          message: "supervise may clear batch only on non-audit tasks marked with requiresIsolation: true.",
        }
      }
      if (isClaimActive(current.claim, nowMs)) {
        return {
          ok: false,
          status: 409,
          kind: "fenced",
          message: `Task ${taskId} is actively claimed by session ${current.claim!.sessionId}; clear its batch mark only after the claim ends.`,
        }
      }
    }
    return { ok: true, batch: null }
  }
  const checked = parseIsolatedBatchMarking(rawBatch, access === "supervise")
  if (!checked.ok) {
    return { ok: false, status: 400, kind: "invalid_request", message: checked.message }
  }
  return { ok: true, batch: checked.marking }
}

export function parseLeaseMs(
  raw: unknown,
): { readonly ok: true; readonly leaseMs?: number } | { readonly ok: false; readonly message: string } {
  if (raw === undefined) return { ok: true }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return { ok: false, message: "leaseMinutes must be a positive number." }
  }
  return { ok: true, leaseMs: raw * 60 * 1000 }
}

const MAX_CATALOG_ABILITIES = 5000
const MAX_CATALOG_PROFILES = 500

export function parseAbilityCatalog(
  raw: unknown,
): { readonly ok: true; readonly catalog?: AbilityCatalogData } | { readonly ok: false; readonly message: string } {
  if (raw === undefined) return { ok: true }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "abilityCatalog must be an object with an abilities array." }
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.abilities)) {
    return { ok: false, message: "abilityCatalog.abilities must be an array of non-empty strings." }
  }
  if (obj.abilities.length > MAX_CATALOG_ABILITIES) {
    return { ok: false, message: `abilityCatalog.abilities exceeds the limit of ${MAX_CATALOG_ABILITIES} entries.` }
  }
  const abilities: string[] = []
  for (const item of obj.abilities) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, message: "Every entry in abilityCatalog.abilities must be a non-empty string." }
    }
    abilities.push(item.trim())
  }

  const focusProfiles: Record<string, readonly string[]> = {}
  if (obj.focusProfiles !== undefined) {
    if (!obj.focusProfiles || typeof obj.focusProfiles !== "object" || Array.isArray(obj.focusProfiles)) {
      return { ok: false, message: "abilityCatalog.focusProfiles must be an object mapping profile names to string arrays." }
    }
    const entries = Object.entries(obj.focusProfiles as Record<string, unknown>)
    if (entries.length > MAX_CATALOG_PROFILES) {
      return { ok: false, message: `abilityCatalog.focusProfiles exceeds the limit of ${MAX_CATALOG_PROFILES} profiles.` }
    }
    for (const [profileName, rawList] of entries) {
      if (!profileName.trim() || !Array.isArray(rawList)) {
        return { ok: false, message: `abilityCatalog.focusProfiles["${profileName}"] must be an array of non-empty strings.` }
      }
      const list: string[] = []
      for (const entry of rawList) {
        if (typeof entry !== "string" || !entry.trim()) {
          return { ok: false, message: `Every ability in abilityCatalog.focusProfiles["${profileName}"] must be a non-empty string.` }
        }
        list.push(entry.trim())
      }
      focusProfiles[profileName.trim()] = list
    }
  }
  return { ok: true, catalog: { abilities, focusProfiles } }
}

export function parseVerificationList(
  raw: unknown,
):
  | { readonly ok: true; readonly items: Array<{ check: string; status?: VerificationStatus }> }
  | { readonly ok: false; readonly message: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, message: "verification must be an array." }
  }
  const items: Array<{ check: string; status?: VerificationStatus }> = []
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      items.push({ check: item.trim() })
    } else if (item && typeof item === "object" && typeof (item as Record<string, unknown>).check === "string") {
      const entry = item as Record<string, unknown>
      items.push({
        check: (entry.check as string).trim(),
        ...(typeof entry.status === "string" ? { status: entry.status as VerificationStatus } : {}),
      })
    } else {
      return { ok: false, message: "Each verification check must be a non-empty string or check object." }
    }
  }
  return { ok: true, items }
}
