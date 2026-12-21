import { resolve } from "node:path"
import { isClaimActive } from "../core/work-model.js"
import { git } from "../hooks/git-commands.js"
import { gitRepoRoot } from "../hooks/git-checkout.js"
import { CLI_REFUSED } from "../logging/events.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage, usageRefusal } from "../logging/refusal-message.js"
import { primaryCheckoutOf as primaryCheckoutPath } from "../primary/primary-checkout.js"
import type { Store } from "../store/types.js"
import { bootstrapWorktree } from "../worktree/bootstrap-worktree.js"
import { cleanWorktrees } from "../worktree/clean-worktrees.js"
import {
  createSessionWorktree,
  SESSION_WORKTREE_MARKER,
} from "../worktree/create-session-worktree.js"
import { createWorktree } from "../worktree/create-worktree.js"
import { listLinkedWorktreeStates, type WorktreeState } from "../worktree/list-linked-worktree-states.js"
import { recordWorktreeSession } from "../worktree/worktree-session.js"
import { parseArgs, strFlag } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"

/**
 * The `rattorney worktree` command group (SRQ-RAT-151, SRQ-RAT-152, SRQ-RAT-169).
 *
 * The commands work on the worktrees of a repository: they bootstrap a linked worktree, they
 * create one, they list them, and they take away the ones that a landing has marked. Every
 * path they touch is read from the repository - no path of this machine is written in the code.
 */

/** The base branch of the listing when the caller names none. */
const DEFAULT_BASE = "main"

/** The branch a worktree holds. */
function branchOf(path: string): string {
  return git(path, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
}

/**
 * The session that runs the command.
 *
 * The flag of the caller wins over the environment, so a session that creates a worktree for
 * another session can name it.
 */
function sessionOf(flags: Record<string, string | boolean>): string {
  return (
    strFlag(flags, "session") ||
    process.env.RATTORNEY_SESSION_ID ||
    process.env.OPENCODE_SESSION_ID ||
    ""
  )
}

/** The branches of a repository. */
function branchesOf(repoRoot: string): string[] {
  return git(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

/** The exclude file of the repository a worktree belongs to. */
function excludeFileOf(path: string): string {
  return resolve(path, git(path, ["rev-parse", "--git-path", "info/exclude"]).trim())
}

/** The primary checkout of the repository that holds the given worktree. */
function primaryCheckoutOf(repoRoot: string): string {
  return primaryCheckoutPath(repoRoot) ?? repoRoot
}

/** The refusal of a command that runs outside of a repository. */
function notARepository(): string {
  return refusalMessage({
    verdict: "REFUSED: the worktree commands run inside a repository.",
    cause: `The directory ${process.cwd()} is not a repository.`,
    wayOut: "  cd into a checkout of a repository and run the command again.",
  })
}

/**
 * Run the `worktree` command group.
 *
 * The command is refused when the subcommand is not one of the four, or when the directory is
 * not a repository.
 */
export async function runWorktreeCommand(
  sub: string | undefined,
  argv: readonly string[],
  store?: Store,
): Promise<number> {
  if (sub === undefined) {
    reportRefusal(usageRefusal("worktree", "rattorney worktree bootstrap|create|session|list|clean [options]"), CLI_REFUSED)
    return 2
  }
  let repoRoot = ""
  try {
    repoRoot = gitRepoRoot(process.cwd())
  } catch {
    reportRefusal(notARepository(), CLI_REFUSED)
    return 1
  }
  if (sub === "bootstrap") return bootstrapCommand(repoRoot, argv)
  if (sub === "create") return createCommand(repoRoot, argv)
  if (sub === "session") return sessionCommand(repoRoot, argv)
  if (sub === "list") return listCommand(repoRoot, argv)
  if (sub === "clean") return await cleanCommand(repoRoot, argv, store)
  reportRefusal(
    refusalMessage({
      verdict: `REFUSED: "worktree ${sub}" is not a command of the worktree group.`,
      cause: "The worktree group knows bootstrap, create, session, list and clean.",
      wayOut: "  rattorney worktree bootstrap|create|session|list|clean [options]",
    }),
    CLI_REFUSED,
  )
  return 2
}

/**
 * Copy the files of the primary checkout into a linked worktree.
 *
 * The command is idempotent: a second run finds everything in place and changes nothing.
 */
function bootstrapCommand(repoRoot: string, argv: readonly string[]): number {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { positional } = parseArgs(rest)
  const target = resolve(positional[0] ?? repoRoot)
  const primary = primaryCheckoutOf(repoRoot)
  if (target === primary) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the primary checkout is not bootstrapped.",
        cause: `The path ${target} is the primary checkout of the repository; it holds the files already.`,
        wayOut: "  rattorney worktree bootstrap <path of a linked worktree>",
      }),
      CLI_REFUSED,
    )
    return 1
  }
  const result = bootstrapWorktree({
    primaryRoot: primary,
    targetRoot: target,
    branch: branchOf(target),
    excludeFile: excludeFileOf(target),
  })
  if (json) {
    printResult(JSON.stringify({ worktree: target, ...result }, null, 2))
    return 0
  }
  const lines = [
    `The worktree ${target} is bootstrapped.`,
    `Copied files: ${result.copiedFiles.length > 0 ? result.copiedFiles.join(", ") : "none"}`,
    `Copied directories: ${result.copiedDirs.length > 0 ? result.copiedDirs.join(", ") : "none"}`,
    `Linked directories: ${result.linkedDirs.length > 0 ? result.linkedDirs.join(", ") : "none"}`,
    `Written into the exclude file: ${result.excluded.length > 0 ? result.excluded.join(", ") : "nothing"}`,
  ]
  if (result.isolated) lines.push("The branch is an isolated one: no secret and no shared working directory.")
  if (result.skipped.length > 0) lines.push(`Left alone: ${result.skipped.join(", ")}`)
  printResult(lines.join("\n"))
  return 0
}

