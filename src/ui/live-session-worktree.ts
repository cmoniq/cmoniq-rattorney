import { execFile } from "node:child_process"
import { access, readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { gitEnvironment } from "../core/git-environment.js"
import type { MessageRecord } from "../core/model.js"
import type { RequestTriageWorktreeInfo } from "../core/request-triage-probes.js"
import { sessionBranch } from "../worktree/create-session-worktree.js"
import { parseWorktreeListOutput, type WorktreeEntry } from "../worktree/list-worktrees.js"
import { LANDED_REF, parseRepoRefSnapshot, type RepoRefSnapshot } from "../worktree/read-worktree-snapshot.js"
import { WORKTREE_SESSION_FILE } from "../worktree/worktree-session.js"

const DEFAULT_WORKTREE_TTL_MS = 10_000
const DEFAULT_GIT_TIMEOUT_MS = 2_500
const MAX_GIT_BUFFER_BYTES = 8 * 1024 * 1024

export type AsyncGitRunner = (cwd: string, args: readonly string[]) => Promise<string | undefined>

export interface AsyncWorktreeInspectorOptions {
  readonly now?: () => number
  readonly ttlMs?: number
  readonly timeoutMs?: number
  readonly execGit?: AsyncGitRunner
}

function defaultExecGit(timeoutMs: number): AsyncGitRunner {
  const env = gitEnvironment()
  return (cwd, args) =>
    new Promise((resolveGit) => {
      // connection: outside — git
      execFile(
        "git",
        [...args],
        { cwd, encoding: "utf8", env, timeout: timeoutMs, maxBuffer: MAX_GIT_BUFFER_BYTES, windowsHide: true },
        (err, stdout) => resolveGit(err ? undefined : String(stdout ?? "")),
      )
    })
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

function isSessionWorktreeRecord(record: MessageRecord): boolean {
  const repo = record.repo?.replace(/\\/g, "/") ?? ""
  return repo.includes("/.worktrees/") || repo.includes(".worktrees/") || Boolean(record.branch?.startsWith("session/"))
}

function parseMarkTimeMs(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw) * 1000
  const parsed = Date.parse(raw.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z"))
  return Number.isFinite(parsed) ? parsed : undefined
}

async function readWorktreeSessionAsync(worktreePath: string, execGit: AsyncGitRunner): Promise<string> {
  let gitDir: string | undefined
  const dotGit = join(worktreePath, ".git")
  try {
    const info = await stat(dotGit)
    if (info.isDirectory()) gitDir = dotGit
    else if (info.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, "utf8"))
      if (match?.[1]) {
        const candidate = resolve(worktreePath, match[1].trim())
        if (await pathExists(candidate)) gitDir = candidate
      }
    }
  } catch {
    // Fall back to rev-parse below.
  }
  if (!gitDir) gitDir = (await execGit(worktreePath, ["rev-parse", "--absolute-git-dir"]))?.trim()
  if (!gitDir) return ""
  try {
    return (await readFile(join(gitDir, WORKTREE_SESSION_FILE), "utf8")).trim()
  } catch {
    return ""
  }
}

async function isAncestorAsync(repoRoot: string, sha: string, ref: string, execGit: AsyncGitRunner): Promise<boolean> {
  return (await execGit(repoRoot, ["merge-base", "--is-ancestor", sha, ref])) !== undefined
}

async function isHeadInBaseAsync(repoRoot: string, sha: string, refs: RepoRefSnapshot, execGit: AsyncGitRunner): Promise<boolean> {
  if (!sha) return false
  if (sha === refs.mainSha || sha === refs.originMainSha) return true
  if (refs.mainSha !== undefined && (await isAncestorAsync(repoRoot, sha, "refs/heads/main", execGit))) return true
  return refs.originMainSha !== undefined && (await isAncestorAsync(repoRoot, sha, "refs/remotes/origin/main", execGit))
}

async function hasLandedMarkAsync(
  repoRoot: string,
  branch: string,
  head: string,
  nowMs: number,
  refs: RepoRefSnapshot,
  execGit: AsyncGitRunner,
): Promise<boolean> {
  const entries = branch ? refs.landedByBranch.get(branch) : undefined
  if (!entries || entries.length === 0) return false
  const baseRef = refs.originMainSha !== undefined ? "refs/remotes/origin/main" : "refs/heads/main"
  const baseSha = refs.originMainSha ?? refs.mainSha
  if (head && head !== baseSha && (!baseSha || !(await isAncestorAsync(repoRoot, head, baseRef, execGit)))) return false
  for (const { ref, target } of entries) {
    if (head && target !== head && !(await isAncestorAsync(repoRoot, target, head, execGit))) continue
    const slash = ref.lastIndexOf("/")
    const timeMs = slash > 0 ? parseMarkTimeMs(ref.slice(slash + 1)) : undefined
    if (timeMs !== undefined && timeMs <= nowMs) return true
  }
  return false
}

