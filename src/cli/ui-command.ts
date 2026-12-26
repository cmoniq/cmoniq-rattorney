import { spawn } from "node:child_process"
import { loadConfig } from "../charter/manager.js"
import { STORE_INIT_WARNED, UI_REFUSED } from "../logging/events.js"
import { causeOf, printResult, reportRefusal, reportWarning } from "../logging/output.js"
import { refusalMessage, warningMessage } from "../logging/refusal-message.js"
import { createStoreFromConfig } from "../store/factory.js"
import { MemoryStore } from "../store/memory.js"
import type { Store } from "../store/types.js"
import { DEFAULT_UI_HOST, DEFAULT_UI_PORT, isLoopbackHost, startRattorneyUiServer } from "../ui/server.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"

/** Options injectable by tests when invoking `rattorney ui`. */
export interface UiCommandOptions {
  readonly store?: Store
  readonly pageDir?: string
  readonly waitForSignal?: () => Promise<void>
  readonly openBrowser?: (url: string) => void
}

function tryOpenBrowser(url: string): void {
  const candidates: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["open", [url]]]
      : process.platform === "win32"
        ? [["cmd.exe", ["/c", "start", "", url]]]
        : [
            ["wslview", [url]],
            ["cmd.exe", ["/c", "start", "", url]],
            ["xdg-open", [url]],
          ]
  const tryNext = (index: number) => {
    if (index >= candidates.length) return
    const [bin, args] = candidates[index]
    const child = spawn(bin, args, { stdio: "ignore", detached: true })
    child.on("error", () => tryNext(index + 1))
    child.unref()
  }
  tryNext(0)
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

  const portRaw = strFlag(flags, "port") ?? String(DEFAULT_UI_PORT)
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
    ...(options.pageDir ? { pageDir: options.pageDir } : {}),
  })
  printResult(`[rattorney] task overview UI listening at ${server.url} (read-only)`)

  if (!boolFlag(flags, "no-open")) {
    ;(options.openBrowser ?? tryOpenBrowser)(server.url)
  }

  await (options.waitForSignal ?? waitForShutdown)()
  await server.close()
  return 0
}
