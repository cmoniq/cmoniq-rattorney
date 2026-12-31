import { statSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import {
  defaultSpawnDetached,
  type IdeLauncherOptions,
} from "./ide-launcher.js"
import {
  IDE_SPECS,
  isLaunchIdeId,
  SUPPORTED_LAUNCH_IDE_IDS,
  type LaunchIdeId,
} from "./launch-args.js"
import { readUiLaunchConfig } from "./launch-cwd.js"
import {
  findExecutable,
  prepareTerminalLaunch,
  resolveTerminal,
  terminalNotFoundDetail,
} from "./launch-terminal.js"

const MAX_RESUME_BODY_BYTES = 16 * 1024
const MAX_RESUME_PROMPT_CHARS = 8_000
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/

export type ResumeSessionResult =
  | {
      readonly ok: true
      readonly ide: LaunchIdeId
      readonly label: string
      readonly sessionId: string
      readonly cwd: string
      readonly terminal: string
      readonly pid?: number
    }
  | {
      readonly ok: false
      readonly status: number
      readonly error: string
      readonly detail: string
      readonly recovery: string
    }

/** Normalize IDE strings stored on message records (e.g. `agy`, `claude`) to canonical `LaunchIdeId`. */
export function normalizeSessionIdeId(raw: string | undefined): LaunchIdeId | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (isLaunchIdeId(lower)) return lower
  if (lower === "claude") return "claude-code"
  if (lower === "agy") return "antigravity"
  return undefined
}

/** Build argv-only resume flags for attaching an agentic IDE to an existing session id (with optional reply prompt). */
export function buildResumeSessionArgs(
  ideId: LaunchIdeId,
  sessionId: string,
  cwd: string,
  prompt?: string,
): readonly string[] {
  const cleanPrompt = prompt?.trim() || undefined
  switch (ideId) {
    case "opencode":
      return cleanPrompt ? ["--session", sessionId, "--prompt", cleanPrompt, cwd] : ["--session", sessionId, cwd]
    case "claude-code":
      return cleanPrompt ? ["--resume", sessionId, cleanPrompt] : ["--resume", sessionId]
    case "antigravity":
      return cleanPrompt ? ["--conversation", sessionId, "--prompt-interactive", cleanPrompt] : ["--conversation", sessionId]
    case "codex":
      return cleanPrompt ? ["resume", sessionId, cleanPrompt] : ["resume", sessionId]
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

/** Read and validate a `POST /api/launch/session` JSON payload (`{ sessionId, ide?, prompt? }`). */
export async function readResumeSessionBody(
  req: IncomingMessage,
): Promise<
  | { readonly ok: true; readonly sessionId: string; readonly ide?: string; readonly prompt?: string }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly detail: string }
> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_RESUME_BODY_BYTES) {
      return { ok: false, status: 413, error: "payload_too_large", detail: "Resume request body exceeds 16 KB." }
    }
    chunks.push(buf)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return { ok: false, status: 400, error: "invalid_json", detail: "Request body must be valid JSON." }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: "invalid_payload", detail: "Request body must be a JSON object." }
  }
  const obj = parsed as Record<string, unknown>
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : ""
  if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId)) {
    return {
      ok: false,
      status: 400,
      error: "invalid_session_id",
      detail: "A valid non-flag sessionId is required to resume a session.",
    }
  }
  const ide = typeof obj.ide === "string" && obj.ide.trim() ? obj.ide.trim() : undefined
  let prompt: string | undefined
  if (obj.prompt !== undefined) {
    if (typeof obj.prompt !== "string") {
      return { ok: false, status: 400, error: "invalid_prompt", detail: "Field `prompt` must be a string." }
    }
    if (obj.prompt.includes("\0")) {
      return { ok: false, status: 400, error: "invalid_prompt", detail: "Field `prompt` cannot contain NUL bytes." }
    }
    const trimmedPrompt = obj.prompt.trim()
    if (trimmedPrompt.length > MAX_RESUME_PROMPT_CHARS) {
      return {
        ok: false,
        status: 400,
        error: "invalid_prompt",
        detail: `Field \`prompt\` exceeds ${MAX_RESUME_PROMPT_CHARS} characters.`,
      }
    }
    if (trimmedPrompt) prompt = trimmedPrompt
  }
  return { ok: true, sessionId, ...(ide ? { ide } : {}), ...(prompt ? { prompt } : {}) }
}

