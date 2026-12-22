import { execFileSync } from "node:child_process"
import { gitEnvironment } from "../core/git-environment.js"

/**
 * The mode of a landing (SRQ-RAT-161).
 *
 * A landing moves the branch of a checkout into its base branch. A repository with no
 * configured remote lands on the local base branch. A repository with a remote always targets
 * that remote unless the caller explicitly passes `--local`; an unreachable remote (for
 * example inside a network-isolated sandbox) is refused loudly instead of silently landing on
 * local `main` and diverging from `origin/main`.
 */

/** The mode of a landing - the remote that holds the base branch, or the local base branch. */
export type LandMode = "online" | "local"

/** The seconds the probe of the remote may take - a remote that hangs must not hold a landing. */
const PROBE_TIMEOUT_MS = 10_000

/** Result of probing whether a remote answers for its base branch. */
export interface RemoteProbeResult {
  readonly ok: boolean
  readonly detail: string
}

/**
 * Probe whether the remote answers for the base branch, returning the error detail on failure.
 *
 * The probe asks the remote for its base branch and reads nothing else: no objects, no ledger.
 */
export function probeRemote(repoRoot: string, remote: string, base: string): RemoteProbeResult {
  if (remote === "") return { ok: false, detail: "no remote configured" }
  try {
    const out = execFileSync("git", ["ls-remote", "--exit-code", remote, base], {
      cwd: repoRoot,
      env: gitEnvironment(),
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    })
    return out.trim() !== ""
      ? { ok: true, detail: "" }
      : { ok: false, detail: `remote ${remote} has no ref for ${base}` }
  } catch (cause) {
    const err = cause as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string }
    const detail = [err.stderr, err.stdout]
      .map((part) => (Buffer.isBuffer(part) ? part.toString("utf8") : part ?? "").trim())
      .filter((part) => part !== "")
      .join("\n")
    return { ok: false, detail: detail || (err.message ?? String(cause)) }
  }
}

/** Whether the remote answers for the base branch. */
export function remoteAnswers(repoRoot: string, remote: string, base: string): boolean {
  return probeRemote(repoRoot, remote, base).ok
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
 * A repository with no remote lands on the local base branch. When a remote is configured,
 * the remote must answer; an unreachable remote never silently falls back to local landing
 * because a sandboxed agent with blocked network would otherwise diverge local `main` from
 * `origin/main`. Offline local landings require explicit `--local` (SRQ-RAT-161).
 */
export function decideLandMode(options: {
  readonly repoRoot: string
  readonly remote: string
  readonly base: string
  readonly offlineCacheEnabled?: boolean
}): LandModeDecision {
  if (options.remote === "") {
    return { mode: "local", remote: "", problems: [] }
  }
  const probe = probeRemote(options.repoRoot, options.remote, options.base)
  if (probe.ok) {
    return { mode: "online", remote: options.remote, problems: [] }
  }
  const detail = probe.detail !== "" ? `:\n${probe.detail}` : ""
  return {
    mode: "online",
    remote: options.remote,
    problems: [
      `the remote ${options.remote} does not answer for ${options.base}${detail}`,
    ],
  }
}
