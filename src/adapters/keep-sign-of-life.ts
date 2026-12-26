import type { Event } from "@cmoniq/cmoniq-ide-adapter"
import { forgetSessionActivity, noteSessionActivity } from "../worktree/session-activity.js"
import { endsOnlyTheTurn } from "./handle-session-end.js"

/**
 * Tell the worktree cleanup that the session of an event is running, or that it has ended
 * (SRQ-RAT-152).
 *
 * The end of a turn does not end the session: Antigravity reports one after every answer.
 */
export function keepSignOfLife(stateDir: string, event: Event): void {
  if (event.kind !== "session.end") noteSessionActivity(stateDir, event.sessionId)
  else if (!endsOnlyTheTurn(event.ide, event.reason)) forgetSessionActivity(stateDir, event.sessionId)
}
