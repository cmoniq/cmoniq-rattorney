import { existsSync } from "node:fs"
import { git } from "../hooks/git-commands.js"

/**
 * The checks a realignment of the primary checkout has to pass.
 *
 * The realignment moves the local base branch onto the remote base branch. Before it does,
 * git has to prove that the move loses nothing: every local commit has an equivalent
 * upstream, nothing is staged, no operation runs, and the state did not move between the
 * checks and the reset.
 */

/** One check of a realignment. */
export interface RealignCheck {
  /** The name of the check. */
  readonly name: string
  /** Whether the check passed. */
  readonly ok: boolean
  /** The line the check prints. */
  readonly line: string
}

/** What the checks of a realignment found. */
export interface RealignCheckResult {
  /** Every check, in the order they ran. */
  readonly checks: readonly RealignCheck[]
  /** The number of checks that failed. */
  readonly failed: number
  /** The commit of the local base branch that was checked. */
  readonly mainSha: string
  /** The commit of the remote base branch that was checked. */
  readonly upstreamSha: string
}

/** What the checks need to know. */
export interface RealignCheckOptions {
  /** The path of the checkout that holds the local base branch. */
  readonly checkoutPath: string
  /** The local base branch. */
  readonly base: string
  /** The remote base branch, as git names it (`origin/main`). */
  readonly upstream: string
}

/** The markers of the git operations that may be in progress. */
const OPERATION_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "sequencer",
  "rebase-merge",
  "rebase-apply",
]

/** The flag of an index entry that was added with the intent to add. */
const INTENT_TO_ADD_FLAG = 0x20000000

/**
 * Run every check of a realignment.
 *
 * The checks do not stop at the first one that fails: a session learns all of them in one
 * run.
 */
export function runRealignChecks(options: RealignCheckOptions): RealignCheckResult {
  const mainSha = shaOf(options.checkoutPath, options.base)
  const upstreamSha = shaOf(options.checkoutPath, options.upstream)
  const ahead = countAhead(options)
  const checks: RealignCheck[] = [
    checkAhead(options, ahead),
    checkCherry(options, ahead),
    checkIndex(options),
    checkOperation(options),
  ]
  return {
    checks,
    failed: checks.filter((check) => !check.ok).length,
    mainSha,
    upstreamSha,
  }
}

/** The number of commits of the local base branch that the remote base branch does not hold. */
export function countAhead(options: RealignCheckOptions): number {
  try {
    const counts = git(options.checkoutPath, [
      "rev-list",
      "--left-right",
      "--count",
      `${options.base}...${options.upstream}`,
    ])
    const ahead = Number.parseInt(counts.trim().split(/\s+/)[0] ?? "", 10)
    return Number.isFinite(ahead) ? ahead : 0
  } catch {
    return 0
  }
}

/** The commit a ref stands at; the empty text when git cannot answer. */
function shaOf(checkoutPath: string, ref: string): string {
  try {
    return git(checkoutPath, ["rev-parse", ref]).trim()
  } catch {
    return ""
  }
}

/** The local base branch must be ahead and must hold no merge commit. */
function checkAhead(options: RealignCheckOptions, ahead: number): RealignCheck {
  if (ahead === 0) {
    return failed("ahead", `local ${options.base} is ahead of ${options.upstream}: it is not.`)
  }
  let merges = ""
  try {
    merges = git(options.checkoutPath, ["rev-list", "--merges", `${options.upstream}..${options.base}`]).trim()
  } catch {
    merges = ""
  }
  if (merges !== "") {
    return failed(
      "ahead",
      `local ${options.base} holds no merge commit: it holds ${linesOf(merges).length}.`,
    )
  }
  return passed("ahead", `local ${options.base} is ${ahead} commit(s) ahead and holds no merge commit.`)
}

/** Every local commit must have an equivalent upstream. */
function checkCherry(options: RealignCheckOptions, ahead: number): RealignCheck {
  let lines: string[] = []
  try {
    lines = linesOf(git(options.checkoutPath, ["cherry", options.upstream, options.base]))
  } catch {
    lines = []
  }
  if (lines.length !== ahead) {
    return failed(
      "cherry",
      `git cherry lists every local commit: it lists ${lines.length} of ${ahead}.`,
    )
  }
  const without = lines.filter((line) => line.startsWith("+"))
  if (without.length > 0) {
    if (isTreeEquivalentUpstream(options, without)) {
      return passed(
        "cherry",
        "every local commit has an equivalent upstream (verified by merge-tree).",
      )
    }
    return failed(
      "cherry",
      `every local commit has an equivalent upstream: ${without.length} commit(s) have none.\n` +
        without.map((line) => `      ${line}`).join("\n"),
    )
  }
  return passed("cherry", "every local commit has an equivalent upstream.")
}

/**
 * Prove that local commits whose patch-ids shifted (for example because an upstream commit
 * changed a neighboring context line before a rebase) are still completely present upstream.
 *
 * Fails closed on empty/root commits, missing merge-bases, conflicts, differing merged trees,
 * or read-only/unsupported git environments.
 */
