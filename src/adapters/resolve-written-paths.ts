import { resolve } from "node:path"
import { isShellTool } from "@cmoniq/cmoniq-ide-adapter"
import { knownWrites } from "../core/known-writes.js"
import { extractWrittenPaths } from "../core/write-detect.js"
import { isInsideCheckout, toRepoRelative } from "./opencode-format.js"

/** Resolved paths written by a finished tool call for contract tracking and rizzstructions. */
export interface ResolvedToolWrites {
  /** Repo-relative paths recorded on the session's message record (commit approval & overlap). */
  readonly relatives: readonly string[]
  /** Absolute paths published as `lastWrite` for rizzstructions handbook and trigger matching. */
  readonly lastWritePaths: readonly string[]
}

function dedupe(paths: readonly string[]): string[] {
  const out: string[] = []
  for (const entry of paths) {
    if (entry && !out.includes(entry)) out.push(entry)
  }
  return out
}

/**
 * Resolve the written paths of a completed tool call.
 *
 * In a dedicated session worktree, `ide-adapter` attaches authoritative Git before/after
 * `changedPaths` (including `[]` when a call changed zero worktree files). Those repo-relative
 * paths replace static shell parsing for in-repo writes so scripts and `git apply` are tracked
 * accurately without bogus shell tokens; external out-of-repo writes from `knownWrites` remain
 * visible to `lastWrite` for cross-project handbook selection.
 *
 * In shared checkouts (where `changedPaths` is `undefined`), static parsing in `write-detect.ts`
 * and `known-writes.ts` remains the fallback.
 */
export function resolveToolAfterWrites(params: {
  readonly tool: string
  readonly input: Record<string, unknown>
  readonly cwd: string
  readonly repoRoot: string
  readonly changedPaths: readonly string[] | undefined
}): ResolvedToolWrites {
  const { tool, input, cwd, repoRoot, changedPaths } = params
  if (changedPaths === undefined) {
    const rawPaths = extractWrittenPaths(tool, input, cwd)
    return {
      relatives: rawPaths.map((p) => toRepoRelative(p, cwd, repoRoot)),
      lastWritePaths: knownWrites(tool, input, cwd),
    }
  }

  const normalizedGit = dedupe(changedPaths.map((p) => p.replace(/\\/g, "/")))
  const gitAbsolute = normalizedGit.map((p) => resolve(repoRoot, p))

  // Preserve external (out-of-repo) writes for cross-project rizzstructions handbooks while
  // keeping in-repo attribution strictly Git-backed in dedicated session worktrees.
  const externalKnown = knownWrites(tool, input, cwd).filter((p) => !isInsideCheckout(p, repoRoot))
  const externalDirect = isShellTool(tool)
    ? []
    : extractWrittenPaths(tool, input, cwd)
        .map((p) => resolve(cwd, p))
        .filter((p) => !isInsideCheckout(p, repoRoot))

  return {
    relatives: dedupe([...normalizedGit, ...externalDirect]),
    lastWritePaths: dedupe([...gitAbsolute, ...externalKnown]),
  }
}