/**
 * Create a linked worktree on a branch of its own and bootstrap it.
 *
 * The branch of the worktree is new: the path of the worktree is derived from the repository
 * unless the caller names one. The session that creates the worktree is recorded in it, so
 * that the list of the worktrees names the session that owns each of them.
 */
function createCommand(repoRoot: string, argv: readonly string[]): number {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags, positional } = parseArgs(rest)
  const branch = positional[0]
  if (branch === undefined) {
    reportRefusal(
      usageRefusal("worktree create", "rattorney worktree create <branch> [--path <dir>] [--from <ref>] [--session <id>] [--json]"),
      CLI_REFUSED,
    )
    return 2
  }
  const path = typeof flags["path"] === "string" ? resolve(flags["path"]) : undefined
  const from = typeof flags["from"] === "string" ? flags["from"] : undefined
  const session = sessionOf(flags)
  const primary = primaryCheckoutOf(repoRoot)
  try {
    const created = createWorktree({ repoRoot: primary, branch, path, from })
    recordWorktreeSession(created.path, session)
    const bootstrap = bootstrapWorktree({
      primaryRoot: primary,
      targetRoot: created.path,
      branch: created.branch,
      excludeFile: excludeFileOf(created.path),
    })
    if (json) {
      printResult(JSON.stringify({ ...created, session, bootstrap }, null, 2))
      return 0
    }
    printResult(
      [
        `The worktree ${created.path} is created on the branch ${created.branch} and bootstrapped.`,
        `Session: ${session === "" ? "unknown" : session}`,
        `Copied files: ${bootstrap.copiedFiles.length > 0 ? bootstrap.copiedFiles.join(", ") : "none"}`,
        `Copied directories: ${bootstrap.copiedDirs.length > 0 ? bootstrap.copiedDirs.join(", ") : "none"}`,
        `Linked directories: ${bootstrap.linkedDirs.length > 0 ? bootstrap.linkedDirs.join(", ") : "none"}`,
      ].join("\n"),
    )
    return 0
  } catch (cause) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the worktree for the branch ${branch} was not created.`,
        cause: (cause as Error).message,
        wayOut: `  rattorney worktree create ${branch} --path <dir>`,
      }),
      CLI_REFUSED,
      cause as Error,
    )
    return 1
  }
}

/**
 * Create the worktree of a session.
 *
 * The command is the lifecycle call of the worktree of a session: rattorney owns the name,
 * the branch, the path, the bootstrap and the record of the session, so every IDE that asks
 * for the worktree of a session gets the same one.
 */
function sessionCommand(repoRoot: string, argv: readonly string[]): number {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags, positional } = parseArgs(rest)
  const session = positional[0] ?? sessionOf(flags)
  if (session === "") {
    reportRefusal(
      usageRefusal("worktree session", "rattorney worktree session <session-id> [--from <ref>] [--json]"),
      CLI_REFUSED,
    )
    return 2
  }
  const from = typeof flags["from"] === "string" ? flags["from"] : undefined
  try {
    const worktree = createSessionWorktree({ repoRoot, sessionId: session, from })
    if (!worktree.declared) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: the repository does not declare the discipline of the worktree.",
          cause: worktree.reason ?? `the repository ${repoRoot} holds no ${SESSION_WORKTREE_MARKER}.`,
          wayOut: "  rattorney worktree create <branch> --path <dir>",
        }),
        CLI_REFUSED,
      )
      return 1
    }
    if (json) {
      printResult(JSON.stringify({ ...worktree, reason: worktree.reason ?? null }, null, 2))
      return 0
    }
    printResult(
      worktree.created
        ? `The worktree ${worktree.path} of the session ${session} is created on the branch ${worktree.branch} and bootstrapped.`
        : `The worktree ${worktree.path} of the session ${session} exists already.`,
    )
    return 0
  } catch (cause) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the worktree of the session ${session} was not created.`,
        cause: (cause as Error).message,
        wayOut: `  rattorney worktree session ${session}`,
      }),
      CLI_REFUSED,
      cause as Error,
    )
    return 1
  }
}

