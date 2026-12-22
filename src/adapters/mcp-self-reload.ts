import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync, watch, type FSWatcher } from "node:fs"
import { basename, dirname, join } from "node:path"

/** Environment flag set across execve so the new build knows the session is already initialised. */
export const MCP_INITIALIZED_ENV = "CMONIQ_MCP_INITIALIZED"

/** Environment sha256 digest of the tool list before execve to detect schema/tool changes. */
export const MCP_TOOLS_HASH_ENV = "CMONIQ_MCP_TOOLS_HASH"

/** Environment build identity loaded by the execve'd process, inspected via /proc/<pid>/environ. */
export const MCP_BUILD_IDENTITY_ENV = "CMONIQ_MCP_BUILD_IDENTITY"

/** Opt-out env flag ("0") to keep a server on its initial build (used by stale-fallback tests). */
export const MCP_SELF_RELOAD_ENV = "CMONIQ_MCP_SELF_RELOAD"

/** Build stamp written beside compiled entrypoints by wotter. */
const BUILD_IDENTITY_FILE = "build-identity.json"

/** Maximum parent directories inspected above the entry script when looking for dist/build-identity.json. */
const MAX_DIST_WALK_DEPTH = 4

/** Truncated sha256 hex length used for tool-list and file-content digests. */
const DIGEST_HEX_LENGTH = 16

/** A content-based fingerprint of the build on disk (never mtime alone). */
export interface BuildFingerprint {
  readonly kind: "identity" | "content"
  readonly value: string
  readonly watchDir: string
  readonly watchFile: string
}

/** Injectable dependencies for deterministic self-reload testing. */
export interface McpSelfReloadOptions {
  /** Entry script path (defaults to process.argv[1]). */
  readonly entryPath?: string
  /** Environment object (defaults to process.env). */
  readonly env?: NodeJS.ProcessEnv
  /** Whether to attach a directory fs.watch for idle reloads (default true). */
  readonly watchDisk?: boolean
  /** Custom execve function (defaults to Node's process.execve). */
  readonly execve?: (file: string, args: readonly string[], env: Readonly<Record<string, string>>) => never
  /** Diagnostic callback invoked if execve fails; never writes to stdout. */
  readonly warn?: (message: string) => void
}

/** Runtime controller used by the stdio loop to check and perform an in-place execve swap. */
export interface McpSelfReloadController {
  readonly alreadyInitialized: boolean
  readonly previousToolsHash: string | undefined
  readonly initialFingerprint: BuildFingerprint | null
  markInitialized(): void
  setToolsHash(hash: string): void
  hasNewBuild(): boolean
  execReplace(): boolean
  startWatch(onChange: () => void): void
  close(): void
}

export { runStdioJsonRpcLoop, type StdioJsonRpcLoopOptions } from "./mcp-stdio-loop.js"

type NodeExecveFn = (file: string, args?: readonly string[], env?: Readonly<Record<string, string>>) => never

function resolveNodeExecve(): NodeExecveFn | undefined {
  const fn = (process as NodeJS.Process & { execve?: unknown }).execve
  return typeof fn === "function" ? (fn as NodeExecveFn) : undefined
}

/** Compute a deterministic digest over the advertised MCP tool definitions. */
export function hashMcpTools(tools: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(tools)).digest("hex").slice(0, DIGEST_HEX_LENGTH)
}

/** Locate build-identity.json at the enclosing dist/ directory first, then beside the entry script. */
function findBuildIdentityPath(realEntry: string): string | null {
  const entryDir = dirname(realEntry)
  let cursor = entryDir
  for (let depth = 0; depth < MAX_DIST_WALK_DEPTH; depth += 1) {
    if (basename(cursor) === "dist") {
      const atDist = join(cursor, BUILD_IDENTITY_FILE)
      if (existsSync(atDist)) return atDist
      break
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  const besideEntry = join(entryDir, BUILD_IDENTITY_FILE)
  return existsSync(besideEntry) ? besideEntry : null
}

/** Read the string `identity` field from build-identity.json, or null when missing or malformed. */
function readIdentityFromStamp(stampPath: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(stampPath, "utf8")) as { identity?: unknown }
    return typeof parsed?.identity === "string" && parsed.identity.length > 0 ? parsed.identity : null
  } catch {
    return null
  }
}

/**
 * Read a content-based fingerprint of the MCP server's build on disk.
 *
 * Prefers wotter's `build-identity.json` stamp (written atomically after compilation finishes)
 * and falls back to the sha256 of the entry script itself when no stamp exists. Comparing
 * content hashes avoids needless swaps after same-content rebuilds.
 */
