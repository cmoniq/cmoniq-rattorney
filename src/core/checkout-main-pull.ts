/**
 * Primary-checkout guard exception for pulling `main` (SRQ-RAT-075).
 *
 * Allows safe `git pull` invocations that update `main` in the primary checkout while failing
 * closed on config/program-executing flags (`-c`, `--config-env`, `--upload-pack`), non-`main`
 * branches or refspecs, and bare `git pull` when the primary checkout is not known to be on `main`.
 */

/** Git global flags accepted before `pull` without injecting hooks or config programs. */
const SAFE_GIT_PULL_GLOBAL_FLAGS = new Set([
  "--no-pager", "--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs",
])

/** Boolean flags accepted on `git pull` for the primary-checkout `main`-pull exception. */
const SAFE_GIT_PULL_BOOL_FLAGS = new Set([
  "-q", "--quiet", "-v", "--verbose", "--ff", "--no-ff", "--ff-only", "-r", "--rebase", "--no-rebase",
  "--autostash", "--no-autostash", "--stat", "-n", "--no-stat", "--prune", "-p", "--tags", "--no-tags",
  "--no-edit", "--commit", "--no-commit", "--verify-signatures", "--no-verify-signatures", "--progress",
  "--no-progress", "--no-recurse-submodules", "-4", "--ipv4", "-6", "--ipv6",
])

/** Value flags accepted on `git pull` (either `--flag value` or `--flag=value`). */
const SAFE_GIT_PULL_VALUE_FLAGS = new Set(["--depth", "-j", "--jobs"])

/** Valid `--rebase=<mode>` values accepted on `git pull`. */
const SAFE_GIT_PULL_REBASE_MODES = new Set(["true", "false", "merges", "interactive", "preserve"])

/** Valid `--recurse-submodules=<mode>` values accepted on `git pull`. */
const SAFE_GIT_PULL_SUBMODULE_MODES = new Set(["yes", "no", "on-demand"])

/** Safe remote name: a bare identifier such as `origin` or `upstream` (no URL, path, or refspec colon). */
const SAFE_REMOTE_NAME = /^[A-Za-z0-9._-]+$/

/** Refspecs that unambiguously target `main`. */
const MAIN_REFSPECS = new Set(["main", "refs/heads/main"])

/**
 * Whether a `git` invocation is a safe `git pull` of `main` (exempt from the primary-checkout guard).
 */
export function isMainPullGit(args: readonly string[], primaryBranch: string | undefined): boolean {
  if (primaryBranch !== undefined && primaryBranch !== "main") return false
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === "-C") {
      if (i + 1 >= args.length) return false
      i += 2
      continue
    }
    if (arg.startsWith("-C=") || SAFE_GIT_PULL_GLOBAL_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith("-")) return false
    break
  }
  if (args[i] !== "pull") return false
  const rest = args.slice(i + 1)
  const operands: string[] = []
  let afterDoubleDash = false
  for (let j = 0; j < rest.length; j += 1) {
    const arg = rest[j]
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      if (SAFE_GIT_PULL_BOOL_FLAGS.has(arg)) continue
      if (SAFE_GIT_PULL_VALUE_FLAGS.has(arg)) {
        if (j + 1 >= rest.length) return false
        j += 1
        continue
      }
      if (arg.startsWith("--rebase=")) {
        if (!SAFE_GIT_PULL_REBASE_MODES.has(arg.slice("--rebase=".length))) return false
        continue
      }
      if (arg.startsWith("--recurse-submodules=")) {
        if (!SAFE_GIT_PULL_SUBMODULE_MODES.has(arg.slice("--recurse-submodules=".length))) return false
        continue
      }
      if (arg.startsWith("--depth=") || arg.startsWith("--jobs=")) continue
      return false
    }
    operands.push(arg)
  }
  if (operands.length === 0) return primaryBranch === "main"
  if (operands.length === 1) return primaryBranch === "main" && SAFE_REMOTE_NAME.test(operands[0])
  if (operands.length === 2) return SAFE_REMOTE_NAME.test(operands[0]) && MAIN_REFSPECS.has(operands[1])
  return false
}