/**
 * List the linked worktrees with the session that created them, their uncommitted work and the
 * commits they hold that the base branch does not.
 *
 * The base branch is the branch the commits are counted against; the count of a worktree is
 * the number of commits it reaches and the base branch does not.
 */
function listCommand(repoRoot: string, argv: readonly string[]): number {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags } = parseArgs(rest)
  const base = strFlag(flags, "base") ?? DEFAULT_BASE
  const branches = branchesOf(repoRoot)
  if (!branches.includes(base)) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the base branch ${base} is not a branch of the repository.`,
        cause: `The repository ${repoRoot} holds the branch(es): ${branches.length > 0 ? branches.join(", ") : "none"}.`,
        wayOut: "  rattorney worktree list --base <branch>",
      }),
      CLI_REFUSED,
    )
    return 1
  }
  let states: WorktreeState[]
  try {
    states = listLinkedWorktreeStates({ repoRoot, base })
  } catch (cause) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the state of the worktrees could not be read.",
        cause: (cause as Error).message,
        wayOut: "  rattorney worktree list --json",
      }),
      CLI_REFUSED,
      cause as Error,
    )
    return 1
  }
  if (json) {
    printResult(JSON.stringify({ base, worktrees: states }, null, 2))
    return 0
  }
  printResult(textOfWorktreeStates(states, base))
  return 0
}

/** The listing for a person: one line per worktree. */
function textOfWorktreeStates(states: readonly WorktreeState[], base: string): string {
  if (states.length === 0) return "There is no linked worktree."
  const lines = states.map((state) =>
    [
      `  ${state.path}`,
      `branch ${state.branch === "" ? "detached HEAD" : state.branch}`,
      `session ${state.session === "" ? "unknown" : state.session}`,
      state.dirty ? "uncommitted work" : "no uncommitted work",
      `${state.commitsAhead} commit(s) ahead of ${base}`,
    ].join(" — "),
  )
  return [`The linked worktrees of ${base}:`, ...lines].join("\n")
}

/**
 * Remove the linked worktrees that a landing has marked.
 *
 * The command is a dry run until it is told to apply the change. A worktree that carries a
 * change or that a task claims stays.
 */
async function cleanCommand(repoRoot: string, argv: readonly string[], store?: Store): Promise<number> {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags } = parseArgs(rest)
  const apply = flags["apply"] === true
  if (store === undefined) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the clean of the worktrees needs the task records.",
        cause: "Without the records of the tasks the command cannot tell whether a task claims a worktree.",
        wayOut: "  rattorney worktree clean --apply",
      }),
      CLI_REFUSED,
    )
    return 1
  }
  const claimed = await claimedWorktreePaths(store)
  const result = cleanWorktrees({
    repoRoot,
    apply,
    isClaimed: (path) => claimed.has(path),
  })
  if (json) {
    printResult(JSON.stringify({ apply, ...result }, null, 2))
    return 0
  }
  const lines = result.entries.map((entry) =>
    entry.removed
      ? `Removed: ${entry.path} (branch ${entry.branch})`
      : `Kept: ${entry.path} (branch ${entry.branch}) - ${entry.reason}`,
  )
  printResult(
    lines.length > 0
      ? `${apply ? "Removed" : "Would remove"} the linked worktrees:\n${lines.join("\n")}`
      : "There is no linked worktree to remove.",
  )
  return 0
}

/** The paths of the worktrees that a task claims. */
async function claimedWorktreePaths(store: Store): Promise<Set<string>> {
  const docs = await store.listTasks()
  const paths = new Set<string>()
  for (const doc of docs) {
    const claim = doc.value.claim
    if (!isClaimActive(claim, Date.now())) continue
    if (claim?.worktree) paths.add(claim.worktree)
  }
  return paths
}
