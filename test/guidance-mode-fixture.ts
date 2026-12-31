import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../src/cli/main.js"
import { RATTORNEY_CONTRIBUTION_CONTRACT_VERSION } from "../src/guidance/contract-contributions.js"
import type { Store } from "../src/store/types.js"
import { captureStreams } from "./cli-capture.js"

/**
 * Loopback guidance-service modes and isolated environment runners for §3 parity tests (`t-79e6c4`).
 *
 * Models the four rizzstructions availability states (`connected`, `absent`, `interrupted`,
 * `reconnected`) and restores process environment and cwd cleanly after every invocation.
 */

export const PARITY_PROGRAM = "claude-code"

export const GUIDANCE_MODES = ["connected", "absent", "interrupted", "reconnected"] as const
export type GuidanceMode = (typeof GUIDANCE_MODES)[number]

/** Running loopback guidance endpoint controlled per parity mode. */
export interface GuidanceEndpoint {
  readonly mode: GuidanceMode
  readonly env: NodeJS.ProcessEnv
  readonly publications: Array<Record<string, unknown>>
  close(): Promise<void>
}

export interface EnvPatch {
  readonly [key: string]: string | undefined
}

/** Temporarily apply process environment keys and always restore exact prior values. */
export async function runWithEnvironment<T>(patch: EnvPatch, fn: () => Promise<T> | T): Promise<T> {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(patch)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, previous] of saved.entries()) {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  }
}

/** Run `runCli` capturing stdout/stderr under an explicit environment and optional working directory. */
export async function runCliWithEnvironment(
  argv: readonly string[],
  store: Store,
  envPatch: EnvPatch,
  cwd?: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return await runWithEnvironment(envPatch, async () => {
    const previousCwd = process.cwd()
    const capture = captureStreams()
    if (cwd) process.chdir(cwd)
    try {
      const code = await runCli([...argv], store)
      return {
        code,
        stdout: capture.stdout.join(""),
        stderr: capture.stderr.join(""),
      }
    } finally {
      if (cwd) process.chdir(previousCwd)
      capture.restore()
    }
  })
}

/** Allocate and immediately close a loopback port to obtain a deterministic unreachable URL. */
export async function allocateClosedLoopbackUrl(): Promise<string> {
  const server = createServer((_req, res) => res.end())
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  return `http://127.0.0.1:${port}`
}

/** Write a rizzstructions `service.json` discovery file advertising contribution contract v1. */
export function writeServiceDiscoveryFile(stateDir: string, url: string): void {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(
    join(stateDir, "service.json"),
    JSON.stringify({
      url,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      contributionContract: RATTORNEY_CONTRIBUTION_CONTRACT_VERSION,
    }),
  )
}

/** Start a loopback HTTP guidance server speaking the `POST /state` + `GET /state` contract. */
async function startLoopbackGuidanceServer(): Promise<{
  readonly server: Server
  readonly url: string
  readonly publications: Array<Record<string, unknown>>
  close(): Promise<void>
}> {
  const publications: Array<Record<string, unknown>> = []
  const stateValues = new Map<string, Record<string, unknown>>()

  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/state") {
      const chunks: Buffer[] = []
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        publications.push(parsed)
        if (typeof parsed.namespace === "string") {
          const key = `${String(parsed.program ?? "")}/${String(parsed.session ?? "")}/${parsed.namespace}`
          stateValues.set(key, (parsed.value as Record<string, unknown>) ?? {})
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
      })
      return
    }
    if (req.method === "GET" && req.url?.startsWith("/state")) {
      const query = new URL(req.url, "http://127.0.0.1").searchParams
      const key = `${query.get("program") ?? ""}/${query.get("session") ?? ""}/${query.get("namespace") ?? ""}`
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, value: stateValues.get(key) }))
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: false }))
  })

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  const port = (server.address() as AddressInfo).port
  const url = `http://127.0.0.1:${port}`
  let closed = false
  return {
    server,
    url,
    publications,
    close: async () => {
      if (closed) return
      closed = true
      server.closeIdleConnections?.()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

/**
 * Prepare a guidance endpoint representing one of the §3 availability states:
 * - `connected`: reachable service advertising `contributionContract: 1`.
 * - `absent`: empty state dir with no `service.json`.
 * - `interrupted`: service started, registered, then closed mid-session.
 * - `reconnected`: service started, closed mid-session, then restarted and rediscovered.
 */
export async function createGuidanceEndpoint(mode: GuidanceMode): Promise<GuidanceEndpoint> {
  const dir = mkdtempSync(join(tmpdir(), `rattorney-parity-guidance-${mode}-`))
  const stateDir = join(dir, "rizz-state")
  mkdirSync(stateDir, { recursive: true })

  let activeServer: Awaited<ReturnType<typeof startLoopbackGuidanceServer>> | undefined
  const emptyPublications: Array<Record<string, unknown>> = []

  if (mode === "connected") {
    activeServer = await startLoopbackGuidanceServer()
    writeServiceDiscoveryFile(stateDir, activeServer.url)
  } else if (mode === "interrupted") {
    const initial = await startLoopbackGuidanceServer()
    writeServiceDiscoveryFile(stateDir, initial.url)
    await initial.close()
  } else if (mode === "reconnected") {
    const initial = await startLoopbackGuidanceServer()
    writeServiceDiscoveryFile(stateDir, initial.url)
    await initial.close()
    activeServer = await startLoopbackGuidanceServer()
    writeServiceDiscoveryFile(stateDir, activeServer.url)
  }

  const env: NodeJS.ProcessEnv = {
    RIZZSTRUCTIONS_STATE_DIR: stateDir,
    RIZZSTRUCTIONS_SERVICE_URL: undefined,
    RIZZSTRUCTIONS_CONTRIBUTION_CONTRACT: undefined,
    RATTORNEY_PROGRAM: PARITY_PROGRAM,
    RATTORNEY_CONTRACT_PUBLISH: undefined,
  }

  return {
    mode,
    env,
    get publications() {
      return activeServer ? activeServer.publications : emptyPublications
    },
    close: async () => {
      if (activeServer) await activeServer.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
