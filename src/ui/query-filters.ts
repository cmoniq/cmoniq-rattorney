import {
  EFFECTIVE_TASK_STATUSES,
  isEffectiveTaskStatus,
  type EffectiveTaskStatus,
} from "../core/task-classification.js"
import { validateHandoffToFilter, validateHostFilter } from "../core/task-handoff.js"
import { ALL_TASK_STATUSES, type TaskStatus } from "../core/work-model.js"
import type { TaskAnalyticsFilter } from "./task-analytics.js"
import type { TaskOverviewFilter } from "./task-overview-model.js"

const VALID_STATUSES = new Set<string>(ALL_TASK_STATUSES)

function parseBoolParam(raw: string | null): boolean {
  if (!raw) return false
  const lower = raw.trim().toLowerCase()
  return lower === "1" || lower === "true" || lower === "yes"
}

/** Parse and validate query parameters for `GET /api/tasks`. */
export function parseOverviewFilter(
  params: URLSearchParams,
): { ok: true; filter: TaskOverviewFilter } | { ok: false; detail: string } {
  const rawStatuses = params.get("status")?.trim()
  let statuses: TaskStatus[] | undefined
  if (rawStatuses) {
    const parsed: TaskStatus[] = []
    for (const part of rawStatuses.split(",")) {
      const value = part.trim()
      if (!value) continue
      if (!VALID_STATUSES.has(value)) {
        return { ok: false, detail: `Unknown task status "${value}". Valid statuses: ${ALL_TASK_STATUSES.join(", ")}.` }
      }
      parsed.push(value as TaskStatus)
    }
    if (parsed.length > 0) statuses = parsed
  }

  const rawEffective = params.get("effective")?.trim()
  let effectiveStatuses: EffectiveTaskStatus[] | undefined
  if (rawEffective) {
    const parsed: EffectiveTaskStatus[] = []
    for (const part of rawEffective.split(",")) {
      const value = part.trim()
      if (!value) continue
      if (!isEffectiveTaskStatus(value)) {
        return {
          ok: false,
          detail: `Unknown effective task status "${value}". Valid statuses: ${EFFECTIVE_TASK_STATUSES.join(", ")}.`,
        }
      }
      parsed.push(value)
    }
    if (parsed.length > 0) effectiveStatuses = parsed
  }

  const project = params.get("project")?.trim() || undefined
  const chain = params.get("chain")?.trim() || undefined
  const rawTags = [...params.getAll("tag"), ...params.getAll("tags")]
    .flatMap((part) => part.split(","))
    .map((part) => part.trim())
    .filter(Boolean)
  const tags = rawTags.length > 0 ? [...new Set(rawTags)] : undefined
  const model = params.get("model")?.trim() || undefined
  const rawHandoffTo = params.get("handoffTo") ?? params.get("handoff_to")
  const handoffTo = rawHandoffTo !== null ? validateHandoffToFilter(rawHandoffTo) : { ok: true as const }
  if (!handoffTo.ok) return { ok: false, detail: handoffTo.detail }
  const rawHost = params.get("host")
  const host = rawHost !== null ? validateHostFilter(rawHost) : { ok: true as const }
  if (!host.ok) return { ok: false, detail: host.detail }
  const query = params.get("q")?.trim() || undefined
  const activeOnly = parseBoolParam(params.get("active"))
  const readyOnly = parseBoolParam(params.get("ready"))
  const batchOnly = parseBoolParam(params.get("batch"))
  const includeAuditPlans =
    parseBoolParam(params.get("includeAuditPlans")) || parseBoolParam(params.get("all"))

  return {
    ok: true,
    filter: {
      ...(project ? { project } : {}),
      ...(statuses ? { statuses } : {}),
      ...(effectiveStatuses ? { effectiveStatuses } : {}),
      ...(chain ? { chain } : {}),
      ...(tags ? { tags } : {}),
      ...(model ? { model } : {}),
      ...(handoffTo.value ? { handoffTo: handoffTo.value } : {}),
      ...(host.value ? { host: host.value } : {}),
      ...(query ? { query } : {}),
      ...(activeOnly ? { activeOnly: true } : {}),
      ...(readyOnly ? { readyOnly: true } : {}),
      ...(batchOnly ? { batchOnly: true } : {}),
      ...(includeAuditPlans ? { includeAuditPlans: true } : {}),
    },
  }
}

/** Parse and validate query parameters for `GET /api/analytics`. */
export function parseAnalyticsFilter(
  params: URLSearchParams,
): { ok: true; filter: TaskAnalyticsFilter } | { ok: false; detail: string } {
  const project = params.get("project")?.trim() || undefined
  const chain = params.get("chain")?.trim() || undefined
  const includeAuditPlans =
    parseBoolParam(params.get("includeAuditPlans")) || parseBoolParam(params.get("all"))
  const rawDays = params.get("days")?.trim().toLowerCase()
  let days: number | "all" | undefined
  if (rawDays) {
    if (rawDays === "all") {
      days = "all"
    } else {
      const parsed = Number(rawDays)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
        return { ok: false, detail: `Invalid days value "${rawDays}". Pass a positive integer (1..3650) or "all".` }
      }
      days = parsed
    }
  }
  return {
    ok: true,
    filter: {
      ...(project ? { project } : {}),
      ...(chain ? { chain } : {}),
      ...(includeAuditPlans ? { includeAuditPlans: true } : {}),
      ...(days !== undefined ? { days } : {}),
    },
  }
}