/** Spawn a detached interactive terminal attaching the target IDE to an existing rattorney session. */
export function resumeSessionInIde(
  input: {
    readonly sessionId: string
    readonly ideId: LaunchIdeId
    readonly repoDir?: string
    readonly prompt?: string
  },
  options: IdeLauncherOptions = {},
): ResumeSessionResult {
  if (!SAFE_SESSION_ID_RE.test(input.sessionId)) {
    return {
      ok: false,
      status: 400,
      error: "invalid_session_id",
      detail: `Refused unsafe session id "${input.sessionId}".`,
      recovery: "Provide a valid rattorney session identifier.",
    }
  }

  const env = options.env ?? process.env
  const config = options.config ?? readUiLaunchConfig(env)
  if (config.enabled === false) {
    return {
      ok: false,
      status: 403,
      error: "launcher_disabled",
      detail: "IDE session launching is disabled in rattorney configuration.",
      recovery: "Remove ui.launch.enabled=false from ~/.config/rattorney/config.json to re-enable it.",
    }
  }

  const spec = IDE_SPECS.find((entry) => entry.id === input.ideId)
  if (!spec) {
    return {
      ok: false,
      status: 400,
      error: "unknown_ide",
      detail: `Unsupported IDE "${String(input.ideId)}".`,
      recovery: `Choose one of: ${SUPPORTED_LAUNCH_IDE_IDS.join(", ")}.`,
    }
  }

  const platform = options.platform ?? process.platform
  const resolveBinary = options.resolveBinary ?? ((cmd, e) => findExecutable(cmd, e, platform))
  const terminal = resolveTerminal(config, env, resolveBinary, platform)
  if (!terminal) {
    return {
      ok: false,
      status: 422,
      error: "terminal_not_found",
      detail: terminalNotFoundDetail(platform),
      recovery: "Install a supported terminal emulator or set ui.launch.terminal in ~/.config/rattorney/config.json.",
    }
  }

  const override = config.ides?.[spec.id]
  const ideCommand = override?.command ?? spec.defaultCommand
  const ideBinary = resolveBinary(ideCommand, env)
  if (!ideBinary) {
    return {
      ok: false,
      status: 422,
      error: "ide_not_found",
      detail: `Could not locate executable "${ideCommand}" for ${spec.label}.`,
      recovery: `Ensure "${ideCommand}" is installed on PATH or set ui.launch.ides.${spec.id}.command in config.json.`,
    }
  }

  const cwd = isExistingDir(input.repoDir)
    ? input.repoDir
    : isExistingDir(config.default_cwd)
      ? config.default_cwd
      : isExistingDir(options.workspaceRoot)
        ? options.workspaceRoot
        : process.cwd()

  const ideArgs = [
    ...(override?.extra_args ?? []),
    ...buildResumeSessionArgs(spec.id, input.sessionId, cwd, input.prompt),
  ]
  const prepared = prepareTerminalLaunch({
    terminal,
    cwd,
    ideBinary,
    ideArgs,
    env,
    resolveBinary,
    platform,
    ...(options.nodeBinary ? { nodeBinary: options.nodeBinary } : {}),
  })

  const spawner = options.spawnProcess ?? defaultSpawnDetached
  try {
    const spawned = spawner({
      binary: prepared.binary,
      args: prepared.args,
      cwd,
      env,
    })
    return {
      ok: true,
      ide: spec.id,
      label: spec.label,
      sessionId: input.sessionId,
      cwd,
      terminal: terminal.name,
      ...(spawned.pid !== undefined ? { pid: spawned.pid } : {}),
    }
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: "launch_failed",
      detail: err instanceof Error ? err.message : String(err),
      recovery: `Verify that "${terminal.name}" can open a window in the current desktop session.`,
    }
  }
}
