import type { FeaturesConfig } from "../charter/features.js"
import { RequestContractEngine } from "../core/engine.js"
import { MemoryEngine } from "../core/memory-engine.js"
import { WorkEngine } from "../core/work-engine.js"
import type { Store } from "../store/types.js"
import type { WorkHttpClient } from "./work-http-client.js"

export interface JsonRpcRequest {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
  }
}

/** Everything the MCP server needs; the tests hand it a MemoryStore and never touch a socket. */
export interface RattorneyMcpDeps {
  engine: RequestContractEngine
  store: Store
  /** The work engine of the tasks and the incidents (optional - built from the store otherwise). */
  work?: WorkEngine
  /** The engine of the memories (optional - built from the store otherwise). */
  memories?: MemoryEngine
  /** Single-task `/work/*` HTTP client when running under `RATTORNEY_WORK_TOKEN` (`SRQ-RAT-203`). */
  workClient?: WorkHttpClient
  /** Session id used when a tool call does not name one. */
  defaultSession: string
  /** Shared hosts cannot infer the calling chat from a checkout. */
  requireSession?: boolean
  /** True when serving remote network clients over HTTP (`rattorney serve /mcp`), not a solo local stdio install. */
  networkService?: boolean
  /** Canonical repository root of the checkout the session works in (optional). */
  repoRoot?: string
  /** Ensure the worktree of the session exists and return the note naming it (optional). */
  ensureSessionWorktree?: (session: string) => string | undefined
  /** Optional feature toggles (defaults to all core features enabled). */
  features?: Partial<FeaturesConfig>
  /** Optional environment map for checking machine capabilities (e.g., ability catalog). */
  env?: NodeJS.ProcessEnv
  /** Diagnostics sink - stderr in CLI mode, a collector in tests. */
  warn?: (message: string) => void
}


/**
 * The five request-contract tools, with the schemas the OpenCode adapter registers.
 *
 * The split rule is part of the schema, not only of the prompt: a model that reads the tool
 * list has to learn that one entry means one deliverable.
 */
