/**
 * Lightweight per-session warning store that survives `cli-daemon` and hook-per-process
 * respawns so one-time guard advisories (`main` branch, primary checkout; `SRQ-RAT-002`) and the
 * notices about parallel work (`SRQ-RAT-225`) never repeat mid-session.
 *
 * Keeps an in-memory map for long-lived hosts and mirrors markers to `stateDir` when wired,
 * failing open on any filesystem or parse error.
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** One-time per-session warnings tracked across hook invocations: guards, parallel claims, and focus advisories. */
export type SessionWarningKind =
  | "main"
  | "checkout"
  | `${typeof PARALLEL_PREFIX}${string}`
  | `${typeof FOCUS_PREFIX}${string}`

const PARALLEL_PREFIX = "parallel:"
const FOCUS_PREFIX = "focus:"

const SESSION_DIGEST_HEX_LEN = 20

/** Resolve default XDG state directory for persisted per-session warning markers. */
export function defaultSessionWarningStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgState = env["XDG_STATE_HOME"]?.trim()
  const base = xdgState || join(env["HOME"]?.trim() || homedir(), ".local", "state")
  return join(base, "rattorney", "session-warnings")
}

function markerPath(stateDir: string, sessionId: string): string {
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, SESSION_DIGEST_HEX_LEN)
  return join(stateDir, `${digest}.json`)
}

function readPersistedKinds(stateDir: string, sessionId: string): Set<SessionWarningKind> {
  const file = markerPath(stateDir, sessionId)
  if (!existsSync(file)) return new Set()
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { kinds?: unknown }
    if (!Array.isArray(parsed.kinds)) return new Set()
    const out = new Set<SessionWarningKind>()
    for (const item of parsed.kinds) {
      if (item === "main" || item === "checkout") out.add(item)
      else if (typeof item === "string" && (item.startsWith(PARALLEL_PREFIX) || item.startsWith(FOCUS_PREFIX))) {
        out.add(item as SessionWarningKind)
      }
    }
    return out
  } catch {
    return new Set()
  }
}

/** Per-session warning tracker backed by memory and optional disk persistence. */
export interface SessionWarningStore {
  has(sessionId: string, kind: SessionWarningKind): boolean
  mark(sessionId: string, kind: SessionWarningKind): void
  clear(sessionId: string): void
}

/** Build a per-session warning tracker; persists to `stateDir` when supplied. */
export function createSessionWarningStore(stateDir?: string): SessionWarningStore {
  const memory = new Map<string, Set<SessionWarningKind>>()

  const load = (sessionId: string): Set<SessionWarningKind> => {
    let set = memory.get(sessionId)
    if (!set) {
      set = stateDir ? readPersistedKinds(stateDir, sessionId) : new Set()
      memory.set(sessionId, set)
    }
    return set
  }

  return {
    has(sessionId, kind) {
      return load(sessionId).has(kind)
    },
    mark(sessionId, kind) {
      const set = load(sessionId)
      if (set.has(kind)) return
      set.add(kind)
      if (!stateDir) return
      try {
        mkdirSync(stateDir, { recursive: true })
        writeFileSync(markerPath(stateDir, sessionId), JSON.stringify({ kinds: [...set].sort() }), "utf8")
      } catch {
        // Unwritable state directory: retain in-memory deduplication and fail open.
      }
    },
    clear(sessionId) {
      memory.delete(sessionId)
      if (!stateDir) return
      try {
        rmSync(markerPath(stateDir, sessionId), { force: true })
      } catch {
        // Best-effort cleanup.
      }
    },
  }
}
