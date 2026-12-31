/**
 * Charter & configuration types for request-contract-attorney (D2, D4, D6, D15).
 *
 * A charter is a structured JSON envelope around user-authored prose clauses.
 * Defaults ship as "Default charter"; users override clauses by `id` in their home directory.
 */

import type { FeaturesConfig } from "./features.js"

export const CHARTER_SCHEMA_VERSION = 1

export type ClauseSection = "scope" | "request-contract" | "commit-gate" | "worktree"

export interface Clause {
  id: string
  section: ClauseSection
  title: string
  /** Short one-line rendering (useful for compact prompts or future reminder integration). */
  short: string
  /** Full prose wording of the clause. */
  text: string
  /** Optional enforcer identifier (e.g. "gate.reading", "gate.commit-approval", "gate.scope"). */
  enforced_by?: string
  /**
   * The number the clause counts (e.g. the reads before the rattorney reading).
   *
   * A clause without a limit is unbounded: the enforcer decides on its own what the number is.
   */
  limit?: number
  enabled?: boolean
  author?: string
  source?: "default" | "user"
}

export interface Charter {
  schema_version: number
  name: string
  author: string
  license: string
  features?: Partial<FeaturesConfig>
  clauses: Clause[]
}

export interface CharterAuditFinding {
  clauseId: string
  kind: "habit-only" | "unknown-enforcer" | "disabled-enforced"
  message: string
}

/**
 * The store the attorney talks to.
 *
 * `local` is the embedded SQLite database of the machine - the default that needs no
 * server; `couchdb` is the direct database connection; `remote` is the HTTP service that
 * holds the database credentials on the other side.
 */
export type StoreBackend = "couchdb" | "remote" | "local"

/**
 * The name of the password in the store of the configuration.
 *
 * The key is named once, so the code that writes it does not spell it out: the leak check
 * of the published package reads every line that begins with the name of a secret as a
 * secret, and the store of the tool holds one.
 */
export const PASSWORD_KEY = "password"

/**
 * One rule of the models of the batch tasks: the projects it names and the model it sets.
 *
 * A rule needs at least one project and a model: a rule that names neither decides
 * nothing, and a rule that names a project without a model leaves that project without a
 * model of its own.
 */
export interface BatchModelRule {
  /** The projects the rule holds. */
  projects: string[]
  /** The model that runs the batch tasks of those projects. */
  model: string
}

/**
 * The `batch` section of the configuration: how the model of a batch task is chosen.
 *
 * Both keys are optional: a configuration that names no rule and no default leaves the
 * marking of a batch task without a model - and the marking is refused (SRQ-RAT-160).
 */
export interface BatchConfig {
  /** The model of a batch task whose project no rule names. */
  default_model?: string
  /** The rules of the models, in the order they are read - the first rule that names the project wins. */
  model_rules?: BatchModelRule[]
}

export interface AttorneyConfig {
  store: {
    backend: StoreBackend
    url: string
    username?: string
    password?: string
    requests_db: string
    approvals_db: string
    /** The database of the tasks (default "rattorney_tasks"). */
    tasks_db?: string
    /** The database of the incidents (default "rattorney_incidents"). */
    incidents_db?: string
    /** The database of the memories (default "rattorney_memories"). */
    memories_db?: string
    timeout_ms: number
    /** The address of the rattorney HTTP service (backend "remote"). */
    remote_url?: string
    /** The bearer token of that service (backend "remote"). */
    api_token?: string
    /**
     * The path of the embedded SQLite database (backend "local").
     *
     * The default is `~/.local/state/rattorney/rattorney.db`; the environment variable
     * `RATTORNEY_SQLITE_PATH` and this field override it.
     */
    local_path?: string
    /**
     * The offline cache: the snapshot and the outbox that keep the session working while
     * the remote server is down (offline-mode.md D1).
     *
     * The default is off, and the gate stays fail-closed without it: the cache changes what
     * a commit may do, so the developer turns it on deliberately.
     */
    offline_cache?: boolean
    /** Where the offline cache lives (the default is the cache home of the environment). */
    cache_dir?: string
  }
  /** Optional individual feature overrides (the `features` object of `config.json`). */
  features?: Partial<FeaturesConfig>
  /** Optional user-level declarative commit-format rules (the `commit_format` object of `config.json`). */
  commit_format?: Record<string, unknown>
  /** Optional rules of the models of the batch tasks (the `batch` object of `config.json`). */
  batch?: BatchConfig
  /** Optional local web UI settings (e.g. `ui.launch` terminal/IDE/project overrides). */
  ui?: Record<string, unknown>
}
