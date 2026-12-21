import { git } from "../hooks/git-commands.js"
import { gitRepoRoot } from "../hooks/git-checkout.js"
import { CLI_REFUSED } from "../logging/events.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage, usageRefusal } from "../logging/refusal-message.js"
import { branchOfCheckout, primaryCheckoutOf } from "../primary/primary-checkout.js"
import { realignPrimaryCheckout } from "../primary/realign.js"
import { parseArgs } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"

/**
 * The `rattorney primary` command group (SRQ-RAT-164).
 *
 * The group works on the primary checkout of a repository: the checkout the sessions land
 * into, the one that carries their uncommitted work.
 */

/** The base branch of the realignment. */
const DEFAULT_BASE = "main"

/** The remote of the realignment. */
const DEFAULT_REMOTE = "origin"

/**
 * Run the `primary` command group.
 *
 * The group knows one command; every other word is refused by its name.
 */
export async function runPrimaryCommand(sub: string | undefined, argv: readonly string[]): Promise<number> {
  if (sub === undefined) {
    reportRefusal(usageRefusal("primary", "rattorney primary realign [--apply] [--json]"), CLI_REFUSED)
    return 2
  }
  if (sub !== "realign") {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: "primary ${sub}" is not a command of the primary group.`,
        cause: "The primary group knows realign.",
        wayOut: "  rattorney primary realign [--apply] [--json]",
      }),
      CLI_REFUSED,
    )
    return 2
  }
  return realignCommand(argv)
}

/**
 * Realign the local base branch with the remote base branch.
 *
 * The command reports every check and changes nothing; only `--apply` moves the branch.
 */
function realignCommand(argv: readonly string[]): number {
  const { json, argv: rest } = splitJsonFlag(argv)
  const { flags, positional } = parseArgs(rest)
  if (positional.length > 0) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the realignment takes no positional arguments, but got ${positional.length}.`,
        cause: positional.map((word) => `  ${word}`).join("\n"),
        wayOut: "  rattorney primary realign [--apply] [--json]",
      }),
      CLI_REFUSED,
    )
    return 2
  }
  const apply = flags["apply"] === true

  let repoRoot = ""
  try {
    repoRoot = gitRepoRoot(process.cwd())
  } catch {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the realignment runs inside a repository.",
        cause: `The directory ${process.cwd()} is not a repository.`,
        wayOut: "  cd into a checkout of the repository and run the command again.",
      }),
      CLI_REFUSED,
    )
    return 1
  }

  const checkout = primaryCheckoutOf(repoRoot)
  if (checkout === undefined) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the primary checkout of the repository could not be found.",
        cause: `The repository ${repoRoot} has no worktree that git names first.`,
        wayOut: "  rattorney worktree list",
      }),
      CLI_REFUSED,
    )
    return 1
  }

  const base = DEFAULT_BASE
  const remote = DEFAULT_REMOTE
  const branch = branchOfCheckout(checkout)
  if (branch !== base) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the primary checkout is on ${branch || "no branch"} and not on ${base}.`,
        cause: `The primary checkout is ${checkout}.`,
        wayOut: `  git -C ${checkout} checkout ${base}`,
      }),
      CLI_REFUSED,
    )
    return 1
  }

  try {
    git(repoRoot, ["fetch", remote, base])
  } catch (cause) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the remote could not be reached, so nothing was checked and nothing was changed.",
        cause: (cause as Error).message,
        wayOut: "  Run the command again when the remote answers.",
      }),
      CLI_REFUSED,
    )
    return 1
  }

  const result = realignPrimaryCheckout({
    checkoutPath: checkout,
    base,
    upstream: `${remote}/${base}`,
    apply,
  })

  if (json) {
    printResult(
      JSON.stringify(
        {
          apply,
          primaryCheckout: checkout,
          base,
          upstream: `${remote}/${base}`,
          checks: result.checks,
          ok: result.ok,
          applied: result.applied,
          problems: result.problems,
          backupRef: result.backupRef,
          oldSha: result.oldSha,
          newSha: result.newSha,
        },
        null,
        2,
      ),
    )
    return result.ok || !apply ? 0 : 1
  }

  const lines = [
    `The realignment of the local ${base} onto ${remote}/${base} (${result.newSha.slice(0, 9)}):`,
    ...result.checks.map((check) => check.line),
  ]
  if (!apply) {
    lines.push(
      result.checks.every((check) => check.ok)
        ? `Every check passed: the realignment would move the local ${base} onto ${remote}/${base}.`
        : `${result.checks.filter((check) => !check.ok).length} check(s) failed: the realignment is refused.`,
      "Nothing was changed.",
    )
    printResult(lines.join("\n"))
    return 0
  }

  if (!result.ok) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the realignment of the local ${base} was not applied, so nothing was changed.`,
        cause: result.problems.join("\n"),
        wayOut:
          "  The owner of the primary checkout settles what the checks name: the staged entries are\n" +
          "  committed or unstaged, the local commits without an upstream equivalent are pushed or\n" +
          "  dropped on purpose, and the running operation is finished or aborted. Then:\n" +
          "    rattorney primary realign --apply",
      }),
      CLI_REFUSED,
    )
    return 1
  }
  lines.push(`The old tip of ${base} is kept in ${result.backupRef}.`)
  lines.push(`The local ${base} is now ${remote}/${base} (${result.newSha.slice(0, 9)}).`)
  printResult(lines.join("\n"))
  return 0
}
