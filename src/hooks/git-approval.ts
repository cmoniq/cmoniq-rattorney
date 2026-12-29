import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"
import { REDACTED } from "@cmoniq/cmoniq-logging"
import { isRequestInProgress, RECORD_SCHEMA_VERSION } from "../core/model.js"
import type { ApprovalSource, ApprovalToken, Store } from "../store/types.js"
import { git } from "./git-commands.js"
import { gitPushRemotes } from "./git-context.js"
import { gitCommonDir, gitDir } from "./git-checkout.js"
import { redactUnifiedDiff } from "./redact-diff.js"

/**
 * The approval of a commit: the tree it records, the token that binds it and the ledger that
 * keeps it. The hooks ask this module whether a commit is approved.
 */

/** The sha of a ref that does not exist - git writes it in a push line of a new branch. */
export const NULL_SHA = "0000000000000000000000000000000000000000"

/**
 * The paths of a request that carry content of the commit.
 *
 * A path that `git add` refuses would make the approval tree impossible to build, and the
 * validated request would carry no approval at all. Three kinds of paths are refused by git and
 * belong to the working space of the agent rather than to the commit:
 *
 * - a scratch file outside the repository,
 * - a path that git ignores,
 * - a path that git does not know and that is not on the disk.
 *
 * A file that is gone from the working tree still counts when git knows it - the commit may
 * delete it.
 */
