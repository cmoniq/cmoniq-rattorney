import { startRattorneyHttpServer } from "../adapters/http-server.js"
import { sessionWorktreeNoteFor } from "../adapters/request-tool-core.js"
import { loadConfig } from "../charter/manager.js"
import { createStoreFromConfig } from "../store/factory.js"
import { MemoryStore } from "../store/memory.js"
import type { Store } from "../store/types.js"
import { parseArgs, strFlag } from "./args.js"
import { printResult, reportRefusal, reportWarning, causeOf } from "../logging/output.js"
import { missingFlagRefusal, warningMessage, refusalMessage } from "../logging/refusal-message.js"
import { SERVICE_REFUSED, STORE_INIT_WARNED, SERVICE_WARNED } from "../logging/events.js"

/** What the service mode needs to know. */
export interface ServeOptions {
  /** The store the service serves - the tests hand one in, the CLI resolves its own. */
  store?: Store
  /** The session the tools of the service fall back to. */
  defaultSession: string
}

/**
 * The store the service serves.
 *
 * The service holds the database: it talks to the local SQLite database or to CouchDB
 * directly (to the memory store in a test run). A service in front of another service
 * would only add a hop.
 */
function resolveServiceStore(): Store {
  if (process.env.RATTORNEY_STORE === "memory") return new MemoryStore()
  const cfg = loadConfig()
  if (cfg.store.backend === "remote") {
    throw new Error(
      'The service mode needs a local store (backend "local" or "couchdb"): the remote backend is for the clients.',
    )
  }
  return createStoreFromConfig(cfg)
}

/** Wait for the signal that ends the service. */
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
 * Run the service mode: the authenticated HTTP service in front of the store.
 *
 * The service answers `/mcp` and `/store` to the caller that carries the service token.
 * A second, read-only access may be given with `--read-token`: it reads the ongoing work
 * (`/read/ongoing`) and nothing else. Without it the service knows no read-only access,
 * which is the way back to the old version.
 */
export async function runServeCommand(rest: string[], options: ServeOptions): Promise<number> {
  const { flags } = parseArgs(rest)
  const apiToken = strFlag(flags, "token") || process.env.RATTORNEY_API_TOKEN?.trim() || ""
  if (!apiToken) {
    reportRefusal(
      missingFlagRefusal("serve", "--token", "rattorney serve needs an API token: set RATTORNEY_API_TOKEN (or pass --token).", "  export RATTORNEY_API_TOKEN=<token>"), SERVICE_REFUSED)
    return 2
  }
  const readToken = strFlag(flags, "read-token") || process.env.RATTORNEY_READ_TOKEN?.trim() || ""
  const superviseReadToken =
    strFlag(flags, "supervise-read-token") || process.env.RATTORNEY_SUPERVISE_READ_TOKEN?.trim() || ""
  const superviseToken =
    strFlag(flags, "supervise-token") || process.env.RATTORNEY_SUPERVISE_TOKEN?.trim() || ""
  const decideToken =
    strFlag(flags, "decide-token") || process.env.RATTORNEY_DECIDE_TOKEN?.trim() || ""
  const host = strFlag(flags, "host") || process.env.RATTORNEY_HOST?.trim() || "0.0.0.0"
  const portRaw = strFlag(flags, "port") || process.env.RATTORNEY_PORT?.trim() || "8787"
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    reportRefusal(refusalMessage({ verdict: `REFUSED: rattorney serve: "${portRaw}" is not a port number.`, cause: "The port must be a number between 1 and 65535." }), SERVICE_REFUSED)
    return 2
  }
  const basePath = strFlag(flags, "base-path") ?? process.env.RATTORNEY_BASE_PATH ?? ""
  const store = options.store ?? resolveServiceStore()
  try {
    await store.init()
  } catch (err) {
    // The service starts anyway: the health probe reports the store as not ready, and a
    // database that comes up later is then picked up without a restart.
    reportWarning(
      warningMessage("the store of the service did not come up (init)", err instanceof Error ? err.message : String(err)),
      STORE_INIT_WARNED,
      causeOf(err),
    )
  }
  const repoRoot = strFlag(flags, "repo") || process.cwd()
  const server = await startRattorneyHttpServer({
    store,
    token: apiToken,
    ...(readToken ? { readToken } : {}),
    ...(superviseReadToken ? { superviseReadToken } : {}),
    ...(superviseToken ? { superviseToken } : {}),
    ...(decideToken ? { decideToken } : {}),
    host,
    port,
    basePath,
    defaultSession: options.defaultSession,
    repoRoot,
    ensureSessionWorktree: sessionWorktreeNoteFor(repoRoot),
    warn: (message) => reportWarning(message, SERVICE_WARNED),
  })
  printResult(
    `[rattorney] the service listens on ${server.url} (base path "${server.basePath || "/"}")`,
  )
  await waitForShutdown()
  await server.close()
  return 0
}
