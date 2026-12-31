import { statSync } from "node:fs"
import {
  isSafeLiveSessionId,
  type AgenticIde,
  type LocalLiveSessionCapability,
  type LocalLiveSessionsSnapshot,
  type LocalSessionHint,
} from "@cmoniq/cmoniq-ide-adapter"
import type { MessageRecord } from "../core/model.js"
import { defaultSpawnDetached, type IdeLauncherOptions } from "./ide-launcher.js"
import { readUiLaunchConfig } from "./launch-cwd.js"
import { normalizeSessionIdeId } from "./launch-session.js"
import { findExecutable, prepareTerminalLaunch, resolveTerminal, terminalNotFoundDetail } from "./launch-terminal.js"

/** Sanitized per-session local live control summary sent to the browser UI (keeps X11 window IDs server-side). */
export interface LocalSessionControlSummary {
  readonly running: boolean
  readonly mode?: LocalLiveSessionCapability["mode"]
  readonly status?: LocalLiveSessionCapability["status"]
  readonly canFocus: boolean
  readonly focusKind?: LocalLiveSessionCapability["focusKind"]
  readonly windowTitle?: string
  readonly sharedTerminalWindow?: boolean
  readonly canMessage: boolean
  readonly messageKind?: LocalLiveSessionCapability["messageKind"]
  readonly unsupportedMessageReason?: string
}

export function toControlSummary(cap: LocalLiveSessionCapability | undefined): LocalSessionControlSummary | undefined {
  if (!cap) return undefined
  return {
    running: cap.running,
    ...(cap.mode ? { mode: cap.mode } : {}),
    ...(cap.status ? { status: cap.status } : {}),
    canFocus: cap.canFocus,
    ...(cap.focusKind ? { focusKind: cap.focusKind } : {}),
    ...(cap.windowTitle ? { windowTitle: cap.windowTitle } : {}),
    ...(cap.sharedTerminalWindow ? { sharedTerminalWindow: true } : {}),
    canMessage: cap.canMessage,
    ...(cap.messageKind ? { messageKind: cap.messageKind } : {}),
    ...(cap.unsupportedMessageReason ? { unsupportedMessageReason: cap.unsupportedMessageReason } : {}),
  }
}

function isExistingDir(path: string | undefined): path is string {
  if (!path) return false
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function readIdePidFromRecord(record: MessageRecord): number | undefined {
  const fields = record.fields as Record<string, unknown> | undefined
  const raw = fields?.idePid
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : undefined
}

/** Derive `ide-adapter` local discovery hints from stored rattorney message records. */
export function extractLocalSessionHints(messages: readonly MessageRecord[]): LocalSessionHint[] {
  const bySession = new Map<string, LocalSessionHint>()
  for (const msg of messages) {
    const ide = normalizeSessionIdeId(msg.ide)
    if (!ide || !msg.session || !isSafeLiveSessionId(msg.session)) continue
    const idePid = readIdePidFromRecord(msg)
    const title = msg.requests?.[0]?.reading?.title?.trim() || undefined
    const existing = bySession.get(msg.session)
    bySession.set(msg.session, {
      sessionId: msg.session,
      ide,
      ...(idePid !== undefined ? { idePid } : existing?.idePid !== undefined ? { idePid: existing.idePid } : {}),
      ...(title ? { title } : existing?.title ? { title: existing.title } : {}),
      ...(msg.repo ? { cwd: msg.repo } : existing?.cwd ? { cwd: existing.cwd } : {}),
    })
  }
  return [...bySession.values()]
}

export function mapLiveControlFailureStatus(code: string): number {
  if (code === "invalid_session_id" || code === "invalid_message") return 400
  if (code === "binary_not_found") return 422
  return 409
}

export function emptyLocalLiveSnapshot(nowMs: number): LocalLiveSessionsSnapshot {
  return {
    inspectedAt: new Date(nowMs).toISOString(),
    wmctrlAvailable: false,
    sessions: [],
    bySessionId: {},
    availability: {
      opencode: { binaryAvailable: false, daemonReachable: false },
      "claude-code": { binaryAvailable: false },
      codex: { binaryAvailable: false },
      antigravity: { binaryAvailable: false },
    },
  }
}

/** Spawn an `ide-adapter` terminal-attach specification via rattorney's portable terminal launcher. */
export function spawnTerminalAttach(
  launcherOptions: IdeLauncherOptions,
  attach: {
    readonly binary: string
    readonly args: readonly string[]
    readonly cwd?: string
    readonly label: string
    readonly ide: AgenticIde
    readonly sessionId: string
    readonly detail: string
  },
) {
  const env = launcherOptions.env ?? process.env
  const config = launcherOptions.config ?? readUiLaunchConfig(env)
  const platform = launcherOptions.platform ?? process.platform
  const resolveBinary = launcherOptions.resolveBinary ?? ((cmd, e) => findExecutable(cmd, e, platform))
  const terminal = resolveTerminal(config, env, resolveBinary, platform)
  if (!terminal) {
    return { ok: false as const, status: 422, error: "terminal_not_found", detail: terminalNotFoundDetail(platform) }
  }
  const cwd = isExistingDir(attach.cwd)
    ? attach.cwd
    : isExistingDir(config.default_cwd)
      ? config.default_cwd
      : isExistingDir(launcherOptions.workspaceRoot)
        ? launcherOptions.workspaceRoot
        : process.cwd()
  const prepared = prepareTerminalLaunch({
    terminal,
    cwd,
    ideBinary: attach.binary,
    ideArgs: attach.args,
    env,
    resolveBinary,
    platform,
    ...(launcherOptions.nodeBinary ? { nodeBinary: launcherOptions.nodeBinary } : {}),
  })
  const spawner = launcherOptions.spawnProcess ?? defaultSpawnDetached
  const spawned = spawner({ binary: prepared.binary, args: prepared.args, cwd, env })
  return {
    ok: true as const,
    method: "terminal-attach" as const,
    ide: attach.ide,
    sessionId: attach.sessionId,
    label: attach.label,
    terminal: terminal.name,
    cwd,
    detail: attach.detail,
    ...(spawned.pid !== undefined ? { pid: spawned.pid } : {}),
  }
}
