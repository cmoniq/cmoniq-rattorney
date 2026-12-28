import { existsSync, readFileSync } from "node:fs"
import { loadFeatures } from "../charter/config.js"
import { git } from "./git-commands.js"
import { gitConfigGet } from "./git-context.js"
import { gitRepoRoot } from "./git-checkout.js"
import type { HookOutcome } from "./hook-outcome.js"
import { findAreaProblems, findDuplicateIdProblems, type FileChange } from "./commit-msg-areas.js"
import { CommitFormatConfigError, loadCommitFormatConfig } from "./commit-msg-config.js"
import { checkCommitHeader, formatCommitMsgRefusal, isComposedByGit } from "./commit-msg-header.js"

/**
 * Optional declarative `commit-msg` hook runner (SRQ-RAT-149).
 *
 * Off by default (`features.commitFormat = false`), inhibited whenever `commitGate` is disabled,
 * and skips repositories that declare no commit-format rules.
 */

export interface CommitMsgHookOptions {
  /** Path to the staged commit message file (standard git `commit-msg` hook input). */
  readonly messageFile?: string
  /** Existing commit SHA to verify instead of staged index changes. */
  readonly commitSha?: string
  /** Explicit commit-format TOML path (overrides auto-discovery). */
  readonly configPath?: string
  /** Run the check even if `commitFormat` is disabled in config/git settings. */
  readonly force?: boolean
  /** Process environment override (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv
}

/** Read a boolean of the git configuration of a repository; undefined when the value is none. */
export function parseGitBool(raw: string): boolean | undefined {
  const value = raw.trim().toLowerCase()
  if (!value) return undefined
  if (["1", "true", "yes", "on"].includes(value)) return true
  if (["0", "false", "no", "off"].includes(value)) return false
  return undefined
}

/** Whether `commitGate` is active for this repository (`git config rattorney.commitGate` > user features). */
export function isCommitGateEnabled(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const features = loadFeatures(env)
  const localOverride = parseGitBool(gitConfigGet(cwd, "rattorney.commitGate"))
  return localOverride ?? features.commitGate
}

/**
 * Whether `commitFormat` is active for this repository.
 *
 * Always `false` when `commitGate` is disabled (`commitFormat` cannot run without `commitGate`).
 */
export function isCommitFormatEnabled(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isCommitGateEnabled(cwd, env)) return false
  const features = loadFeatures(env)
  const localOverride = parseGitBool(gitConfigGet(cwd, "rattorney.commitFormat"))
  return localOverride ?? features.commitFormat
}

function gitText(cwd: string, args: string[]): string {
  try {
    return git(cwd, args)
  } catch {
    return ""
  }
}

function stagedChanges(repoRoot: string): FileChange[] {
  const files = gitText(repoRoot, ["diff", "--cached", "--name-only"])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return files.map((path) => ({
    path,
    before: gitText(repoRoot, ["show", `HEAD:${path}`]),
    after: gitText(repoRoot, ["show", `:${path}`]),
  }))
}

function committedChanges(repoRoot: string, sha: string): FileChange[] {
  const files = gitText(repoRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return files.map((path) => ({
    path,
    before: gitText(repoRoot, ["show", `${sha}^:${path}`]),
    after: gitText(repoRoot, ["show", `${sha}:${path}`]),
  }))
}

/** Run the declarative `commit-msg` syntax and area-prefix gate. */
export function runCommitMsgHook(cwd: string, options: CommitMsgHookOptions): HookOutcome {
  const env = options.env ?? process.env
  const hasFile = Boolean(options.messageFile)
  const hasCommit = Boolean(options.commitSha)
  if (hasFile === hasCommit) {
    return {
      exitCode: 2,
      stderr: "REFUSED by rattorney commit-msg gate: pass either <message-file> or --commit <sha>, not both and not neither.\n",
    }
  }

  let enabled: boolean
  try {
    enabled = options.force ? true : isCommitFormatEnabled(cwd, env)
  } catch (err) {
    return {
      exitCode: 2,
      stderr: `REFUSED by rattorney commit-msg gate: ${err instanceof Error ? err.message : String(err)}\n`,
    }
  }
  if (!enabled) return { exitCode: 0 }

  let repoRoot: string
  try {
    repoRoot = gitRepoRoot(cwd)
  } catch {
    repoRoot = cwd
  }

  let config
  try {
    config = loadCommitFormatConfig(repoRoot, env, options.configPath)
  } catch (err) {
    const message = err instanceof CommitFormatConfigError || err instanceof Error ? err.message : String(err)
    return { exitCode: 2, stderr: `REFUSED by rattorney commit-msg gate: ${message}\n` }
  }
  // No format rules declared in repo or user config -> leave unconfigured repos untouched.
  if (!config) return { exitCode: 0 }

  let subject: string
  if (options.commitSha) {
    const body = gitText(repoRoot, ["log", "-1", "--format=%B", options.commitSha])
    if (!body) {
      return {
        exitCode: 2,
        stderr: `REFUSED by rattorney commit-msg gate: commit ${options.commitSha} was not found in ${repoRoot}.\nName a commit that "git log" shows in that repository.\n`,
      }
    }
    subject = body.split(/\r?\n/, 1)[0].trimEnd()
  } else {
    const file = options.messageFile!
    if (!existsSync(file)) {
      return {
        exitCode: 2,
        stderr: `REFUSED by rattorney commit-msg gate: message file not found: ${file}\nPass the path of the file that holds the commit message; git passes .git/COMMIT_EDITMSG.\n`,
      }
    }
    subject = readFileSync(file, "utf8").split(/\r?\n/, 1)[0].trimEnd()
  }

  if (isComposedByGit(subject, config)) return { exitCode: 0 }

  const header = checkCommitHeader(subject, config)
  if (!header.ok) {
    return {
      exitCode: 1,
      stderr: formatCommitMsgRefusal(subject, header.reason ?? "invalid commit header.", config),
    }
  }

  if (config.areas.length > 0) {
    const changes = options.commitSha
      ? committedChanges(repoRoot, options.commitSha)
      : stagedChanges(repoRoot)
    const duplicates = findDuplicateIdProblems(changes, config.areas)
    if (duplicates.length > 0) {
      const reason = `one id names two requirements:\n${duplicates.map((p) => `  ${p}`).join("\n")}\n\nAn id names one requirement - a link, a reader and this gate cannot tell two rows under\none id apart. Give every requirement but one of each id a new id, and commit again.`
      return {
        exitCode: 1,
        stderr: formatCommitMsgRefusal(subject, reason, config),
      }
    }
    const problems = findAreaProblems(changes, config.areas, header.prefix)
    if (problems.length > 0) {
      const reason = `the prefix of the commit and the files it changes do not fit:\n${problems.map((p) => `  ${p}`).join("\n")}`
      return {
        exitCode: 1,
        stderr: formatCommitMsgRefusal(subject, reason, config),
      }
    }
  }

  return { exitCode: 0 }
}
