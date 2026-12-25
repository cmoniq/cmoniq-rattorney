import { readFileSync } from "node:fs"
import { join } from "node:path"
import { detectAgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import type { PublishedFocusState } from "./task-focus.js"

/**
 * Best-effort publisher of session focus state to the rizzstructions service.
 *
 * Lives in `core/` so `WorkEngine` can publish focus-step activations and explicit unloads
 * from every entry point (CLI, MCP, OpenCode, direct API) without depending on `adapters/`.
 * Preserves any existing fields in the `contract` namespace on the service.
 */

const CONTRACT_NAMESPACE = "contract"
const DEFAULT_TIMEOUT_MS = 1000

/** The program the sessions of rattorney belong to when nothing else names one. */
const DEFAULT_PROGRAM = "opencode"

/**
 * The program the published sessions belong to: the one the environment names, else the agentic
 * IDE this process runs in. The service keeps the state of a session per program, so every
 * publisher has to name the same one.
 */
export function publishingProgram(env: NodeJS.ProcessEnv, probeProcessTree: boolean): string {
  return env.RATTORNEY_PROGRAM?.trim() || detectAgenticIde(env, { probeProcessTree }) || DEFAULT_PROGRAM
}

/** Publish a session's active or explicitly unloaded focus state to rizzstructions. */
export async function publishFocusToRizzstructions(
  session: string,
  focus: PublishedFocusState,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<void> {
  if (env.RATTORNEY_CONTRACT_PUBLISH?.trim().toLowerCase() === "off") return
  const url = serviceUrl(env)
  if (!url) return
  const program = publishingProgram(env, env === process.env)
  try {
    const existing = await readExistingContractValue(url, program, session, timeoutMs)
    const value: Record<string, unknown> = {
      ...(existing ?? {}),
      focus,
    }
    await fetchWithTimeout(`${url}/state`, timeoutMs, {
      program,
      session,
      namespace: CONTRACT_NAMESPACE,
      value,
    })
  } catch {
    // Publication is best-effort; never block task transitions when rizzstructions is down.
  }
}

function serviceUrl(env: NodeJS.ProcessEnv): string | undefined {
  const dir = serviceStateDir(env)
  if (!dir) return undefined
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "service.json"), "utf8")) as {
      url?: string
      pid?: number
    }
    if (typeof parsed.url !== "string" || !parsed.url) return undefined
    if (typeof parsed.pid === "number" && parsed.pid > 0 && !isProcessAlive(parsed.pid)) return undefined
    return parsed.url.replace(/\/$/, "")
  } catch {
    return undefined
  }
}

function serviceStateDir(env: NodeJS.ProcessEnv): string | undefined {
  const state = env.RIZZSTRUCTIONS_STATE_DIR?.trim()
  if (state) return state
  const xdg = env.XDG_STATE_HOME?.trim()
  if (xdg) return join(xdg, "rizzstructions")
  const home = env.HOME?.trim()
  if (home) return join(home, ".local", "state", "rizzstructions")
  return undefined
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function readExistingContractValue(
  url: string,
  program: string,
  session: string,
  timeoutMs: number,
): Promise<Record<string, unknown> | undefined> {
  const query = new URLSearchParams({ program, session, namespace: CONTRACT_NAMESPACE })
  const response = await fetchWithTimeout(`${url}/state?${query.toString()}`, timeoutMs)
  if (!response?.ok) return undefined
  const body = (await response.json()) as { value?: unknown }
  if (typeof body.value === "object" && body.value !== null && !Array.isArray(body.value)) {
    return body.value as Record<string, unknown>
  }
  return undefined
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  body?: Record<string, unknown>,
): Promise<Response | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      method: body ? "POST" : "GET",
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    })
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
