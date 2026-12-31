import { resolveSecret, schemeOf } from "@cmoniq/cmoniq-lockodile"
import type { AttorneyConfig } from "../charter/types.js"
import { defaultSqlitePath } from "../charter/config.js"
import { STORE_REACHABLE, STORE_UNREACHABLE } from "../logging/events.js"
import { getLogger } from "../logging/logger.js"
import type { OutageListener } from "./offline/outage-marker.js"
import { CachedRemoteStore } from "./cached-remote.js"
import { CouchDBStore } from "./couchdb.js"
import { RemoteHttpStore } from "./remote.js"
import { SplitStore } from "./split-store.js"
import { SqliteStore } from "./sqlite/sqlite-store.js"
import type { Store } from "./types.js"

/**
 * Build the store the configuration names.
 *
 * The backend decides the transport: `local` is the embedded SQLite database of the
 * machine - the default that needs no server; `remote` talks to the rattorney service over
 * HTTP and needs no database credentials; `couchdb` talks to the database itself. Every
 * client - the CLI, the OpenCode adapter, the status pane of the second editor - builds its
 * store here, so the configuration stays the one place that knows where the records live.
 *
 * The offline cache is a layer in front of the remote backend, and it is off unless the
 * configuration asks for it: the cache changes what a commit may do, so it is the
 * developer's decision and not a default.
 */
export function createStoreFromConfig(cfg: AttorneyConfig): Store {
  if (cfg.store.backend === "local") {
    return new SqliteStore({ path: cfg.store.local_path ?? defaultSqlitePath() })
  }
  if (cfg.store.backend === "remote") {
    const url = cfg.store.remote_url?.trim()
    if (!url) {
      throw new Error(
        "The remote backend needs the address of the service: set RATTORNEY_REMOTE_URL or store.remote_url in the config file.",
      )
    }
    const rawApiToken = cfg.store.api_token?.trim()
    if (!rawApiToken) {
      throw new Error(
        "The remote backend needs the API token of the service: set RATTORNEY_API_TOKEN (or store.api_token in the config file).",
      )
    }
    // Explicit lockodile references (`sops://`, `env://`, `file://`) are resolved on demand so
    // `~/.config/rattorney/config.json` never has to carry a plaintext token.
    const apiToken = schemeOf(rawApiToken) !== null ? resolveSecret(rawApiToken).trim() : rawApiToken
    if (!apiToken) {
      throw new Error(
        "The remote backend needs the API token of the service: the resolved secret reference is empty.",
      )
    }
    const remote = new RemoteHttpStore({ url, token: apiToken, timeoutMs: cfg.store.timeout_ms })
    const shared: Store = cfg.store.offline_cache
      ? new CachedRemoteStore({
          remote,
          outage: outageLogOf(url),
          ...(cfg.store.cache_dir?.trim() ? { cacheDir: cfg.store.cache_dir.trim() } : {}),
        })
      : remote
    const localPath = cfg.store.local_path ?? defaultSqlitePath()
    return new SplitStore({
      local: () => new SqliteStore({ path: localPath }),
      localEndpoint: localPath,
      shared,
    })
  }
  return new CouchDBStore({
    url: cfg.store.url,
    username: cfg.store.username,
    couchdbPassword: cfg.store.password,
    requestsDb: cfg.store.requests_db,
    approvalsDb: cfg.store.approvals_db,
    tasksDb: cfg.store.tasks_db,
    incidentsDb: cfg.store.incidents_db,
    memoriesDb: cfg.store.memories_db,
    timeoutMs: cfg.store.timeout_ms,
  })
}

/**
 * The two lines of an outage of the remote server: its start as a WARN, its end as an INFO.
 *
 * Between them every run answers from the cache without a line of its own, so the
 * archives of a long outage stay plain, and `grep rattorney.store.` shows the window.
 */
function outageLogOf(endpoint: string): OutageListener {
  return {
    started: (since, cause) =>
      getLogger().warn(
        `The remote server ${endpoint} is unreachable (${cause.operation}: ${cause.reason}) - the offline cache answers until it is back.`,
        {
          event: STORE_UNREACHABLE,
          endpoint,
          offline_since: since,
          operation: cause.operation,
          reason: cause.reason,
        },
      ),
    ended: (since) =>
      getLogger().info(`The remote server ${endpoint} answers again.`, {
        event: STORE_REACHABLE,
        endpoint,
        offline_since: since,
        offline_ms: Date.now() - Date.parse(since),
      }),
  }
}
