import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { readJsonConfig, writeJsonConfigAtomic, xdgConfigHome, xdgStateHome } from "@cmoniq/cmoniq-config"
import { parseBatchConfig } from "./batch.js"
import {
  mergeFeatures,
  parseFeaturesTable,
  type FeaturesConfig,
} from "./features.js"
import { refusalMessage } from "../logging/refusal-message.js"
import { PASSWORD_KEY, type AttorneyConfig, type StoreBackend } from "./types.js"

/** Resolve user-home config directory (`~/.config/rattorney` or `$XDG_CONFIG_HOME/...`). */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.RATTORNEY_CONFIG_DIR?.trim()
  if (explicit) return explicit
  return join(xdgConfigHome(env), "rattorney")
}

export function charterPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "charter.json")
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "config.json")
}

/** The TOML files that the JSON files of the user directory replaced. */
export const LEGACY_CONFIG_FILE = "config.toml"
export const LEGACY_CHARTER_FILE = "charter.toml"

/**
 * The refusal of a legacy TOML configuration that has no JSON file beside it.
 *
 * The configurations are JSON and only the CLI writes them. A TOML file that is still there
 * is a configuration this program does not read: reading it as well would be a silent
 * fallback, and writing the JSON beside it would leave two files that disagree.
 */
export function legacyTomlRefusal(legacyPath: string, jsonPath: string): string {
  return refusalMessage({
    verdict: `REFUSED: the configuration ${legacyPath} is a legacy TOML file and was not read.`,
    cause: `This program reads ${jsonPath}, and that file does not exist.`,
    wayOut: "  rattorney config migrate --apply",
  })
}

/**
 * Refuse a legacy TOML configuration that has no JSON file beside it.
 *
 * A JSON file that exists wins: the TOML file is a leftover of the migration, and the
 * migration itself removes it.
 */
export function assertNoLegacyToml(legacyPath: string, jsonPath: string): void {
  if (existsSync(legacyPath) && !existsSync(jsonPath)) {
    throw new Error(legacyTomlRefusal(legacyPath, jsonPath))
  }
}


/**
 * The backend a configuration names.
 *
 * An unknown name is a mistake and not a fallback: a typo that silently selected the local
 * database would put the records of the remote server on the workstation.
 */
function readBackend(raw: string | undefined, fallback: StoreBackend): StoreBackend {
  const value = raw?.trim()
  if (!value) return fallback
  if (value === "local" || value === "couchdb" || value === "remote") return value
  throw new Error(`Unknown store backend "${value}" - use "local", "couchdb" or "remote".`)
}

/**
 * The backend a configuration names - an explicit name first, then an explicit address.
 *
 * The environment names a backend before the config file does, and a name beats every
 * address. Without a name, the address that names a store decides: a remote service
 * first, a CouchDB database second. A configuration that names neither is served by the
 * local SQLite database - the default that needs no server and no credentials.
 */
function resolveBackend(env: NodeJS.ProcessEnv, file?: Record<string, unknown>): StoreBackend {
  const named = env.RATTORNEY_STORE_BACKEND?.trim() || (typeof file?.backend === "string" ? file.backend : undefined)
  if (named) return readBackend(named, "local")
  if (env.RATTORNEY_REMOTE_URL?.trim()) return "remote"
  if (env.RATTORNEY_COUCHDB_URL?.trim()) return "couchdb"
  if (typeof file?.remote_url === "string" && file.remote_url.trim()) return "remote"
  if (typeof file?.url === "string" && file.url.trim()) return "couchdb"
  return "local"
}

/**
 * The path of the local SQLite database of the machine.
 *
 * The file lives in the state directory of the user, next to the other state of the
 * machine; `RATTORNEY_SQLITE_PATH` and `store.local_path` name another place.
 */
export function defaultSqlitePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(xdgStateHome(env), "rattorney", "rattorney.db")
}

/**
 * The path of the local SQLite database of a configuration, when its backend keeps one.
 *
 * The local backend is that database; the remote backend keeps the request contracts and the
 * commit ledger of the machine in it while the work items live on the remote server; the CouchDB
 * backend keeps nothing on the machine. The path is undefined when there is nothing to remove.
 */
