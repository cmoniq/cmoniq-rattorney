import { git, gitInCheckout } from "../hooks/git-commands.js"
import { changedPaths } from "./changed-paths.js"
import { changedUncommittedFiles, uncommittedFiles, type UncommittedFile } from "./uncommitted-files.js"

/**
 * The guarded move of the base branch of a checkout.
 *
 * The primary checkout carries the uncommitted work of the sessions that worked there. A
 * move of the base branch that touches one of those files would overwrite the work of
 * another session, so the move is refused before it happens. What is left - the files the
 * move does not touch - must survive the move byte for byte, and the recording of their
 * hashes is the proof of it.
 */

/** What the guarded move needs to know. */
export interface GuardedFastForwardOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The path of the checkout that holds the base branch. */
  readonly checkoutPath: string
  /** The branch that is moved. */
  readonly base: string
  /** The commit the branch is moved to. */
  readonly tip: string
}

/** What the guarded move has done. */
export interface GuardedFastForwardResult {
  /** Whether the base branch was moved. */
  readonly ok: boolean
  /** The reasons why the move did not happen. */
  readonly problems: readonly string[]
  /** The uncommitted files that the move would have overwritten. */
  readonly overlapping: readonly string[]
  /** The uncommitted files that are not as they were after the move. */
  readonly changed: readonly string[]
}

/**
 * Move the base branch of a checkout onto a commit, and keep the uncommitted files of that
 * checkout as they are.
 *
 * The move is a fast-forward: the branch stands where it stood, and the commit is a
 * descendant of it. A checkout that holds no branch of the base is left alone - the ref
 * moves, and no working tree of the machine is touched.
 */
export function guardedFastForward(options: GuardedFastForwardOptions): GuardedFastForwardResult {
  const recorded = uncommittedFiles(options.checkoutPath)
  const overlap = overlappingFiles(options, recorded)
  if (!overlap.ok) {
    return { ok: false, problems: [overlap.problem], overlapping: [], changed: [] }
  }
  if (overlap.files.length > 0) {
    return {
      ok: false,
      problems: [refusalOfOverlap(options, overlap.files)],
      overlapping: overlap.files,
      changed: [],
    }
  }

  const move = moveBaseBranch(options)
  if (!move.ok) {
    return { ok: false, problems: move.problems, overlapping: [], changed: [] }
  }

  const changed = changedUncommittedFiles(recorded, options.checkoutPath)
  if (changed.length > 0) {
    return {
      ok: false,
      problems: [
        `the uncommitted files of the checkout ${options.checkoutPath} are not as they were: ` +
          changed.map((file) => file.path).join(", ") +
          ". The backup ref saves the commits, not the files - nothing was repaired.",
      ],
      overlapping: [],
      changed: changed.map((file) => file.path),
    }
  }
  return { ok: true, problems: [], overlapping: [], changed: [] }
}

/** The uncommitted files of the checkout that the move of the branch would overwrite. */
function overlappingFiles(
  options: GuardedFastForwardOptions,
  recorded: readonly UncommittedFile[],
): { readonly ok: true; readonly files: string[] } | { readonly ok: false; readonly problem: string } {
  let from = ""
  try {
    from = git(options.repoRoot, ["rev-parse", options.base]).trim()
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    return {
      ok: false,
      problem: `the base branch ${options.base} of the checkout ${options.checkoutPath} could not be resolved before checking uncommitted overlap: ${detail}`,
    }
  }
  const written = new Set(changedPaths(options.repoRoot, from, options.tip))
  return { ok: true, files: recorded.filter((file) => written.has(file.path)).map((file) => file.path) }
}

/** The refusal of a move that would overwrite the uncommitted work of the checkout. */
function refusalOfOverlap(options: GuardedFastForwardOptions, overlapping: readonly string[]): string {
  return (
    `the base branch ${options.base} of the checkout ${options.checkoutPath} was not moved: ` +
    `the landing and the uncommitted work of the checkout touch the same file:\n` +
    overlapping.map((path) => `\t${path}`).join("\n") +
    "\nThe uncommitted entries of the checkout that the landing does not touch are no obstacle: " +
    "they stay as they are.\n" +
    "Two ways out:\n" +
    "  1. The owner of the file settles it in the checkout - the change is committed there or moved " +
    "into the worktree of its session - and the landing is done again:\n" +
    `       git -C ${options.checkoutPath} add -- ${overlapping.join(" ")}\n` +
    `       git -C ${options.checkoutPath} commit -m "<what the change is>"\n` +
    "     The landing rebases onto that commit; when the owner and the branch changed the same lines, " +
    "the rebase stops with the conflict that the owner settles.\n" +
    "  2. The developer decides: the landing waits until the file is settled, or the branch is landed by hand. " +
    "The tip of the branch is kept in the backup ref the landing set before it stopped:\n" +
    "       git rev-parse refs/land-backup/<branch>"
  )
}

/** The move of the base branch of a checkout; the reasons why it did not happen. */
interface MoveOutcome {
  readonly ok: boolean
  readonly problems: readonly string[]
}

/** Move the base branch of a checkout onto the commit. */
function moveBaseBranch(options: GuardedFastForwardOptions): MoveOutcome {
  try {
    const output = gitInCheckout(options.checkoutPath, ["merge", "--ff-only", options.tip])
    return { ok: true, problems: [] }
  } catch (cause) {
    const err = cause as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string }
    const detail = [err.stderr, err.stdout]
      .map((part) => (Buffer.isBuffer(part) ? part.toString("utf8") : part ?? "").trim())
      .filter((part) => part !== "")
      .join("\n")
    return {
      ok: false,
      problems: [
        `the base branch ${options.base} of the checkout ${options.checkoutPath} was not moved: ${
          detail || (err.message ?? String(cause))
        }`,
      ],
    }
  }
}