export function readBuildFingerprint(entryPath: string | undefined): BuildFingerprint | null {
  if (!entryPath) return null
  let realEntry: string
  try {
    realEntry = realpathSync(entryPath)
  } catch {
    realEntry = entryPath
  }
  const stampPath = findBuildIdentityPath(realEntry)
  if (stampPath) {
    const identity = readIdentityFromStamp(stampPath)
    if (identity) {
      return {
        kind: "identity",
        value: identity,
        watchDir: dirname(stampPath),
        watchFile: BUILD_IDENTITY_FILE,
      }
    }
    // Stamp exists on disk but is momentarily truncated/mid-write: never fall back to
    // content hashing, which would differ from an initial identity fingerprint and execve
    // without CMONIQ_MCP_BUILD_IDENTITY.
    return null
  }
  try {
    const digest = createHash("sha256").update(readFileSync(realEntry)).digest("hex").slice(0, DIGEST_HEX_LENGTH)
    return {
      kind: "content",
      value: digest,
      watchDir: dirname(realEntry),
      watchFile: basename(realEntry),
    }
  } catch {
    return null
  }
}

function fingerprintsDiffer(left: BuildFingerprint | null, right: BuildFingerprint | null): boolean {
  if (!left || !right) return false
  return left.kind !== right.kind || left.value !== right.value
}

/** Convert process.env to a strict string-only record accepted by Node's process.execve. */
function toExecveEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && !key.includes("\0") && !value.includes("\0")) {
      out[key] = value
    }
  }
  return out
}

/** Create the self-reload controller for a live stdio MCP server process. */
export function createMcpSelfReloadController(
  options: McpSelfReloadOptions = {},
): McpSelfReloadController | undefined {
  const env = options.env ?? process.env
  if (env[MCP_SELF_RELOAD_ENV] === "0") return undefined
  const execve = options.execve ?? resolveNodeExecve()
  if (!execve) return undefined
  const entryPath = options.entryPath ?? process.argv[1]
  if (!entryPath) return undefined

  const initialFingerprint = readBuildFingerprint(entryPath)
  if (!initialFingerprint) return undefined

  const alreadyInitialized = env[MCP_INITIALIZED_ENV] === "1"
  const previousToolsHash = env[MCP_TOOLS_HASH_ENV]?.trim() || undefined
  let initialized = alreadyInitialized
  let currentToolsHash = previousToolsHash
  let watcher: FSWatcher | null = null
  let stampRetryTimer: ReturnType<typeof setTimeout> | null = null

  const clearStampRetry = (): void => {
    if (!stampRetryTimer) return
    clearTimeout(stampRetryTimer)
    stampRetryTimer = null
  }

  const closeWatcher = (): void => {
    clearStampRetry()
    if (!watcher) return
    try {
      watcher.close()
    } catch {
      // Closing a directory watcher is best-effort.
    }
    watcher = null
  }

  return {
    alreadyInitialized,
    previousToolsHash,
    initialFingerprint,
    markInitialized() {
      initialized = true
    },
    setToolsHash(hash: string) {
      currentToolsHash = hash
    },
    hasNewBuild(): boolean {
      const current = readBuildFingerprint(entryPath)
      return fingerprintsDiffer(initialFingerprint, current)
    },
    execReplace(): boolean {
      const current = readBuildFingerprint(entryPath)
      if (!fingerprintsDiffer(initialFingerprint, current) || !current) return false
      const nextEnv = toExecveEnv(env)
      if (initialized) nextEnv[MCP_INITIALIZED_ENV] = "1"
      else delete nextEnv[MCP_INITIALIZED_ENV]
      if (currentToolsHash) nextEnv[MCP_TOOLS_HASH_ENV] = currentToolsHash
      else delete nextEnv[MCP_TOOLS_HASH_ENV]
      if (current.kind === "identity") nextEnv[MCP_BUILD_IDENTITY_ENV] = current.value
      else delete nextEnv[MCP_BUILD_IDENTITY_ENV]

      closeWatcher()
      const argv = [process.execPath, ...process.execArgv, ...process.argv.slice(1)]
      try {
        execve(process.execPath, argv, nextEnv)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        options.warn?.(`[rattorney] WARNING (mcp self-reload failed, keeping current process): ${message}`)
        return false
      }
      return true
    },
    startWatch(onChange: () => void) {
      if (options.watchDisk === false || watcher) return
      try {
        watcher = watch(initialFingerprint.watchDir, (_eventType, filename) => {
          if (filename && filename.toString() !== initialFingerprint.watchFile) return
          if (!initialized) return
          if (readBuildFingerprint(entryPath) === null) {
            clearStampRetry()
            stampRetryTimer = setTimeout(() => {
              stampRetryTimer = null
              if (initialized) onChange()
            }, 25)
            stampRetryTimer.unref()
            return
          }
          clearStampRetry()
          onChange()
        })
        watcher.unref()
        watcher.on("error", () => {
          closeWatcher()
        })
      } catch {
        // When inotify watches are unavailable, the post-call check still performs the swap.
        watcher = null
      }
    },
    close: closeWatcher,
  }
}
