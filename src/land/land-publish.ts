import { git } from "../hooks/git-commands.js"
import { guardedFastForward } from "../primary/guarded-fast-forward.js"
import { listWorktrees } from "../worktree/list-worktrees.js"

/**
 * The publishing of a landed branch.
 *
 * A landing that reaches a remote pushes the branch into the base branch of that remote,
 * never with force: a push that the remote refuses leaves the branch where it was. A landing
 * that stays on this machine fast-forwards the local base branch.
 */

/** What the publishing of a landing needs to know. */
export interface LandPublishOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The branch that is landed. */
  readonly branch: string
  /** The branch the work lands in. */
  readonly base: string
  /** The remote the branch is pushed to. The empty name means a local landing. */
  readonly remote: string
}

/** What the publishing of a landing has done. */
export interface LandPublishResult {
  /** Whether the work is published. */
  readonly ok: boolean
  /** Whether the work went to a remote or stayed on this machine. */
  readonly mode: "push" | "local"
  /** What git said about the publishing. */
  readonly message: string
}

/** Outcome of confirming a remote push by fetching the remote base branch. */
export type ConfirmPushResult =
  | { readonly status: "landed"; readonly headSha: string }
  | { readonly status: "moved"; readonly headSha: string }
  | { readonly status: "refused"; readonly headSha: string; readonly message: string }
  | { readonly status: "unknown"; readonly headSha: string; readonly message: string }

/**
 * Push the branch into the base branch of a remote.
 *
 * The push never carries a force, so a remote whose base moved refuses the push and the
 * branch keeps its commits.
 */
export function pushToRemote(options: LandPublishOptions): LandPublishResult {
  try {
    const output = git(options.repoRoot, [
      "push",
      options.remote,
      `${options.branch}:refs/heads/${options.base}`,
    ])
    return { ok: true, mode: "push", message: output.trim() }
  } catch (cause) {
    const err = cause as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string }
    const detail = [err.stderr, err.stdout]
      .map((part) => (Buffer.isBuffer(part) ? part.toString("utf8") : part ?? "").trim())
      .filter((part) => part !== "")
      .join("\n")
    return { ok: false, mode: "push", message: detail || (err.message ?? String(cause)) }
  }
}

/**
 * Confirm whether a push reached the remote base branch.
 *
 * Even if `git push` returned a non-zero status (e.g. connection dropped after the server
 * accepted the ref), fetching the remote base establishes ground truth. If the confirming
 * fetch itself fails, the landing status is `unknown` (exit code 3).
 */
export function confirmRemotePush(
  options: LandPublishOptions,
  baseShaBefore: string,
  pushMessage: string,
): ConfirmPushResult {
  const headSha = git(options.repoRoot, ["rev-parse", "HEAD"]).trim()
  try {
    git(options.repoRoot, ["fetch", options.remote, options.base])
  } catch (cause) {
    return {
      status: "unknown",
      headSha,
      message: `the remote could not be checked after the push: ${(cause as Error).message}`,
    }
  }

  const remoteRef = `${options.remote}/${options.base}`
  try {
    git(options.repoRoot, ["merge-base", "--is-ancestor", headSha, remoteRef])
    return { status: "landed", headSha }
  } catch {
    // HEAD is not yet an ancestor of remoteRef — check whether remoteRef moved.
  }

  const now = git(options.repoRoot, ["rev-parse", remoteRef]).trim()
  if (now !== baseShaBefore) {
    return { status: "moved", headSha }
  }
  return { status: "refused", headSha, message: pushMessage }
}

/**
 * Fast-forward the local base branch onto the branch.
 *
 * The branch that holds the base branch is fast-forwarded with a merge, so that its files
 * follow the branch. The merge is guarded: the uncommitted files of that checkout must
 * survive it, and a landed commit that touches one of them stops the move (SRQ-RAT-163).
 * A base branch that no checkout holds is moved with a compare-and-swap: the move happens
 * only when the base branch still stands where it stood.
 */
export function fastForwardLocalBase(options: LandPublishOptions): LandPublishResult {
  const tip = git(options.repoRoot, ["rev-parse", options.branch]).trim()
  const checkout = listWorktrees(options.repoRoot).find((entry) => entry.branch === options.base)
  if (checkout) {
    const guarded = guardedFastForward({
      repoRoot: options.repoRoot,
      checkoutPath: checkout.path,
      base: options.base,
      tip,
    })
    return {
      ok: guarded.ok,
      mode: "local",
      message: guarded.ok ? `${options.base} now stands at ${tip}` : guarded.problems.join("\n"),
    }
  }
  try {
    const old = git(options.repoRoot, ["rev-parse", `refs/heads/${options.base}`]).trim()
    git(options.repoRoot, ["update-ref", `refs/heads/${options.base}`, tip, old])
    return { ok: true, mode: "local", message: `${options.base} now stands at ${tip}` }
  } catch (cause) {
    return { ok: false, mode: "local", message: (cause as Error).message }
  }
}
