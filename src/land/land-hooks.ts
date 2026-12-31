import { spawn, spawnSync } from "node:child_process"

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
  // connection: outside — a command that the repository names
  const result = spawnSync("/bin/sh", ["-c", command], {
    cwd: options.cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: process.env.GIT_OPTIONAL_LOCKS ?? "0",
      ...options.env,
    } as NodeJS.ProcessEnv,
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
 * Run `land.before` commands sequentially without blocking the event loop.
 *
 * Used before acquiring `rattorney-land.lock` so slow or failing pre-landing gates in one
 * worktree never block concurrent landings in other worktrees.
 */
export async function runLandBeforeHooksAsync(
  commands: readonly string[],
  options: LandHookOptions,
): Promise<{ readonly ok: boolean; readonly runs: readonly LandHookRun[] }> {
  const runs: LandHookRun[] = []
  for (const command of commands) {
    const run = await runHookAsync(command, options)
    runs.push(run)
    if (!run.ok) return { ok: false, runs }
  }
  return { ok: true, runs }
}

/** Run one command asynchronously and read what it answered without blocking the event loop. */
function runHookAsync(command: string, options: LandHookOptions): Promise<LandHookRun> {
  return new Promise((resolve) => {
    // connection: outside — a command that the repository names
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: options.cwd,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: process.env.GIT_OPTIONAL_LOCKS ?? "0",
        ...options.env,
      } as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const stderrChunks: string[] = []
    const stdoutChunks: string[] = []
    let bytes = 0
    const MAX_BYTES = 8 * 1024 * 1024
    const collect = (bucket: string[]) => (chunk: Buffer) => {
      if (bytes >= MAX_BYTES) return
      const slice = chunk.subarray(0, Math.max(0, MAX_BYTES - bytes))
      bytes += slice.length
      bucket.push(slice.toString("utf8"))
    }
    child.stderr?.on("data", collect(stderrChunks))
    child.stdout?.on("data", collect(stdoutChunks))
    child.on("error", (err) => {
      resolve({ command, ok: false, code: 1, output: err.message })
    })
    child.on("close", (status) => {
      const code = status ?? 1
      const output = `${stderrChunks.join("")}${stdoutChunks.join("")}`.trim()
      resolve({ command, ok: code === 0, code, output })
    })
  })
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

/** Run post-landing commands sequentially without blocking the event loop (for unlocked hooks). */
export async function runLandAfterHooksAsync(
  commands: readonly string[],
  options: LandHookOptions,
): Promise<readonly LandHookRun[]> {
  const runs: LandHookRun[] = []
  for (const command of commands) {
    runs.push(await runHookAsync(command, options))
  }
  return runs
}

/** Context needed to execute or skip post-landing hooks (`land.after` and `land.after_unlocked`). */
export interface LandAfterContext {
  readonly cwd: string
  readonly baseSha: string
  readonly landedSha: string
  readonly pushed: boolean
  readonly changedPaths: readonly string[]
  readonly primarySynced: boolean
  readonly primarySyncWarning: string
}

function skipReasonForUnsyncedPrimary(context: LandAfterContext): string {
  return (
    `skipped because the primary checkout did not advance to ${context.landedSha.slice(0, 9)}` +
    (context.primarySyncWarning ? `: ${context.primarySyncWarning}` : "")
  )
}

/** Execute locked `land.after` hooks synchronously, respecting the primary-sync skip guard. */
export function executeLandAfterPhase(
  commands: readonly string[] | undefined,
  context: LandAfterContext,
): readonly LandHookRun[] {
  if (!commands || commands.length === 0) return []
  if (context.pushed && !context.primarySynced) {
    return skipLandAfterHooks(commands, skipReasonForUnsyncedPrimary(context))
  }
  return runLandAfterHooks(commands, { cwd: context.cwd, env: landHookEnvironment(context) })
}

/** Execute unlocked `land.after_unlocked` hooks after releasing `rattorney-land.lock`. */
export async function executeLandAfterPhaseAsync(
  commands: readonly string[] | undefined,
  context: LandAfterContext,
): Promise<readonly LandHookRun[]> {
  if (!commands || commands.length === 0) return []
  if (context.pushed && !context.primarySynced) {
    return skipLandAfterHooks(commands, skipReasonForUnsyncedPrimary(context))
  }
  return await runLandAfterHooksAsync(commands, { cwd: context.cwd, env: landHookEnvironment(context) })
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
