import { execFileSync } from "node:child_process"
import { gitEnvironment } from "../core/git-environment.js"

/**
 * The mode of a landing (SRQ-RAT-161).
 *
 * A landing moves the branch of a checkout into its base branch. Where that base branch
 * lives decides how the landing goes: the remote that holds it, or the local base branch
 * of the machine. The caller may name the mode; when it names none, the remote is asked.
 */

/** The mode of a landing - the remote that holds the base branch, or the local base branch. */
export type LandMode = "online" | "local"

/** The seconds the probe of the remote may take - a remote that hangs must not hold a landing. */
const PROBE_TIMEOUT_MS = 10_000

/**
 * Whether the remote answers for the base branch.
 *
 * The probe asks the remote for its base branch and reads nothing else: no objects, no
 * ledger. A remote that does not answer, and a remote that does not hold the base branch,
 * answer nothing - the landing then goes to the local base branch.
 */
export function remoteAnswers(repoRoot: string, remote: string, base: string): boolean {
  if (remote === "") return false
  try {
    const out = execFileSync("git", ["ls-remote", "--exit-code", remote, base], {
      cwd: repoRoot,
      env: gitEnvironment(),
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    })
    return out.trim() !== ""
  } catch {
    return false
  }
}

/** The decision of the mode of a landing. */
export interface LandModeDecision {
  /** The mode of the landing. */
  readonly mode: LandMode
  /** The remote the landing publishes to - empty when the landing stays on the local base branch. */
  readonly remote: string
  /** The reasons the landing refuses - empty when it may go on. */
  readonly problems: string[]
}

/**
 * The mode of a landing, when the caller names none.
 *
 * The remote answers: the landing is published in the base branch of the remote. The remote
 * does not answer: the landing stays on the local base branch, and it needs the offline
 * cache of rattorney to do so - without the cache the approval of a commit is nowhere, and
 * a landing that cannot prove an approval publishes nothing (SRQ-RAT-161, SRQ-RAT-162).
 *
 * A repository whose base branch tracks no remote lands on the local base branch: there is
 * no remote to ask.
 */
export function decideLandMode(options: {
  readonly repoRoot: string
  readonly remote: string
  readonly base: string
  readonly offlineCacheEnabled: boolean
}): LandModeDecision {
  if (options.remote === "") {
    return { mode: "local", remote: "", problems: [] }
  }
  if (remoteAnswers(options.repoRoot, options.remote, options.base)) {
    return { mode: "online", remote: options.remote, problems: [] }
  }
  if (options.offlineCacheEnabled) {
    return { mode: "local", remote: "", problems: [] }
  }
  return {
    mode: "local",
    remote: "",
    problems: [
      `the remote ${options.remote} does not answer and the offline cache of rattorney is not enabled, so nothing was changed`,
    ],
  }
}
