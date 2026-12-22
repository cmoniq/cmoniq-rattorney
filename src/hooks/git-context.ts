import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { WorktreeFacts } from "../core/main-guard.js"
import { canonical, git, gitInCheckout } from "./git-commands.js"
import { gitCommonDir, gitDir, gitRepoRoot } from "./git-checkout.js"
import { isAgentEnvironment } from "@cmoniq/cmoniq-ide-adapter"

/**
 * The facts about the checkout a hook runs in: its identity, its configuration and the
 * identity of the committer. The hooks read them; they never change them.
 */

/**
 * Facts about the checkout a session works in; `undefined` when the path is no git checkout.
 *
 * Queries git dir, common dir, toplevel, and branch in a single `git rev-parse` subprocess
 * (falling back to individual calls on older git versions without `--path-format=absolute`).
 * The branch of a linked worktree of OpenCode is the literal `HEAD` - such a worktree is a
 * detached HEAD and names no branch at all.
 */
export function readWorktreeFacts(cwd: string): WorktreeFacts | undefined {
  try {
    const raw = gitInCheckout(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
      "--show-toplevel",
      "--abbrev-ref",
      "HEAD",
    ])
    const lines = raw.trimEnd().split("\n")
    if (lines.length === 4 && lines.every((line) => line.length > 0)) {
      const gitDirectory = canonical(lines[0])
      const commonDir = canonical(lines[1])
      return {
        repoRoot: canonical(lines[2]),
        repoCommon: commonDir,
        gitDir: gitDirectory,
        branch: lines[3].trim(),
        // In the primary checkout both directories are the same; a linked worktree has its own.
        isPrimaryCheckout: gitDirectory === commonDir,
      }
    }
  } catch {
    // Fall back to separate calls for older git builds without `--path-format=absolute`.
  }
  try {
    const gitDirectory = gitDir(cwd)
    const commonDir = gitCommonDir(cwd)
    return {
      repoRoot: gitRepoRoot(cwd),
      repoCommon: commonDir,
      gitDir: gitDirectory,
      branch: gitInCheckout(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
      isPrimaryCheckout: gitDirectory === commonDir,
    }
  } catch {
    return undefined
  }
}

/** The name of the file that holds the switch of the checkout guard. */
export const CHECKOUT_GUARD_FILE = "rattorney-guard-checkout"

/**
 * The mode the checkout guard runs in, read from the file of the checkout.
 *
 * The file lives in the git directory of the checkout, which is per checkout: `.git/` in the
 * primary checkout, `.git/worktrees/<name>/` in a linked worktree. That is what makes the
 * switch of one checkout independent of the others.
 */
export function readCheckoutGuardMode(gitDirectory: string): string {
  try {
    return readFileSync(join(gitDirectory, CHECKOUT_GUARD_FILE), "utf8").trim()
  } catch {
    // No file in the checkout means no opinion of the checkout.
    return ""
  }
}

/** Read a git config value of the checkout (empty when the key is unset). */
export function gitConfigGet(cwd: string, key: string): string {
  try {
    return git(cwd, ["config", "--get", key]).trim()
  } catch {
    // `git config --get` exits with 1 when the key is unset.
    return ""
  }
}

/** Read a git config value of the user (empty when the key is unset). */
export function gitConfigGetGlobal(key: string): string {
  try {
    return git(process.cwd(), ["config", "--global", "--get", key]).trim()
  } catch {
    return ""
  }
}

export function gitPushRemotes(cwd: string): string {
  try {
    const out = git(cwd, ["remote", "-v"])
      .split("\n")
      .filter((line) => line.includes("(push)"))
      .map((line) => `  ${line}`)
      .join("\n")
    return out || "  (no remote is configured - a push would go nowhere)"
  } catch {
    return "  (no remote is configured - a push would go nowhere)"
  }
}
/**
 * Whether the commit in flight comes from the owner at the keyboard rather than from an agent.
 *
 * An agent commits inside a session, and its IDE marks the environment of the hook.
 * An agent identity in the git config marks the commit as the agent's as well - whoever ran
 * git. The owner is the reviewer of his own commit, so the owner's commit needs no token.
 */
export function isOwnerCommit(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isAgentEnvironment(env)) return false
  let author = ""
  try {
    author = (git(cwd, ["var", "GIT_AUTHOR_IDENT"]).match(/<([^>]*)>/)?.[1] ?? "").trim().toLowerCase()
  } catch {
    // A repository without an identity cannot name an agent - the commit is the owner's.
  }
  if (!author) return true
  for (const key of ["hermes.agent.email", "rattorney.agent.email"]) {
    const agentEmail = (gitConfigGet(cwd, key) || gitConfigGetGlobal(key)).trim().toLowerCase()
    if (agentEmail && agentEmail === author) return false
  }
  return true
}
