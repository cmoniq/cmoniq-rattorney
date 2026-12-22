import { statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { WorktreeFacts } from "../core/main-guard.js"
import { gitConfigGet, gitConfigGetGlobal, readWorktreeFacts } from "./git-context.js"

/** Maximum distinct directories or config entries held in one warm hook process. */
const MAX_CACHE_ENTRIES = 32

function fileSignature(path: string): string {
  try {
    const st = statSync(path)
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
  } catch {
    return "missing"
  }
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function globalGitConfigSignature(): string | undefined {
  if (process.env.GIT_CONFIG_COUNT || process.env.GIT_CONFIG_NOSYSTEM) return undefined
  const explicit = process.env.GIT_CONFIG_GLOBAL?.trim()
  if (explicit) return fileSignature(explicit)
  const home = process.env.HOME?.trim() || homedir()
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config")
  return `${fileSignature(join(home, ".gitconfig"))}|${fileSignature(join(xdg, "git", "config"))}`
}

/**
 * Stat-validated cache for `readWorktreeFacts`.
 *
 * Invalidates immediately when `<gitDir>/HEAD` changes inode, size, or timestamp (branch
 * switch, detach, or worktree mutation) so warm hook daemons avoid repeated `git` forks
 * without serving stale branch facts.
 */
export function createWorktreeFactsCache(
  resolve: (dir: string) => WorktreeFacts | undefined = readWorktreeFacts,
): (dir: string) => WorktreeFacts | undefined {
  const cache = new Map<string, { readonly facts: WorktreeFacts; readonly headSig: string }>()
  return (dir: string): WorktreeFacts | undefined => {
    const cached = cache.get(dir)
    if (cached) {
      const currentSig = fileSignature(join(cached.facts.gitDir, "HEAD"))
      if (currentSig !== "missing" && currentSig === cached.headSig) {
        return cached.facts
      }
      cache.delete(dir)
    }
    const facts = resolve(dir)
    if (!facts) return undefined
    const headSig = fileSignature(join(facts.gitDir, "HEAD"))
    if (headSig !== "missing") {
      boundedSet(cache, dir, { facts, headSig })
    }
    return facts
  }
}

/**
 * Stat-validated cache for local and global `git config --get` lookups.
 *
 * Keys local lookups on `<repoCommon>/config` + `<repoCommon>/config.worktree` stat signatures
 * and global lookups on `~/.gitconfig` + `$XDG_CONFIG_HOME/git/config` so any `git config`
 * mutation invalidates immediately while steady-state write hooks spawn zero `git` processes.
 */
export function createGitConfigCache(
  readLocal: (cwd: string, key: string) => string = gitConfigGet,
  readGlobal: (key: string) => string = gitConfigGetGlobal,
): {
  readonly getLocal: (repoRoot: string, repoCommon: string | undefined, key: string) => string
  readonly getGlobal: (key: string) => string
} {
  const localCache = new Map<string, { readonly value: string; readonly sig: string }>()
  const globalCache = new Map<string, { readonly value: string; readonly sig: string }>()

  const getLocal = (repoRoot: string, repoCommon: string | undefined, key: string): string => {
    if (!repoCommon || process.env.GIT_CONFIG_COUNT) return readLocal(repoRoot, key)
    const sig = `${fileSignature(join(repoCommon, "config"))}|${fileSignature(join(repoCommon, "config.worktree"))}`
    const cacheKey = `${repoRoot}\0${key}`
    const cached = localCache.get(cacheKey)
    if (cached && cached.sig === sig) return cached.value
    const value = readLocal(repoRoot, key)
    boundedSet(localCache, cacheKey, { value, sig })
    return value
  }

  const getGlobal = (key: string): string => {
    const sig = globalGitConfigSignature()
    if (!sig) return readGlobal(key)
    const cached = globalCache.get(key)
    if (cached && cached.sig === sig) return cached.value
    const value = readGlobal(key)
    boundedSet(globalCache, key, { value, sig })
    return value
  }

  return { getLocal, getGlobal }
}
