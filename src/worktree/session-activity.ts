import { mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { xdgStateHome } from "@cmoniq/cmoniq-config"

/**
 * The sign of life of a session (SRQ-RAT-152).
 *
 * The cleanup of the worktrees runs in a process of its own and sees no session, and the record of
 * a session stands still while its agent only reads. So every message and every tool call of a
 * session leaves its time here: one empty file per session, whose time of change is the last thing
 * that the session did. The end of the session takes the file away.
 */

/** The state folder that holds the signs of life of the sessions. */
export function defaultSessionActivityDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdgStateHome(env), "rattorney", "session-activity")
}

function activityFile(stateDir: string, sessionId: string): string {
  return join(stateDir, encodeURIComponent(sessionId))
}

/** Note that a session does something at this moment. */
export function noteSessionActivity(stateDir: string, sessionId: string, nowMs = Date.now()): void {
  const file = activityFile(stateDir, sessionId)
  const now = new Date(nowMs)
  try {
    utimesSync(file, now, now)
  } catch {
    // The first sign of life of the session: the file does not exist yet.
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(file, "", "utf8")
    utimesSync(file, now, now)
  }
}

/** Forget a session that has ended. */
export function forgetSessionActivity(stateDir: string, sessionId: string): void {
  rmSync(activityFile(stateDir, sessionId), { force: true })
}

/** Forget the sessions that did nothing for `maxAgeMs`: a session that breaks off never reports its end. */
export function forgetIdleSessions(stateDir: string, maxAgeMs: number, nowMs = Date.now()): void {
  let names: string[]
  try {
    names = readdirSync(stateDir)
  } catch {
    return
  }
  for (const name of names) {
    const idle = idleMsOf(join(stateDir, name), nowMs)
    if (idle !== undefined && idle >= maxAgeMs) rmSync(join(stateDir, name), { force: true })
  }
}

/** How long ago a session last did something; `undefined` for a session that has ended or left no sign. */
export function readSessionIdleMs(stateDir: string, sessionId: string, nowMs = Date.now()): number | undefined {
  return idleMsOf(activityFile(stateDir, sessionId), nowMs)
}

function idleMsOf(file: string, nowMs: number): number | undefined {
  const lastMs = statSync(file, { throwIfNoEntry: false })?.mtimeMs
  // A time in the future comes from a clock that was set back: the session counts as active.
  return lastMs === undefined ? undefined : Math.max(0, nowMs - lastMs)
}
