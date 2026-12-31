import { spawnSync } from "node:child_process"
import { parseReleaseStatus, readReleaseStatusConfig, releaseStatusLines, type ReleaseStatus, type ReleaseStatusConfig } from "./release-status.js"

/**
 * Asking the command of the release status of a repository.
 *
 * The command is the one source of the answer about the things that wait for a release, and
 * the repository owns it: rattorney asks it, reads the answer and turns it into tasks and
 * lines (SRQ-RAT-183).
 */

/** The answer of the command, or the refusal that stopped it. */
export type ReleaseStatusRun =
  | { readonly ok: true; readonly status: ReleaseStatus }
  | { readonly ok: false; readonly refusal: string }

/** The answer of the command, or the refusal that stopped it. */
export type ReleaseStatusAnswer =
  | { readonly ok: true; readonly config?: ReleaseStatusConfig; readonly status?: ReleaseStatus }
  | { readonly ok: false; readonly config?: ReleaseStatusConfig; readonly refusal: string }

/** The release status of a repository, as the report of a landing carries it. */
export interface ReleaseStatusReport {
  /** The lines of the status: one line per tool that carries unreleased changes. */
  readonly releaseLines: readonly string[]
  /** The refusal, when the command of the status did not answer. */
  readonly releaseRefusal?: string
}

/**
 * Ask the command of the release status and read its answer.
 *
 * A command that fails or an answer that does not parse is a refusal: the message names
 * the command and what it answered, because a status that is unknown is not a status
 * without releases.
 *
 * @param repoRoot the root of the repository the command runs in.
 * @param config the command of the repository.
 * @returns the answer of the command, or the refusal that stopped it.
 */
export function runReleaseStatus(repoRoot: string, config: ReleaseStatusConfig): ReleaseStatusRun {
  // connection: outside — a command that the repository names
  const result = spawnSync("/bin/sh", ["-c", config.command], {
    cwd: repoRoot,
    encoding: "utf8",
    env: process.env,
    maxBuffer: 8 * 1024 * 1024,
  })
  const code = result.status ?? 1
  if (code !== 0) {
    const output = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim()
    return {
      ok: false,
      refusal: [
        `REFUSED: the release status of ${repoRoot} could not be read.`,
        `The command \`${config.command}\` exited with the code ${code}.`,
        ...(output !== "" ? [output] : []),
        `  Run the command by hand to see what it says, or drop the file ${config.source}.`,
      ].join("\n"),
    }
  }
  try {
    return { ok: true, status: parseReleaseStatus(result.stdout ?? "", config.source) }
  } catch (cause) {
    return {
      ok: false,
      refusal: cause instanceof Error ? cause.message : String(cause),
    }
  }
}

/**
 * The release status of a repository: the command that answers and what it answered.
 *
 * A repository that names no command has no release status. A command that fails or a file
 * that cannot be read is a refusal, because a status that is unknown is not a status without
 * releases.
 *
 * @param repoRoot the root of the repository.
 * @returns the answer of the command, or the refusal that stopped it.
 */
export function readReleaseStatusOf(repoRoot: string): ReleaseStatusAnswer {
  let config: ReleaseStatusConfig | undefined
  try {
    config = readReleaseStatusConfig(repoRoot)
  } catch (cause) {
    return { ok: false, refusal: cause instanceof Error ? cause.message : String(cause) }
  }
  if (!config) return { ok: true }
  const answer = runReleaseStatus(repoRoot, config)
  if (!answer.ok) {
    return { ok: false, config, refusal: answer.refusal }
  }
  return { ok: true, config, status: answer.status }
}

/**
 * The release status of a repository, as the report of a landing carries it.
 *
 * @param repoRoot the root of the repository.
 * @returns the lines of the status, or the refusal that stopped them.
 */
export function releaseStatusReport(repoRoot: string): ReleaseStatusReport {
  const answer = readReleaseStatusOf(repoRoot)
  if (!answer.ok) return { releaseLines: [], releaseRefusal: answer.refusal }
  return { releaseLines: answer.status ? releaseStatusLines(answer.status) : [] }
}
