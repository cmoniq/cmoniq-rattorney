import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeAbilityCatalog } from "@cmoniq/cmoniq-ide-adapter"
import { rizzplayPath, writeStoredRizzplay, type Rizzplay } from "@cmoniq/cmoniq-rizzler"
import {
  bundledRattorneyRizzplayPath,
  RATTORNEY_CONTRIBUTION_CONTRACT_VERSION,
} from "../src/guidance/contract-contributions.js"
import { PARITY_PROGRAM, writeServiceDiscoveryFile } from "./guidance-mode-fixture.js"

/**
 * Live `rizzstructions` service harness for mid-session disconnect, unsupported-hook,
 * and reconnection parity tests (`t-79e6c4`).
 */

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
export const RIZZSTRUCTIONS_DIST_ENTRY = resolve(THIS_DIR, "../../../rizzstructions/dist/src/index.js")

export interface LiveRizzstructionsHarness {
  readonly env: NodeJS.ProcessEnv
  readonly configDir: string
  readonly stateDir: string
  url: string
  restart(): Promise<void>
  stop(): Promise<void>
  cleanup(): Promise<void>
  deliverEvent(params: {
    readonly session: string
    readonly eventId: string
    readonly moments?: readonly string[]
    readonly eventKind?: string
    readonly sayStatus?: "emitted" | "uncarried"
  }): Promise<{
    readonly deliveries: Array<{ id: string; owner: string; form: string; text: string }>
    readonly sayText: string
  }>
}

/** Start a real local `rizzstructions` service loaded with Rattorney's bundled compiled rizzplay. */
export async function startLiveRizzstructionsHarness(): Promise<LiveRizzstructionsHarness | undefined> {
  if (!existsSync(RIZZSTRUCTIONS_DIST_ENTRY)) return undefined

  const rizz = (await import(pathToFileURL(RIZZSTRUCTIONS_DIST_ENTRY).href)) as {
    startRizzstructionsService: (opts: {
      configDir: string
      memoryDir: string
      contractFile: string
      port: number
      announce: boolean
      env: NodeJS.ProcessEnv
    }) => Promise<{ url: string; close(): Promise<void> }>
  }

  const root = mkdtempSync(join(tmpdir(), "rattorney-parity-live-rizz-"))
  const configDir = join(root, "config")
  const stateDir = join(root, "state")
  const memoryDir = join(root, "memory")
  const contractFile = join(root, "contracts.json")
  const xdgConfig = join(root, "xdg-config")
  const xdgState = join(root, "xdg-state")
  const focusStateDir = join(root, "focus-state")
  for (const d of [configDir, stateDir, memoryDir, xdgConfig, xdgState, focusStateDir]) {
    mkdirSync(d, { recursive: true })
  }
  writeFileSync(join(configDir, "targets.json"), JSON.stringify({ general: { reminders: [] }, targets: {} }))
  writeAbilityCatalog(["target:rattorney", "domain:testing-and-reliability"], {
    CMONIQ_WORK_FOCUS_STATE_DIR: focusStateDir,
  })

  const bundledFile = bundledRattorneyRizzplayPath()
  assert.ok(bundledFile && existsSync(bundledFile), "bundled rizzplay/rattorney.json must exist")
  const bundledRizzdeck = resolve(dirname(bundledFile), "../rizzdeck")
  const bundledRizzplay = JSON.parse(readFileSync(bundledFile, "utf8")) as Rizzplay
  const toolsFile = join(xdgConfig, "cmoniq-tools.json")

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    CMONIQ_TOOLS_FILE: toolsFile,
    CMONIQ_WORK_FOCUS_STATE_DIR: focusStateDir,
    RIZZSTRUCTIONS_STATE_DIR: stateDir,
    RIZZSTRUCTIONS_CONFIG_DIR: configDir,
    RIZZSTRUCTIONS_SERVICE_AUTOSTART: "0",
    RIZZSTRUCTIONS_CONTRIBUTION_CONTRACT: String(RATTORNEY_CONTRIBUTION_CONTRACT_VERSION),
    RATTORNEY_PROGRAM: PARITY_PROGRAM,
  }

  const storedPath = rizzplayPath(env, "rattorney", "any")
  writeStoredRizzplay(storedPath, {
    tool: "rattorney",
    surface: "any",
    inputHash: bundledRizzplay.inputHash,
    compiledAt: new Date().toISOString(),
    rizzplay: bundledRizzplay,
  })
  writeFileSync(
    toolsFile,
    JSON.stringify({
      version: 1,
      tools: {
        rattorney: {
          package: "@cmoniq/cmoniq-rattorney",
          enabled: true,
          governedBy: "rizzstructions",
          rizzdeck: bundledRizzdeck,
          rizzplays: [storedPath],
        },
      },
    }),
  )

  const launch = async () => {
    const started = await rizz.startRizzstructionsService({
      configDir,
      memoryDir,
      contractFile,
      port: 0,
      announce: false,
      env,
    })
    writeServiceDiscoveryFile(stateDir, started.url)
    env.RIZZSTRUCTIONS_SERVICE_URL = started.url
    return started
  }

  let running: { url: string; close(): Promise<void> } | undefined = await launch()

  return {
    env,
    configDir,
    stateDir,
    get url() {
      return running?.url ?? env.RIZZSTRUCTIONS_SERVICE_URL ?? ""
    },
    async stop() {
      if (!running) return
      const current = running
      running = undefined
      await current.close()
    },
    async restart() {
      if (running) await running.close()
      running = await launch()
    },
    async cleanup() {
      if (running) {
        const current = running
        running = undefined
        await current.close()
      }
      rmSync(root, { recursive: true, force: true })
    },
    async deliverEvent(params) {
      const targetUrl = running?.url
      assert.ok(targetUrl, "live rizzstructions service must be running to deliver an event")
      const res = await fetch(`${targetUrl}/event`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          program: PARITY_PROGRAM,
          session: params.session,
          moments: params.moments ?? ["prompt"],
          commitMode: "handoff",
          eventId: params.eventId,
          eventKind: params.eventKind ?? "prompt",
          configDir,
        }),
      })
      assert.equal(res.status, 200)
      const body = (await res.json()) as {
        deliveries: Array<{ id: string; owner: string; form: string; text: string }>
        handoff?: { epoch: number; sayText: string; awaitsConfirmation: boolean }
      }
      if (body.handoff?.awaitsConfirmation) {
        const status = params.sayStatus ?? "emitted"
        const hRes = await fetch(`${targetUrl}/handoff`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            program: PARITY_PROGRAM,
            session: params.session,
            eventId: params.eventId,
            epoch: body.handoff.epoch,
            ...(body.handoff.sayText
              ? status === "emitted"
                ? { sayStatus: "emitted", sayBoundary: "stdout-write" }
                : { sayStatus: "uncarried" }
              : {}),
          }),
        })
        assert.equal(hRes.status, 200)
      }
      return { deliveries: body.deliveries, sayText: body.handoff?.sayText ?? "" }
    },
  }
}
