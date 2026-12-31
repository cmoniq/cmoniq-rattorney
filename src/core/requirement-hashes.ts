import { existsSync, realpathSync, statSync } from "node:fs"
import { delimiter, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { spawnSyncCommand } from "@cmoniq/cmoniq-config"
import { connectTo } from "@cmoniq/cmoniq-logging"

/**
 * The text hashes of the requirements, as reqcoon answers them.
 *
 * The hash of a requirement is the hash of its id and its wording alone (SRQ-REQ-088). The
 * attorney keeps the hash of every governing requirement in the requirement context, and the
 * comparison of the stored hash with the current one tells a fresh context from a stale one.
 *
 * Fast path: when the `reqcoon` binary on PATH resolves to an installed `@cmoniq/cmoniq-reqcoon`
 * package whose sibling `index.js` exports `readRequirementTextHashes`, call it directly in
 * process (avoiding Node subprocess boot and board HTTP calls) and cache resolved hashes
 * validated against each source Markdown file's stat signature. Falls back cleanly to
 * `reqcoon show --hashes-only --json` (or `reqcoon show --json` for older CLIs).
 */

/** The time a CLI fallback lookup may take before it is given up on. */
const LOOKUP_TIMEOUT_MS = 10_000

/** Maximum cached requirement hash entries per process. */
const MAX_CACHE_ENTRIES = 256

interface CachedHashEntry {
  readonly textHash: string
  readonly sourcePath: string
  readonly sig: string
}

interface ParsedHashEntry {
  readonly id: string
  readonly textHash: string
  readonly sourcePath?: string
}

interface ReqcoonHashesModule {
  readonly readRequirementTextHashes?: (
    workspaceRoot: string,
    ids: readonly string[],
  ) => { readonly items?: readonly unknown[] }
}

const hashCache = new Map<string, CachedHashEntry>()
let loadedReqcoon: { readonly indexPath: string; readonly sig: string; readonly mod: ReqcoonHashesModule } | undefined

function fileSignature(path: string): string {
  try {
    const st = statSync(path)
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  } catch {
    return "missing"
  }
}

function cacheKey(root: string, id: string): string {
  return `${resolve(root)}\0${id}`
}

function readCachedHashes(
  root: string,
  ids: readonly string[],
): { readonly hits: Map<string, string>; readonly misses: string[] } {
  const hits = new Map<string, string>()
  const misses: string[] = []
  for (const id of ids) {
    const key = cacheKey(root, id)
    const entry = hashCache.get(key)
    if (entry) {
      const currentSig = fileSignature(entry.sourcePath)
      if (currentSig !== "missing" && currentSig === entry.sig) {
        hits.set(id, entry.textHash)
        continue
      }
      hashCache.delete(key)
    }
    misses.push(id)
  }
  return { hits, misses }
}

function storeCachedEntries(root: string, entries: readonly ParsedHashEntry[]): void {
  for (const entry of entries) {
    if (!entry.sourcePath) continue
    const sig = fileSignature(entry.sourcePath)
    if (sig === "missing") continue
    const key = cacheKey(root, entry.id)
    if (hashCache.size >= MAX_CACHE_ENTRIES && !hashCache.has(key)) {
      const oldest = hashCache.keys().next().value
      if (oldest !== undefined) hashCache.delete(oldest)
    }
    hashCache.set(key, { textHash: entry.textHash, sourcePath: entry.sourcePath, sig })
  }
}

function resolveReqcoonIndexPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? ""
  if (!pathValue) return undefined
  const names = process.platform === "win32" ? ["reqcoon.cmd", "reqcoon.exe", "reqcoon"] : ["reqcoon"]
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (!existsSync(candidate)) continue
      try {
        const real = realpathSync(candidate)
        if (!real.endsWith(".js") && !real.endsWith(".mjs")) return undefined
        const siblingIndex = join(dirname(real), "index.js")
        return existsSync(siblingIndex) ? siblingIndex : undefined
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

async function loadReqcoonModule(env: NodeJS.ProcessEnv = process.env): Promise<ReqcoonHashesModule | undefined> {
  const indexPath = resolveReqcoonIndexPath(env)
  if (!indexPath) return undefined
  const sig = fileSignature(indexPath)
  if (sig === "missing") return undefined
  if (loadedReqcoon && loadedReqcoon.indexPath === indexPath && loadedReqcoon.sig === sig) {
    return loadedReqcoon.mod
  }
  try {
    const href = `${pathToFileURL(indexPath).href}?sig=${encodeURIComponent(sig)}`
    connectTo("reqcoon", "cli")
    const mod = (await import(href)) as ReqcoonHashesModule
    if (typeof mod.readRequirementTextHashes !== "function") return undefined
    loadedReqcoon = { indexPath, sig, mod }
    return mod
  } catch {
    return undefined
  }
}

function extractEntries(items: readonly unknown[]): ParsedHashEntry[] {
  const entries: ParsedHashEntry[] = []
  for (const item of items) {
    if (!item || typeof item !== "object") continue
    const raw = item as { id?: unknown; textHash?: unknown; sourcePath?: unknown }
    if (typeof raw.id !== "string" || typeof raw.textHash !== "string") continue
    entries.push({
      id: raw.id,
      textHash: raw.textHash,
      ...(typeof raw.sourcePath === "string" && raw.sourcePath ? { sourcePath: raw.sourcePath } : {}),
    })
  }
  return entries
}

function readEntriesFromCli(
  root: string,
  ids: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedHashEntry[] | undefined {
  let result
  try {
    connectTo("reqcoon", "cli")
    result = spawnSyncCommand("reqcoon", ["show", ...ids, "--hashes-only", "--json", "--root", root], {
      encoding: "utf8",
      timeout: LOOKUP_TIMEOUT_MS,
      env,
    })
  } catch {
    return undefined
  }
  if (result.error) return undefined
  if (result.status !== 0) {
    // Compatibility fallback for older installed reqcoon versions without `--hashes-only`.
    try {
      result = spawnSyncCommand("reqcoon", ["show", ...ids, "--json", "--root", root], {
        encoding: "utf8",
        timeout: LOOKUP_TIMEOUT_MS,
        env,
      })
    } catch {
      return undefined
    }
    if (result.error || result.status !== 0) return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    return undefined
  }
  const items = (parsed as { items?: unknown }).items
  if (!Array.isArray(items)) return undefined
  return extractEntries(items)
}

/**
 * Synchronous requirement text-hash lookup using stat-validated cache + `--hashes-only` CLI.
 *
 * `undefined` means reqcoon did not answer (binary missing, unreadable output, or error).
 */
export function readRequirementTextHashes(
  root: string | undefined,
  ids: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ReadonlyMap<string, string> | undefined {
  if (!root || ids.length === 0) return undefined
  const { hits, misses } = readCachedHashes(root, ids)
  if (misses.length === 0) return hits
  const entries = readEntriesFromCli(root, misses, env)
  if (!entries) return undefined
  storeCachedEntries(root, entries)
  for (const entry of entries) hits.set(entry.id, entry.textHash)
  return hits
}

/**
 * Async requirement text-hash lookup: stat-validated cache (<0.1ms warm) -> direct in-process
 * `reqcoon` module import (~20-35ms cold, zero subprocess spawn) -> `--hashes-only` CLI fallback.
 */
export async function readRequirementTextHashesAsync(
  root: string | undefined,
  ids: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReadonlyMap<string, string> | undefined> {
  if (!root || ids.length === 0) return undefined
  const { hits, misses } = readCachedHashes(root, ids)
  if (misses.length === 0) return hits

  let entries: ParsedHashEntry[] | undefined
  const mod = await loadReqcoonModule(env)
  if (mod?.readRequirementTextHashes) {
    try {
      const answer = mod.readRequirementTextHashes(root, misses)
      if (Array.isArray(answer?.items)) {
        entries = extractEntries(answer.items)
      }
    } catch {
      // Fall back to CLI if in-process call fails unexpectedly.
    }
  }
  if (!entries) {
    entries = readEntriesFromCli(root, misses, env)
    if (!entries) return undefined
  }
  storeCachedEntries(root, entries)
  for (const entry of entries) hits.set(entry.id, entry.textHash)
  return hits
}

/** Clear cached requirement hashes (for isolated unit tests). */
export function clearRequirementHashCache(): void {
  hashCache.clear()
  loadedReqcoon = undefined
}