/** Batch `git check-ignore --stdin -z` for in-repo paths; falls back per-path on unexpected git errors. */
function ignoredRepoPaths(cwd: string, relPaths: readonly string[]): Set<string> {
  if (relPaths.length === 0) return new Set()
  const res = spawnSync("git", ["check-ignore", "--stdin", "-z"], {
    cwd,
    input: relPaths.join("\0"),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
  if (!res.error && (res.status === 0 || res.status === 1)) {
    const out = res.stdout ?? ""
    if (!out) return new Set()
    return new Set(out.split("\0").filter((entry) => entry.length > 0))
  }
  const ignored = new Set<string>()
  for (const rel of relPaths) {
    try {
      git(cwd, ["check-ignore", "-q", "--", rel])
      ignored.add(rel)
    } catch {
      // Not ignored.
    }
  }
  return ignored
}

/** Batch `git ls-files -z -- ...paths` to identify tracked files that were deleted from disk. */
function trackedMissingPaths(cwd: string, missingRels: readonly string[]): Set<string> {
  if (missingRels.length === 0) return new Set()
  const tracked = new Set<string>()
  for (let i = 0; i < missingRels.length; i += 200) {
    const chunk = missingRels.slice(i, i + 200)
    try {
      const out = git(cwd, ["ls-files", "-z", "--", ...chunk])
      for (const entry of out.split("\0")) {
        if (entry.length > 0) tracked.add(entry)
      }
    } catch {
      for (const rel of chunk) {
        try {
          git(cwd, ["ls-files", "--error-unmatch", "--", rel])
          tracked.add(rel)
        } catch {
          // Untracked and absent from disk.
        }
      }
    }
  }
  return tracked
}

export function gitApprovedPaths(cwd: string, paths: string[]): string[] {
  const root = resolve(cwd)
  const candidates: Array<{ readonly raw: string; readonly abs: string; readonly rel: string }> = []
  for (const p of paths) {
    const abs = resolve(root, p)
    const rel = relative(root, abs)
    if (rel.startsWith("..") || isAbsolute(rel)) continue
    candidates.push({ raw: p, abs, rel })
  }
  const nonEmptyRels = [...new Set(candidates.map((c) => c.rel).filter((r) => r.length > 0))]
  const ignored = ignoredRepoPaths(cwd, nonEmptyRels)
  const missingRels: string[] = []
  const surviving = candidates.filter((c) => {
    if (c.rel === "") return true
    if (ignored.has(c.rel)) return false
    if (!existsSync(c.abs)) missingRels.push(c.rel)
    return true
  })
  const trackedMissing = trackedMissingPaths(cwd, [...new Set(missingRels)])
  return surviving
    .filter((c) => c.rel === "" || existsSync(c.abs) || trackedMissing.has(c.rel))
    .map((c) => c.raw)
}

/**
 * Compute the exact tree hash a commit of `paths` would record (HEAD + working tree for `paths`,
 * or current index when `paths` is empty). Handles unborn repositories without HEAD.
 *
 * Stages paths in batches for speed and falls back to per-path staging on failure so a path
 * that matches nothing fails naming that exact path.
 */
export function gitBuildApprovedTree(cwd: string, paths: string[]): string {
  if (paths.length === 0) {
    return git(cwd, ["write-tree"]).trim()
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "rattorney-idx-"))
  const tmpIndex = join(tmpDir, "index")
  const env = { GIT_INDEX_FILE: tmpIndex }
  try {
    try {
      git(cwd, ["read-tree", "HEAD"], env)
    } catch {
      git(cwd, ["read-tree", "--empty"], env)
    }
    for (let i = 0; i < paths.length; i += 200) {
      const chunk = paths.slice(i, i + 200)
      try {
        git(cwd, ["add", "-A", "--", ...chunk], env)
      } catch {
        for (const p of chunk) {
          try {
            git(cwd, ["add", "-A", "--", p], env)
          } catch {
            throw new Error(`the path cannot be approved: ${p}`)
          }
        }
      }
    }
    return git(cwd, ["write-tree"], env).trim()
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

/** Section header emitted by `gitCommitShow()` whenever secret-shaped spans were masked. */
const MASKED_SECRETS_WARNING_HEADER = "=== WARNING: secret-shaped values masked ==="

export function gitCommitShow(cwd: string, paths: string[], opts?: { requestId?: string }): string {
  const lines: string[] = ["=== the repository ===", gitPushRemotes(cwd), ""]
  if (opts?.requestId) {
    lines.push("=== the request ===", `  ${opts.requestId}`, "")
  }
  let rawDiff: string
  if (paths.length === 0) {
    lines.push("=== the staged paths ===")
    lines.push(git(cwd, ["diff", "--cached", "--stat"]).trimEnd())
    rawDiff = git(cwd, ["diff", "--cached"]).trimEnd()
  } else {
    lines.push("=== the paths ===")
    for (const p of paths) lines.push(`  ${p}`)
    try {
      rawDiff = git(cwd, ["diff", "HEAD", "--", ...paths]).trimEnd()
    } catch {
      rawDiff = git(cwd, ["diff", "--cached", "--", ...paths]).trimEnd()
    }
  }
  const { diff, maskedCount } = redactUnifiedDiff(rawDiff)
  if (maskedCount > 0) {
    const unit = maskedCount === 1 ? "value" : "values"
    lines.push(
      "",
      MASKED_SECRETS_WARNING_HEADER,
      `  ${maskedCount} secret-shaped ${unit} masked as ${REDACTED} in the diff below (display-only; working tree, Git index, and commit tree hash are unchanged).`,
      "  Inspect the underlying files before approving this commit so a real credential is not committed.",
    )
  }
  lines.push("", "=== the diff to read ===", diff)
  return lines.join("\n")
}

export async function gitCommitApprove(
  store: Store,
  cwd: string,
  paths: string[],
  opts?: {
    requestId?: string
    sessionId?: string
    allowUnvalidated?: boolean
    /** Approve the tree of an existing commit - the landing of a branch names a commit, not a checkout. */
    fromSha?: string
    source?: ApprovalSource
    /** Precomputed tree hash & token key from the same validation call to avoid redundant git forks. */
    precomputed?: { readonly tree: string; readonly tokenKey?: string }
  },
): Promise<{ repo: string; tree: string; paths: string[] }> {
  if (opts?.requestId && !opts.allowUnvalidated) {
    const rec = await store.findMessageByRequestId(opts.requestId)
    const req = rec?.requests.find((r) => r.id === opts.requestId)
    if (req && !req.validation && isRequestInProgress(req)) {
      throw new Error(
        `Refused to bind commit approval for request ${opts.requestId}: it has not been validated yet. Call validate_request with observed evidence first (or pass --allow-unvalidated to override).`,
      )
    }
  }
  const tokenKey = opts?.precomputed?.tokenKey ?? gitDir(cwd)
  const tree = opts?.fromSha
    ? git(cwd, ["rev-parse", `${opts.fromSha}^{tree}`]).trim()
    : (opts?.precomputed?.tree ?? gitBuildApprovedTree(cwd, paths))
  await store.putApprovalToken({
    id: "",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "approval-token",
    repo: tokenKey,
    tree,
    paths,
    ...(opts?.requestId ? { requestId: opts.requestId } : {}),
    ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts?.source ? { source: opts.source } : {}),
    pending: false,
    createdAt: new Date().toISOString(),
  })
  return { repo: tokenKey, tree, paths }
}

export async function gitRecordApprovedCommit(
  store: Store,
  cwd: string,
  opts?: { sha?: string; requestId?: string; sessionId?: string; source?: ApprovalSource },
): Promise<{ repo: string; sha: string; tree: string }> {
  const ledgerKey = gitCommonDir(cwd)
  const rev = opts?.sha?.trim() || "HEAD"
  const sha = git(cwd, ["rev-parse", rev]).trim()
  const tree = git(cwd, ["rev-parse", `${sha}^{tree}`]).trim()
  await store.recordApprovedCommit({
    id: "",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "commit-ledger",
    repo: ledgerKey,
    sha,
    tree,
    ...(opts?.requestId ? { requestId: opts.requestId } : {}),
    ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts?.source ? { source: opts.source } : {}),
    approvedAt: new Date().toISOString(),
  })
  return { repo: ledgerKey, sha, tree }
}

export async function gitIsCommitApproved(store: Store, cwd: string, sha?: string): Promise<boolean> {
  const ledgerKey = gitCommonDir(cwd)
  const resolved = git(cwd, ["rev-parse", sha?.trim() || "HEAD"]).trim()
  return await store.isCommitApproved(ledgerKey, resolved)
}

/**
 * Whether the ledger holds the content of the commit.
 *
 * A rebase or a squash rewrites the SHA and keeps the tree, so the content is what the
 * ledger answers for.
 */
export async function gitIsTreeApproved(store: Store, cwd: string, sha?: string): Promise<boolean> {
  const ledgerKey = gitCommonDir(cwd)
  const resolved = git(cwd, ["rev-parse", sha?.trim() || "HEAD"]).trim()
  const tree = git(cwd, ["rev-parse", `${resolved}^{tree}`]).trim()
  return await store.isTreeApproved(ledgerKey, tree)
}

/**
 * The approval of a commit that a later hook refused, when it covers exactly the staged tree.
 *
 * pre-commit hands the approval to post-commit as pending. When a later hook (commit-msg) refuses
 * the commit, git makes no commit, post-commit never runs and the approval stays pending. The same
 * staged tree is the same approved content - only the message was wrong - so the approval still
 * covers it; a different tree needs an approval of its own.
 *
 * Returns the pending token as a live one, or undefined when there is none, when it was given
 * for other content, or when the store cannot be read (the caller then refuses as before).
 */
export async function leftoverApprovalOf(
  store: Store,
  tokenKey: string,
  commitTree: string,
): Promise<ApprovalToken | undefined> {
  try {
    const pending = await store.getApprovalToken(tokenKey, true)
    return pending && pending.tree === commitTree ? { ...pending, pending: false } : undefined
  } catch {
    return undefined
  }
}
