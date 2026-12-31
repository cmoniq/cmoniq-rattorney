import type { TaskClaim, TaskReservation } from "./work-model.js"

/** Whether a claim still holds a valid, unexpired lease. */
export function isClaimActive(claim: TaskClaim | undefined, nowMs: number): boolean {
  if (!claim) return false
  const expiry = Date.parse(claim.leaseExpiresAt)
  return !Number.isNaN(expiry) && expiry > nowMs
}

/** Whether a reservation still holds its task. */
export function isReservationActive(
  reservation: TaskReservation | undefined,
  nowMs: number,
): reservation is TaskReservation {
  return reservation !== undefined && Date.parse(reservation.expiresAt) > nowMs
}

function dateStamp(date: Date | string): string {
  if (typeof date === "string") return date.trim()
  return date.toISOString().slice(0, 10)
}

function slugify(slug: string): string {
  return slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/** The moment of a creation as a part of an id: UTC to the millisecond, `:` and `.` as dashes. */
function momentStamp(moment: Date): string {
  return moment.toISOString().replace(/[:.]/g, "-")
}

/** Build the id of a task: `task:<moment>-<slug>`. */
export function makeTaskId(moment: Date, slug: string): string {
  return `task:${momentStamp(moment)}-${slugify(slug)}`
}

/** Build the id of an incident: `inc:<date>-<slug>`. */
export function makeIncidentId(date: Date | string, slug: string): string {
  return `inc:${dateStamp(date)}-${slugify(slug)}`
}
