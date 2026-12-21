import { execFileSync } from "node:child_process"
import { chmodSync, existsSync } from "node:fs"
import { join } from "node:path"
import type { RequestContractEngine } from "../core/engine.js"
import { gitEnvironment } from "../core/git-environment.js"
import {
  isCommitFormatEnabled,
  isCommitGateEnabled,
  runCommitMsgHook,
} from "../hooks/commit-msg.js"
import {
  gitRecordApprovedCommit,
  runPostCommitHook,
  runPreCommitHook,
  runPreMergeCommitHook,
  runPrePushHook,
} from "../hooks/git.js"
import { packageHooksDir, PACKAGE_HOOK_FILES } from "../hooks/package-hooks.js"
import { CLI_REFUSED, HOOK_NOTED, HOOK_REFUSED, HOOK_WARNED } from "../logging/events.js"
import { printResult, reportNote, reportRefusal, reportWarning } from "../logging/output.js"
import { refusalMessage, usageRefusal } from "../logging/refusal-message.js"
import type { Store } from "../store/types.js"
import { boolFlag, parseArgs, readStdin, strFlag } from "./args.js"

/** Run `rattorney hook commit-msg` without initializing the database store. */
export function runCommitMsgCommand(rest: string[], env: NodeJS.ProcessEnv = process.env): number {
  const { flags, positional } = parseArgs(rest)
  const cwd = strFlag(flags, "repo") || process.cwd()
  const outcome = runCommitMsgHook(cwd, {
    messageFile: positional[0],
    commitSha: strFlag(flags, "commit"),
    configPath: strFlag(flags, "config"),
    force: boolFlag(flags, "force"),
    env,
  })
  if (outcome.stdout) process.stdout.write(outcome.stdout)
  if (outcome.note) reportNote(outcome.note, HOOK_NOTED)
  if (outcome.stderr) {
    if (outcome.exitCode === 0) reportWarning(outcome.stderr, HOOK_WARNED)
    else reportRefusal(outcome.stderr, HOOK_REFUSED)
  }
  return outcome.exitCode
}

/** Run the `rattorney hook` command group. */
export async function runHookCommand(
  sub: string | undefined,
  rest: string[],
  deps: { store?: Store; engine?: RequestContractEngine; env?: NodeJS.ProcessEnv },
): Promise<number> {
  const env = deps.env ?? process.env
  const { flags } = parseArgs(rest)
  const cwd = strFlag(flags, "repo") || process.cwd()

  if (sub === undefined) {
    reportRefusal(
      usageRefusal(
        "hook",
        "rattorney hook <install|commit-msg|pre-commit|pre-merge-commit|post-commit|pre-push> [options]",
      ),
      CLI_REFUSED,
    )
    return 2
  }

  if (sub === "commit-msg") {
    return runCommitMsgCommand(rest, env)
  }

  if (sub === "install") {
    const enableCommitMsg = boolFlag(flags, "commit-msg")
    const disableCommitMsg = boolFlag(flags, "no-commit-msg")
    if (enableCommitMsg && disableCommitMsg) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: conflicting flags on hook install.",
          cause: "Pass either --commit-msg or --no-commit-msg, not both.",
        }),
        CLI_REFUSED,
      )
      return 2
    }

    let gateEnabled: boolean
    try {
      gateEnabled = isCommitGateEnabled(cwd, env)
    } catch (err) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: could not read rattorney configuration.",
          cause: err instanceof Error ? err.message : String(err),
        }),
        CLI_REFUSED,
      )
      return 1
    }

    if (enableCommitMsg && !gateEnabled) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: commitFormat cannot be enabled while commitGate is disabled.",
          cause: 'Enable "commitGate" first (`rattorney config set --commit-gate true`) before passing --commit-msg.',
        }),
        CLI_REFUSED,
      )
      return 1
    }

    const hooksDir = packageHooksDir()
    for (const name of PACKAGE_HOOK_FILES) {
      const p = join(hooksDir, name)
      if (existsSync(p)) chmodSync(p, 0o755)
    }
    const scope = flags.local ? "--local" : "--global"
    if (scope === "--global") {
      try {
        execFileSync("git", ["config", "--unset", "--local", "core.hooksPath"], {
          cwd,
          env: gitEnvironment(),
          stdio: "ignore",
        })
      } catch {
        // No local override to unset.
      }
    }
    execFileSync("git", ["config", scope, "core.hooksPath", hooksDir], {
      cwd,
      env: gitEnvironment(),
      stdio: "inherit",
    })

    if (enableCommitMsg || disableCommitMsg) {
      execFileSync("git", ["config", scope, "rattorney.commitFormat", enableCommitMsg ? "true" : "false"], {
        cwd,
        env: gitEnvironment(),
        stdio: "ignore",
      })
    }

    if (!flags["no-seed"] && gateEnabled && deps.store) {
      try {
        const seeded = await gitRecordApprovedCommit(deps.store, cwd)
        printResult(`Baseline recorded: ${seeded.sha.slice(0, 8)} in ledger`)
      } catch {
        // Repository may not have a HEAD commit yet.
      }
    }

    const formatEnabled = isCommitFormatEnabled(cwd, env)
    printResult(`core.hooksPath (${flags.local ? "local" : "global"}) = ${hooksDir}`)
    printResult(`hooks active: commitGate=${gateEnabled}, commitFormat=${formatEnabled}`)
    return 0
  }

  let gateEnabled: boolean
  try {
    gateEnabled = isCommitGateEnabled(cwd, env)
  } catch (err) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: could not read rattorney configuration.",
        cause: err instanceof Error ? err.message : String(err),
      }),
      HOOK_REFUSED,
    )
    return 1
  }
  if (!gateEnabled) return 0

  if (!deps.store || !deps.engine) {
    reportRefusal(
      refusalMessage({ verdict: "REFUSED: store is unavailable for hook execution.", cause: "Missing store/engine." }),
      HOOK_REFUSED,
    )
    return 1
  }

  let outcome
  if (sub === "pre-commit") {
    outcome = await runPreCommitHook(deps.store, deps.engine, cwd, env)
  } else if (sub === "pre-merge-commit") {
    outcome = await runPreMergeCommitHook(deps.store, deps.engine, cwd, env)
  } else if (sub === "post-commit") {
    outcome = await runPostCommitHook(deps.store, deps.engine, cwd)
    if (flags["print-conclusion"] && outcome.conclusion) {
      process.stdout.write(
        `${outcome.conclusion.sha} ${outcome.conclusion.requestId} ${outcome.conclusion.sessionId}\n`,
      )
    }
  } else if (sub === "pre-push") {
    outcome = await runPrePushHook(deps.store, cwd, readStdin(), env)
  } else {
    return 2
  }

  if (outcome.stdout) {
    process.stdout.write(outcome.stdout)
  }
  if (outcome.note) reportNote(outcome.note, HOOK_NOTED)
  if (outcome.stderr) {
    if (outcome.exitCode === 0) reportWarning(outcome.stderr, HOOK_WARNED)
    else reportRefusal(outcome.stderr, HOOK_REFUSED)
  }
  return outcome.exitCode
}
