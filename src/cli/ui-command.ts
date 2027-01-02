import {
  findRunningToolUi,
  openBrowserUrl,
  registerRunningToolUi,
} from "@cmoniq/cmoniq-config"
import { loadConfig } from "../charter/manager.js"
import { STORE_INIT_WARNED, UI_REFUSED } from "../logging/events.js"
import { causeOf, printResult, reportRefusal, reportWarning } from "../logging/output.js"
import { refusalMessage, warningMessage } from "../logging/refusal-message.js"
import { createStoreFromConfig } from "../store/factory.js"
import { MemoryStore } from "../store/memory.js"
import type { Store } from "../store/types.js"
import {
  RATTORNEY_TOOL_KEY,
  RATTORNEY_UI_HEALTH_PATH,
  RATTORNEY_UI_LABEL,
} from "../ui/cockpit-links.js"
import { DEFAULT_UI_HOST, DEFAULT_UI_PORT, isLoopbackHost, startRattorneyUiServer } from "../ui/server.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"

/** Options injectable by tests when invoking `rattorney ui`. */
export interface UiCommandOptions {
  readonly store?: Store
  readonly pageDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly fetchImpl?: typeof fetch
  readonly waitForSignal?: () => Promise<void>
  readonly openBrowser?: (url: string) => void
}

function resolveUiStore(): Store {
  if (process.env.RATTORNEY_STORE === "memory") return new MemoryStore()
  return createStoreFromConfig(loadConfig())
}

function waitForShutdown(): Promise<void> {
  return new Promise<void>((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop)
      process.off("SIGTERM", stop)
      resolve()
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
  })
}

/**
 * Run `rattorney ui`: loopback-only, strictly read-only task overview Web UI.
 *
 * When invoked interactively (without `--no-open`), detects an already-running healthy
 * rattorney UI instance via `@cmoniq/cmoniq-config` and opens it in the browser instead
 * of failing with `EADDRINUSE`.
 */
export async function runUiCommand(rest: string[], options: UiCommandOptions = {}): Promise<number> {
  const { flags, positional } = parseArgs(rest)
  if (positional.length > 0) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: rattorney ui takes no positional arguments (got "${positional[0]}").`,
        cause: "Every option of rattorney ui is passed as a flag.",
        wayOut: "  rattorney ui --host 127.0.0.1 --port 4175 --no-open",
      }),
      UI_REFUSED,
    )
    return 2
  }

  const host = (strFlag(flags, "host") ?? DEFAULT_UI_HOST).trim()
  if (!isLoopbackHost(host)) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: rattorney ui only binds loopback addresses (got "${host}").`,
        cause: "The read-only task overview UI has no authentication layer and must stay local to this machine.",
        wayOut: `  rattorney ui --host ${DEFAULT_UI_HOST} --port ${DEFAULT_UI_PORT}`,
      }),
      UI_REFUSED,
    )
    return 2
  }

  const explicitPortRaw = strFlag(flags, "port")
  const explicitPort = explicitPortRaw !== undefined
  const portRaw = explicitPortRaw ?? String(DEFAULT_UI_PORT)
  const port = Number(portRaw)
  if (!/^\d+$/.test(portRaw) || !Number.isInteger(port) || port < 0 || port > 65535) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: rattorney ui: "${portRaw}" is not a valid port number.`,
        cause: "The port must be an integer between 0 and 65535.",
        wayOut: `  rattorney ui --port ${DEFAULT_UI_PORT}`,
      }),
      UI_REFUSED,
    )
    return 2
  }

  const noOpen = boolFlag(flags, "no-open")
  const env = options.env ?? process.env
  const openBrowser = options.openBrowser ?? openBrowserUrl

  if (!noOpen) {
    const running = await findRunningToolUi({
      tool: RATTORNEY_TOOL_KEY,
      expectedService: "rattorney",
      host,
      port,
      explicitPort,
      defaultPort: DEFAULT_UI_PORT,
      healthPath: RATTORNEY_UI_HEALTH_PATH,
      env,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    })
    if (running.running) {
      printResult(`[rattorney] operations cockpit UI already running at ${running.url} (loopback; handoff actions)`)
      openBrowser(running.url)
      return 0
    }
  }

  const store = options.store ?? resolveUiStore()
  try {
    await store.init()
  } catch (err) {
    // Keep the UI process alive even if a remote backend starts slightly later; API calls report 503 until reachable.
    reportWarning(
      warningMessage("the store for rattorney ui did not initialize yet", err instanceof Error ? err.message : String(err)),
      STORE_INIT_WARNED,
      causeOf(err),
    )
  }

  const server = await startRattorneyUiServer({
    store,
    host,
    port,
    env,
    ...(options.pageDir ? { pageDir: options.pageDir } : {}),
    ...(options.fetchImpl ? { probeFetch: options.fetchImpl } : {}),
  })
  printResult(`[rattorney] operations cockpit UI listening at ${server.url} (loopback; handoff actions)`)

  const shouldRegister = options.store === undefined || Boolean(options.env?.CMONIQ_TOOLS_FILE)
  const registration = shouldRegister
    ? await registerRunningToolUi({
        tool: RATTORNEY_TOOL_KEY,
        url: server.url,
        label: RATTORNEY_UI_LABEL,
        healthPath: RATTORNEY_UI_HEALTH_PATH,
        expectedService: "rattorney",
        package: "@cmoniq/cmoniq-rattorney",
        ephemeral: server.port !== DEFAULT_UI_PORT,
        env,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
    : { registered: false, cleanup: () => {} }

  if (!noOpen) {
    openBrowser(server.url)
  }

  try {
    await (options.waitForSignal ?? waitForShutdown)()
  } finally {
    try {
      registration.cleanup()
    } finally {
      await server.close()
    }
  }
  return 0
}