function isTreeEquivalentUpstream(
  options: RealignCheckOptions,
  unmatchedLines: readonly string[],
): boolean {
  const shas = unmatchedLines
    .map((line) => line.replace(/^\+\s+/, "").trim())
    .filter((sha) => sha !== "")
  if (shas.length === 0 || shas.length !== unmatchedLines.length) return false

  for (const sha of shas) {
    const commitTree = shaOf(options.checkoutPath, `${sha}^{tree}`)
    const parentTree = shaOf(options.checkoutPath, `${sha}^^{tree}`)
    if (commitTree === "" || parentTree === "" || commitTree === parentTree) return false
  }

  const upstreamTree = shaOf(options.checkoutPath, `${options.upstream}^{tree}`)
  const baseTree = shaOf(options.checkoutPath, `${options.base}^{tree}`)
  if (upstreamTree === "" || baseTree === "") return false

  let mergeBase = ""
  try {
    mergeBase = git(options.checkoutPath, ["merge-base", options.upstream, options.base]).trim()
  } catch {
    return false
  }
  const mergeBaseTree = mergeBase === "" ? "" : shaOf(options.checkoutPath, `${mergeBase}^{tree}`)
  if (mergeBaseTree === "" || baseTree === mergeBaseTree) return false

  try {
    const mergedTree = git(options.checkoutPath, [
      "merge-tree",
      "--write-tree",
      "--no-messages",
      options.upstream,
      options.base,
    ])
      .trim()
      .split(/\r?\n/)[0]
      ?.trim()
    return mergedTree === upstreamTree
  } catch {
    return false
  }
}

/** Nothing may be staged, unmerged or added with the intent to add. */
function checkIndex(options: RealignCheckOptions): RealignCheck {
  const problems: string[] = []
  if (exitCodeOf(options.checkoutPath, ["diff", "--cached", "--quiet"]) === 1) {
    problems.push("nothing is staged: the index holds staged changes.")
  }
  let unmerged = ""
  try {
    unmerged = git(options.checkoutPath, ["ls-files", "-u"]).trim()
  } catch {
    unmerged = ""
  }
  if (unmerged !== "") {
    problems.push(`there are no unmerged entries: there are ${linesOf(unmerged).length}.`)
  }
  const intent = countIntentToAdd(options.checkoutPath)
  if (intent > 0) {
    problems.push(`nothing is added with intent to add: ${intent} entries are.`)
  }
  if (problems.length > 0) {
    return failed("index", problems.join(" "))
  }
  return passed("index", "nothing is staged, nothing is unmerged, nothing is added with intent to add.")
}

/** The number of index entries that were added with the intent to add. */
function countIntentToAdd(checkoutPath: string): number {
  let debug = ""
  try {
    debug = git(checkoutPath, ["ls-files", "--debug"])
  } catch {
    return 0
  }
  let count = 0
  for (const line of linesOf(debug)) {
    // The flags stand in the line of the size: "size: 5\tflags: 0".
    const fields = line.split(/\s+/)
    const at = fields.indexOf("flags:")
    if (at < 0) continue
    const flags = Number.parseInt(fields[at + 1] ?? "", 16)
    if (Number.isFinite(flags) && (flags & INTENT_TO_ADD_FLAG) !== 0) count += 1
  }
  return count
}

/** No operation may be in progress, and no lock may lie. */
function checkOperation(options: RealignCheckOptions): RealignCheck {
  for (const marker of OPERATION_MARKERS) {
    const path = gitPathOf(options.checkoutPath, marker)
    if (path !== "" && existsSync(path)) {
      return failed("operation", `no operation is in progress: ${marker} exists.`)
    }
  }
  const lock = gitPathOf(options.checkoutPath, "index.lock")
  if (lock !== "" && existsSync(lock)) {
    return failed(
      "operation",
      "there is no index.lock: there is one. This command never deletes a lock.",
    )
  }
  return passed("operation", "no operation is in progress and no index.lock lies.")
}

/**
 * The state must be the state that was checked.
 *
 * The checks describe a moment, and the moment may be gone by the time the reset runs.
 */
export function checkRealignUnchanged(
  options: RealignCheckOptions,
  mainSha: string,
  upstreamSha: string,
): RealignCheck {
  const nowMain = shaOf(options.checkoutPath, options.base)
  const nowUpstream = shaOf(options.checkoutPath, options.upstream)
  if (nowMain !== mainSha || nowUpstream !== upstreamSha) {
    return failed("unchanged", `main and ${options.upstream} are the commits that were checked: they moved.`)
  }
  let branch = ""
  try {
    branch = git(options.checkoutPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim()
  } catch {
    branch = ""
  }
  if (branch !== options.base) {
    return failed("unchanged", `the checkout is still on ${options.base}: it is on ${branch || "no branch"}.`)
  }
  return passed("unchanged", `main and ${options.upstream} are the commits that were checked, and the checkout is on ${options.base}.`)
}

/** The path of a file of the git directory of a checkout; the empty text when git cannot answer. */
function gitPathOf(checkoutPath: string, name: string): string {
  try {
    return git(checkoutPath, ["rev-parse", "--path-format=absolute", "--git-path", name]).trim()
  } catch {
    return ""
  }
}

/** The exit code of a git command; 0 when the command works. */
function exitCodeOf(cwd: string, args: string[]): number {
  try {
    git(cwd, args)
    return 0
  } catch (cause) {
    const status = (cause as { status?: number }).status
    return typeof status === "number" ? status : 1
  }
}

/** The lines of a text; the empty list when the text is empty. */
function linesOf(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "")
}

/** A check that passed. */
function passed(name: string, line: string): RealignCheck {
  return { name, ok: true, line: `  [x] ${line}` }
}

/** A check that failed. */
function failed(name: string, line: string): RealignCheck {
  return { name, ok: false, line: `  [ ] ${line}` }
}
