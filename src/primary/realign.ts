import { git, gitInCheckout } from "../hooks/git-commands.js"
import { checkRealignUnchanged, runRealignChecks, type RealignCheck } from "./realign-checks.js"
import { changedUncommittedFiles, uncommittedFiles } from "./uncommitted-files.js"

/**
 * The realignment of the primary checkout.
 *
 * A landing that was rewritten by a rebase leaves the local base branch split from the
 * remote one: the local main holds a commit that the remote does not hold, and the fast
 * forward is refused from then on. The realignment moves the local base branch onto the
 * remote one - but only when git proves that the move loses nothing, and the replaced
 * commits stay in a backup ref.
 */

/** What the realignment needs to know. */
export interface RealignOptions {
  /** The path of the checkout that holds the local base branch. */
  readonly checkoutPath: string
  /** The local base branch. */
  readonly base: string
  /** The remote base branch, as git names it (`origin/main`). */
  readonly upstream: string
  /** Whether the realignment is applied or only reported. */
  readonly apply: boolean
}

/** What the realignment has done. */
export interface RealignResult {
  /** Whether the realignment was applied. */
  readonly ok: boolean
  /** Whether the branch was moved; false when the command only reported. */
  readonly applied: boolean
  /** Every check, in the order they ran. */
  readonly checks: readonly RealignCheck[]
  /** The reasons why the realignment was refused. */
  readonly problems: readonly string[]
  /** The ref that holds the replaced commits; empty when nothing was moved. */
  readonly backupRef: string
  /** The commit the local base branch stood at before the realignment. */
  readonly oldSha: string
  /** The commit the local base branch stands at now. */
  readonly newSha: string
}

/** The sha that means "the ref does not exist yet". */
const ZERO_SHA = "0000000000000000000000000000000000000000"

/** The prefix of the refs that hold the commits a realignment replaced. */
export const MAIN_BACKUP_REF = "refs/main-backup"

/**
 * Realign the local base branch with the remote base branch.
 *
 * The command reports every check and changes nothing; only the caller that asks for the
 * change gets the branch moved.
 */
export function realignPrimaryCheckout(options: RealignOptions): RealignResult {
  const checks = runRealignChecks(options)
  const failed = checks.checks.filter((check) => !check.ok)
  if (failed.length > 0) {
    return {
      ok: false,
      applied: false,
      checks: checks.checks,
      problems: failed.map((check) => check.line.trim()),
      backupRef: "",
      oldSha: checks.mainSha,
      newSha: checks.upstreamSha,
    }
  }
  if (!options.apply) {
    return {
      ok: true,
      applied: false,
      checks: checks.checks,
      problems: [],
      backupRef: "",
      oldSha: checks.mainSha,
      newSha: checks.upstreamSha,
    }
  }
  return applyRealign(options, checks)
}

/** Move the local base branch onto the remote one. */
function applyRealign(
  options: RealignOptions,
  checks: ReturnType<typeof runRealignChecks>,
): RealignResult {
  const refused = (problems: readonly string[]): RealignResult => ({
    ok: false,
    applied: false,
    checks: checks.checks,
    problems,
    backupRef: "",
    oldSha: checks.mainSha,
    newSha: checks.upstreamSha,
  })

  // The checks describe a moment, and the moment may be gone by the time the reset runs.
  const unchanged = checkRealignUnchanged(options, checks.mainSha, checks.upstreamSha)
  if (!unchanged.ok) return refused([unchanged.line.trim()])

  const backupRef = `${MAIN_BACKUP_REF}/${Math.floor(Date.now() / 1000)}-${checks.mainSha.slice(0, 9)}`
  const kept = keepBackupRef(options.checkoutPath, backupRef, checks.mainSha)
  if (!kept.ok) return refused(kept.problems)

  const recorded = uncommittedFiles(options.checkoutPath)
  try {
    gitInCheckout(options.checkoutPath, ["reset", "--keep", checks.upstreamSha])
  } catch (cause) {
    const err = cause as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string }
    const detail = [err.stderr, err.stdout]
      .map((part) => (Buffer.isBuffer(part) ? part.toString("utf8") : part ?? "").trim())
      .filter((part) => part !== "")
      .join("\n")
    return refused([
      `the reset was refused, so nothing was changed. The backup ref ${backupRef} keeps the old commits.\n` +
        (detail || (err.message ?? String(cause))),
    ])
  }

  const nowSha = shaOf(options.checkoutPath, options.base)
  if (nowSha !== checks.upstreamSha) {
    return refused([`the local ${options.base} is ${nowSha} and not the expected ${checks.upstreamSha}.`])
  }

  const changed = changedUncommittedFiles(recorded, options.checkoutPath)
  if (changed.length > 0) {
    return refused([
      `the uncommitted files of the checkout ${options.checkoutPath} are not as they were: ` +
        changed.map((file) => file.path).join(", ") +
        `. The backup ref ${backupRef} keeps the old commits, not the files - nothing was repaired.`,
    ])
  }

  return {
    ok: true,
    applied: true,
    checks: checks.checks,
    problems: [],
    backupRef,
    oldSha: checks.mainSha,
    newSha: checks.upstreamSha,
  }
}

/**
 * Keep the replaced commits in a backup ref.
 *
 * The ref is created with a compare-and-swap, so it never overwrites a ref that is there.
 */
function keepBackupRef(
  checkoutPath: string,
  backupRef: string,
  oldSha: string,
): { readonly ok: boolean; readonly problems: readonly string[] } {
  const existing = shaOf(checkoutPath, backupRef)
  if (existing !== "" && existing !== oldSha) {
    return {
      ok: false,
      problems: [`the backup ref ${backupRef} holds another commit, so nothing was changed.`],
    }
  }
  if (existing !== "") return { ok: true, problems: [] }
  try {
    git(checkoutPath, ["update-ref", backupRef, oldSha, ZERO_SHA])
    return { ok: true, problems: [] }
  } catch (cause) {
    return {
      ok: false,
      problems: [
        `the backup ref ${backupRef} could not be created, so nothing was changed.\n${
          (cause as Error).message
        }`,
      ],
    }
  }
}

/** The commit a ref stands at; the empty text when git cannot answer. */
function shaOf(checkoutPath: string, ref: string): string {
  try {
    return git(checkoutPath, ["rev-parse", "--verify", ref]).trim()
  } catch {
    return ""
  }
}