export function localSqlitePathOf(
  cfg: AttorneyConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (cfg.store.backend === "couchdb") return undefined
  return cfg.store.local_path ?? defaultSqlitePath(env)
}

/**
 * Read a boolean flag of the configuration.
 *
 * A flag that names something else is a mistake and not a fallback: `offline_cache = "yes"`
 * that silently meant false would keep the gate closed without telling anyone.
 */
function readBool(raw: string | undefined, fallback: boolean): boolean {
  const value = raw?.trim().toLowerCase()
  if (!value) return fallback
  if (["1", "true", "yes", "on"].includes(value)) return true
  if (["0", "false", "no", "off"].includes(value)) return false
  throw new Error(`"${raw}" is not a boolean - use true or false.`)
}

/**
 * Read a positive millisecond timeout from the environment.
 *
 * An invalid value is a mistake and not a silent fallback: `NaN` or `<= 0` passed to
 * `setTimeout` would abort every board call immediately.
 */
function readPositiveMs(raw: string | undefined, name: string): number | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name}="${raw}" is not a positive number of milliseconds.`)
  }
  return parsed
}

/** The address of a CouchDB database that the configuration does not name. */
const DEFAULT_COUCHDB_URL = "http://127.0.0.1:5984"

/** Default HTTP timeout for board store calls in milliseconds. */
const DEFAULT_TIMEOUT_MS = 5000

export function defaultConfig(env: NodeJS.ProcessEnv = process.env): AttorneyConfig {
  return {
    store: {
      backend: resolveBackend(env),
      url: env.RATTORNEY_COUCHDB_URL?.trim() || DEFAULT_COUCHDB_URL,
      ...(env.RATTORNEY_COUCHDB_USER ? { username: env.RATTORNEY_COUCHDB_USER } : {}),
      ...(env.RATTORNEY_COUCHDB_PASSWORD ? { [PASSWORD_KEY]: env.RATTORNEY_COUCHDB_PASSWORD } : {}),
      requests_db: env.RATTORNEY_REQUESTS_DB?.trim() || "rattorney_requests",
      approvals_db: env.RATTORNEY_APPROVALS_DB?.trim() || "rattorney_approvals",
      tasks_db: env.RATTORNEY_TASKS_DB?.trim() || "rattorney_tasks",
      incidents_db: env.RATTORNEY_INCIDENTS_DB?.trim() || "rattorney_incidents",
      memories_db: env.RATTORNEY_MEMORIES_DB?.trim() || "rattorney_memories",
      timeout_ms: readPositiveMs(env.RATTORNEY_STORE_TIMEOUT_MS, "RATTORNEY_STORE_TIMEOUT_MS") ?? DEFAULT_TIMEOUT_MS,
      ...(env.RATTORNEY_REMOTE_URL?.trim() ? { remote_url: env.RATTORNEY_REMOTE_URL.trim() } : {}),
      ...(env.RATTORNEY_API_TOKEN?.trim() ? { api_token: env.RATTORNEY_API_TOKEN.trim() } : {}),
      ...(env.RATTORNEY_SQLITE_PATH?.trim() ? { local_path: env.RATTORNEY_SQLITE_PATH.trim() } : {}),
      ...(readBool(env.RATTORNEY_OFFLINE_CACHE, false) ? { offline_cache: true } : {}),
      ...(env.RATTORNEY_CACHE_DIR?.trim() ? { cache_dir: env.RATTORNEY_CACHE_DIR.trim() } : {}),
    },
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AttorneyConfig {
  const defaults = defaultConfig(env)
  const file = configPath(env)
  assertNoLegacyToml(join(configDir(env), LEGACY_CONFIG_FILE), file)
  if (!existsSync(file)) return defaults
  const raw = readJsonConfig(file)
  const store = (raw.store ?? {}) as Record<string, unknown>
  const featuresCheck = parseFeaturesTable(raw.features, "features")
  if (featuresCheck.errors.length > 0) {
    throw new Error(`Invalid config at ${file}:\n- ${featuresCheck.errors.join("\n- ")}`)
  }
  const hasFeatures = Object.keys(featuresCheck.partial).length > 0
  if (hasFeatures) mergeFeatures(featuresCheck.partial)

  const commitFormat =
    raw.commit_format && typeof raw.commit_format === "object" && !Array.isArray(raw.commit_format)
      ? (raw.commit_format as Record<string, unknown>)
      : undefined
  const ui =
    raw.ui && typeof raw.ui === "object" && !Array.isArray(raw.ui)
      ? (raw.ui as Record<string, unknown>)
      : undefined

  // The rules of the models of the batch tasks are refused at load: a rule that names no
  // project or no model decides nothing, and a decision that decides nothing would leave
  // the marking of a batch task without a model (SRQ-RAT-160).
  const batchCheck = parseBatchConfig(raw.batch, "batch")
  if (batchCheck.errors.length > 0) {
    throw new Error(`Invalid config at ${file}:\n- ${batchCheck.errors.join("\n- ")}`)
  }
  const hasBatch = Object.keys(batchCheck.batch).length > 0

  const envTimeout = readPositiveMs(env.RATTORNEY_STORE_TIMEOUT_MS, "RATTORNEY_STORE_TIMEOUT_MS")
  return {
    store: {
      backend: resolveBackend(env, store),
      url: env.RATTORNEY_COUCHDB_URL?.trim() || (typeof store.url === "string" ? store.url : defaults.store.url),
      username:
        env.RATTORNEY_COUCHDB_USER ??
        (typeof store.username === "string" ? store.username : defaults.store.username),
      [PASSWORD_KEY]:
        env.RATTORNEY_COUCHDB_PASSWORD ??
        (typeof store[PASSWORD_KEY] === "string" ? store[PASSWORD_KEY] : defaults.store.password),
      requests_db:
        env.RATTORNEY_REQUESTS_DB?.trim() ||
        (typeof store.requests_db === "string" ? store.requests_db : defaults.store.requests_db),
      approvals_db:
        env.RATTORNEY_APPROVALS_DB?.trim() ||
        (typeof store.approvals_db === "string" ? store.approvals_db : defaults.store.approvals_db),
      tasks_db:
        env.RATTORNEY_TASKS_DB?.trim() ||
        (typeof store.tasks_db === "string" ? store.tasks_db : defaults.store.tasks_db),
      incidents_db:
        env.RATTORNEY_INCIDENTS_DB?.trim() ||
        (typeof store.incidents_db === "string" ? store.incidents_db : defaults.store.incidents_db),
      memories_db:
        env.RATTORNEY_MEMORIES_DB?.trim() ||
        (typeof store.memories_db === "string" ? store.memories_db : defaults.store.memories_db),
      timeout_ms:
        envTimeout ??
        (typeof store.timeout_ms === "number" && Number.isFinite(store.timeout_ms) && store.timeout_ms > 0
          ? store.timeout_ms
          : defaults.store.timeout_ms),
      remote_url:
        env.RATTORNEY_REMOTE_URL?.trim() ||
        (typeof store.remote_url === "string" ? store.remote_url : defaults.store.remote_url),
      api_token:
        env.RATTORNEY_API_TOKEN?.trim() ||
        (typeof store.api_token === "string" ? store.api_token : defaults.store.api_token),
      ...(env.RATTORNEY_SQLITE_PATH?.trim() ||
      (typeof store.local_path === "string" && store.local_path.trim())
        ? {
            local_path:
              env.RATTORNEY_SQLITE_PATH?.trim() ||
              (typeof store.local_path === "string" ? store.local_path.trim() : defaultSqlitePath(env)),
          }
        : {}),
      ...(readBool(
        env.RATTORNEY_OFFLINE_CACHE,
        typeof store.offline_cache === "boolean" ? store.offline_cache : false,
      )
        ? { offline_cache: true }
        : {}),
      ...(env.RATTORNEY_CACHE_DIR?.trim() ||
      (typeof store.cache_dir === "string" ? store.cache_dir : undefined)
        ? {
            cache_dir:
              env.RATTORNEY_CACHE_DIR?.trim() ||
              (typeof store.cache_dir === "string" ? store.cache_dir : undefined),
          }
        : {}),
    },
    ...(hasFeatures ? { features: featuresCheck.partial } : {}),
    ...(commitFormat ? { commit_format: commitFormat } : {}),
    ...(hasBatch ? { batch: batchCheck.batch } : {}),
    ...(ui ? { ui } : {}),
  }
}

export function saveConfig(cfg: AttorneyConfig, env: NodeJS.ProcessEnv = process.env): string {
  const file = configPath(env)
  const cleanStore: Record<string, unknown> = {
    requests_db: cfg.store.requests_db,
    approvals_db: cfg.store.approvals_db,
    tasks_db: cfg.store.tasks_db ?? "rattorney_tasks",
    incidents_db: cfg.store.incidents_db ?? "rattorney_incidents",
    memories_db: cfg.store.memories_db ?? "rattorney_memories",
    timeout_ms: cfg.store.timeout_ms,
  }
  // The address of CouchDB is written only when it is used or was set: a file that holds an
  // address names the backend of that address when it names no backend (`resolveBackend`), so
  // the default address written into every file moved a local store to CouchDB.
  const keepsUrl = cfg.store.backend === "couchdb" || cfg.store.url !== DEFAULT_COUCHDB_URL
  if (keepsUrl) cleanStore.url = cfg.store.url
  // The backend is written only when it is not the default: a file that names the default
  // would shadow an address that the environment names, and the address is the setting the
  // developer made. A local store whose file keeps another address names itself, because the
  // address alone would name another backend.
  if (cfg.store.backend !== "local") cleanStore.backend = cfg.store.backend
  else if (keepsUrl || cfg.store.remote_url) cleanStore.backend = "local"
  if (cfg.store.username) cleanStore.username = cfg.store.username
  if (cfg.store.password) cleanStore[PASSWORD_KEY] = cfg.store.password
  if (cfg.store.remote_url) cleanStore.remote_url = cfg.store.remote_url
  if (cfg.store.api_token) cleanStore.api_token = cfg.store.api_token
  if (cfg.store.local_path) cleanStore.local_path = cfg.store.local_path
  if (cfg.store.offline_cache) cleanStore.offline_cache = true
  if (cfg.store.cache_dir) cleanStore.cache_dir = cfg.store.cache_dir

  const doc: Record<string, unknown> = { store: cleanStore }
  if (cfg.features && Object.keys(cfg.features).length > 0) {
    mergeFeatures(cfg.features)
    doc.features = cfg.features
  }
  if (cfg.commit_format && Object.keys(cfg.commit_format).length > 0) {
    doc.commit_format = cfg.commit_format
  }
  // The rules of the models of the batch tasks belong to the configuration: a write of
  // another key keeps them, because a section that is dropped by every other write is a
  // section that is gone (SRQ-RAT-160).
  if (cfg.batch && Object.keys(cfg.batch).length > 0) {
    doc.batch = cfg.batch
  }
  if (cfg.ui && Object.keys(cfg.ui).length > 0) {
    doc.ui = cfg.ui
  }
  writeJsonConfigAtomic(file, doc)
  return file
}

/** Read raw `features` from `charter.json` when present. */
export function loadCharterFeatures(env: NodeJS.ProcessEnv = process.env): Partial<FeaturesConfig> | undefined {
  const file = charterPath(env)
  assertNoLegacyToml(join(configDir(env), LEGACY_CHARTER_FILE), file)
  if (!existsSync(file)) return undefined
  const raw = readJsonConfig(file)
  const check = parseFeaturesTable(raw.features, "features")
  if (check.errors.length > 0) {
    throw new Error(`Invalid charter at ${file}:\n- ${check.errors.join("\n- ")}`)
  }
  return Object.keys(check.partial).length > 0 ? check.partial : undefined
}

/**
 * Resolve effective feature flags across `DEFAULT_FEATURES`, `charter.json`, and `config.json`.
 *
 * Precedence: defaults -> `charter.json` -> `config.json`.
 */
export function loadFeatures(env: NodeJS.ProcessEnv = process.env): FeaturesConfig {
  const charterFeatures = loadCharterFeatures(env)
  const configFeatures = loadConfig(env).features
  return mergeFeatures(charterFeatures, configFeatures)
}