/** Non-blocking, short-TTL cached worktree inspector for `rattorney ui` SSE and HTTP triage enrichment. */
export function createAsyncWorktreeInspector(
  options: AsyncWorktreeInspectorOptions = {},
): (record: MessageRecord, nowMs: number) => Promise<RequestTriageWorktreeInfo> {
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? DEFAULT_WORKTREE_TTL_MS
  const execGit = options.execGit ?? defaultExecGit(options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS)

  const resultCache = new Map<string, { readonly info: RequestTriageWorktreeInfo; readonly atMs: number }>()
  const resultInFlight = new Map<string, Promise<RequestTriageWorktreeInfo>>()
  const worktreesCache = new Map<string, { readonly entries: readonly WorktreeEntry[]; readonly atMs: number }>()
  const refsCache = new Map<string, { readonly refs: RepoRefSnapshot; readonly atMs: number }>()

  const readWorktrees = async (repo: string, ts: number): Promise<readonly WorktreeEntry[]> => {
    const cached = worktreesCache.get(repo)
    if (cached && ts - cached.atMs < ttlMs) return cached.entries
    const out = await execGit(repo, ["worktree", "list", "--porcelain"])
    const entries = out ? parseWorktreeListOutput(out) : []
    worktreesCache.set(repo, { entries, atMs: ts })
    return entries
  }

  const readRefs = async (primary: string, ts: number): Promise<RepoRefSnapshot> => {
    const cached = refsCache.get(primary)
    if (cached && ts - cached.atMs < ttlMs) return cached.refs
    const out = await execGit(primary, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/main", "refs/remotes/origin/main", LANDED_REF])
    const refs = out ? parseRepoRefSnapshot(out) : { mainSha: undefined, originMainSha: undefined, landedByBranch: new Map() }
    refsCache.set(primary, { refs, atMs: ts })
    return refs
  }

  const inspectUncached = async (record: MessageRecord, nowMs: number): Promise<RequestTriageWorktreeInfo> => {
    const repo = record.repo?.trim()
    if (!repo) return { state: "unknown" }
    const looksLikeWorktree = isSessionWorktreeRecord(record)
    if (!(await pathExists(repo))) return { state: looksLikeWorktree ? "missing" : "unknown", path: repo }
    try {
      const worktrees = await readWorktrees(repo, nowMs)
      const primary = worktrees.find((entry) => entry.primary)?.path
      let linked: WorktreeEntry | undefined
      if (primary) {
        const matches: WorktreeEntry[] = []
        for (const entry of worktrees) {
          if (entry.primary || entry.prunable || !(await pathExists(join(entry.path, ".git")))) continue
          if ((await readWorktreeSessionAsync(entry.path, execGit)) === record.session) matches.push(entry)
        }
        const expectedBranch = sessionBranch(record.session)
        linked = matches.find((entry) => entry.branch === expectedBranch) ?? matches[0]
      }
      const targetPath = linked?.path ?? repo
      if (!(await pathExists(targetPath))) return { state: looksLikeWorktree ? "missing" : "unknown", path: targetPath }
      const statusOut = await execGit(targetPath, ["status", "--porcelain"])
      if (statusOut === undefined) return { state: "unknown", path: targetPath }
      if (statusOut.trim().length > 0) return { state: "present-dirty", path: targetPath }
      const head = linked?.head ?? (await execGit(targetPath, ["rev-parse", "HEAD"]))?.trim() ?? ""
      const branch = linked?.branch || record.branch || ""
      if (primary && head) {
        const refs = await readRefs(primary, nowMs)
        if (branch && (await hasLandedMarkAsync(primary, branch, head, nowMs, refs, execGit))) {
          return { state: "landed", path: targetPath, commitsAhead: 0 }
        }
        if (await isHeadInBaseAsync(primary, head, refs, execGit)) {
          return { state: "present-clean", path: targetPath, commitsAhead: 0 }
        }
      }
      return { state: "present-clean", path: targetPath }
    } catch {
      return { state: "unknown", path: repo }
    }
  }

  return async (record: MessageRecord, nowMs: number): Promise<RequestTriageWorktreeInfo> => {
    const repo = record.repo?.trim()
    if (!repo) return { state: "unknown" }
    const key = `${record.session}|${repo}|${record.branch ?? ""}`
    const cached = resultCache.get(key)
    if (cached && now() - cached.atMs < ttlMs) return cached.info
    const pending = resultInFlight.get(key)
    if (pending) return await pending
    const run = inspectUncached(record, nowMs)
      .then((info) => {
        resultCache.set(key, { info, atMs: now() })
        return info
      })
      .finally(() => resultInFlight.delete(key))
    resultInFlight.set(key, run)
    return await run
  }
}
