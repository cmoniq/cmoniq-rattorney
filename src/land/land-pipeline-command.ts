import { execFile } from "node:child_process"
import type { PipelineAnswer } from "./land-pipeline.js"
import { fillPlaceholders, splitRepository } from "./land-pipeline-placeholders.js"

/**
 * The source that reads the status of a commit with a command (SRQ-RAT-166).
 *
 * The command prints the state of the status on its first line and the reason of a failure
 * on the other lines. A command that fails, that prints nothing, or that does not answer in
 * time has no answer - never a success.
 */

/** What the command needs to know. */
export interface CommandSourceOptions {
  /** The command of the repository configuration. */
  readonly command: string
  /** The commit that landed. */
  readonly commit: string
  /** The name of the status. */
  readonly context: string
  /** The repository of the landing, as `owner/name`. */
  readonly repository: string
  /** How long the command may run, in milliseconds. */
  readonly timeoutMs: number
}

/** A value that goes into the command of the repository, quoted for the shell. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Fill the placeholders of the command with the values of the landing.
 *
 * The values are quoted for the shell: a commit, a context or a repository that carries a
 * quote cannot break the command of the repository.
 */
export function fillShellPlaceholders(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = values[name]
    return value === undefined ? match : shellQuote(value)
  })
}

/** What a command answered. */
interface CommandRun {
  readonly code: number
  readonly stdout: string
}

/** Run the command of the repository and read what it printed. */
function runCommand(command: string, timeoutMs: number): Promise<CommandRun> {
  return new Promise((resolve) => {
    // connection: outside — a command that the repository names
    execFile(
      "/bin/sh",
      ["-c", command],
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        const code = error ? Number((error as { code?: unknown }).code ?? 1) : 0
        resolve({ code, stdout: stdout ?? "" })
      },
    )
  })
}

/**
 * Ask a command about the status of a commit.
 *
 * The answer is `undefined` when the command failed, printed nothing, or ran out of time:
 * a source that does not answer is never a success.
 */
export async function askCommandSource(
  options: CommandSourceOptions,
): Promise<PipelineAnswer | undefined> {
  const { owner, name } = splitRepository(options.repository)
  const command = fillShellPlaceholders(options.command, {
    commit: options.commit,
    context: options.context,
    repository: options.repository,
    owner,
    name,
  })
  const run = await runCommand(command, options.timeoutMs)
  if (run.code !== 0) return undefined
  const lines = run.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  const state = lines[0]
  if (state === undefined) return undefined
  return { state, reason: lines.slice(1).join(" ") }
}
