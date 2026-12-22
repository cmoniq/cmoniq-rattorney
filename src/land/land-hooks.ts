import { spawnSync } from "node:child_process"

/**
 * The commands that run around a landing (SRQ-RAT-153, SRQ-RAT-161).
 *
 * A repository that needs a step that rattorney does not know names it in its own
 * configuration. The commands that run before the landing refuse it when they fail and
 * change nothing; the commands that run after it warn when they fail and the landing stands.
 */

/** What a command of the repository answered. */
export interface LandHookRun {
  /** The command that ran. */
  readonly command: string
  /** Whether the command succeeded. */
  readonly ok: boolean
  /** The exit code of the command. */
  readonly code: number
  /** What the command printed. */
  readonly output: string
}

/** What the commands need to know. */
export interface LandHookOptions {
  /** The directory the commands run in. */
  readonly cwd: string
  /** The values the commands read from the environment. */
  readonly env: Readonly<Record<string, string>>
}

/** Run one command and read what it answered. */
function runHook(command: string, options: LandHookOptions): LandHookRun {
  const result = spawnSync("/bin/sh", ["-c", command], {
    cwd: options.cwd,
    encoding: "utf8",
    env: { ...process.env, ...options.env } as NodeJS.ProcessEnv,
    maxBuffer: 8 * 1024 * 1024,
  })
  const code = result.status ?? 1
  const output = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim()
  return { command, ok: code === 0, code, output }
}

/**
 * Run the commands that run before the landing.
 *
 * The first command that fails stops the run: the landing is refused and nothing is
 * changed, so a step that has to happen before the work lands still happens.
 */
export function runLandBeforeHooks(
  commands: readonly string[],
  options: LandHookOptions,
): { readonly ok: boolean; readonly runs: readonly LandHookRun[] } {
  const runs: LandHookRun[] = []
  for (const command of commands) {
    const run = runHook(command, options)
    runs.push(run)
    if (!run.ok) return { ok: false, runs }
  }
  return { ok: true, runs }
}

/**
 * Run the commands that run after the landing.
 *
 * Every command runs, also when another one failed: the steps are independent of each
 * other, and a failing step never undoes the landing.
 */
export function runLandAfterHooks(
  commands: readonly string[],
  options: LandHookOptions,
): readonly LandHookRun[] {
  return commands.map((command) => runHook(command, options))
}

/**
 * Record skipped `land.after` hooks when the primary checkout could not advance to the landed
 * commit, preventing post-land rebuilds from running against a stale or diverged checkout.
 */
export function skipLandAfterHooks(
  commands: readonly string[],
  reason: string,
): readonly LandHookRun[] {
  return commands.map((command) => ({ command, ok: false, code: 1, output: reason }))
}

export function runLandAfterRebaseHooks(
  commands: readonly string[],
  options: LandHookOptions,
): { readonly ok: boolean; readonly runs: readonly LandHookRun[] } {
  return runLandBeforeHooks(commands, options)
}

/**
 * Environment passed to `land.after_rebase` commands (SRQ-RAT-153, SRQ-RAT-161).
 *
 * Names the new upstream base commit, the previous merge-base commit before rebase,
 * the current rebased HEAD commit, and the paths changed between the new base and HEAD.
 */
export function landAfterRebaseEnvironment(facts: {
  readonly baseSha: string
  readonly previousBaseSha: string
  readonly headSha: string
  readonly changedPaths: readonly string[]
}): Record<string, string> {
  return {
    RATTORNEY_BASE_SHA: facts.baseSha,
    RATTORNEY_PREVIOUS_BASE_SHA: facts.previousBaseSha,
    RATTORNEY_HEAD_SHA: facts.headSha,
    RATTORNEY_CHANGED_PATHS: facts.changedPaths.join("\n"),
  }
}

/**
 * The values the commands of a landing read from the environment (SRQ-RAT-161).
 *
 * The base commit is the commit the landing was rebased onto, the landed commit is the
 * commit that carries the work, `RATTORNEY_PUSHED` says whether the work went to a
 * remote, and the changed paths are the paths the landed commits touch.
 */
export function landHookEnvironment(facts: {
  readonly baseSha: string
  readonly landedSha: string
  readonly pushed: boolean
  readonly changedPaths: readonly string[]
}): Record<string, string> {
  return {
    RATTORNEY_BASE_SHA: facts.baseSha,
    RATTORNEY_LANDED_SHA: facts.landedSha,
    RATTORNEY_PUSHED: facts.pushed ? "true" : "false",
    RATTORNEY_CHANGED_PATHS: facts.changedPaths.join("\n"),
  }
}
