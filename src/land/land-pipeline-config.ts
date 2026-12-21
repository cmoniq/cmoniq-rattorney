import { existsSync } from "node:fs"
import { join } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import { REPO_PIPELINE_FILE } from "../charter/repo-config.js"

/**
 * The configuration of the pipeline of a repository (SRQ-RAT-166).
 *
 * The file lives in the repository itself (`.rattorney/pipeline.json`), so every repository
 * decides on its own whether a landing waits and where the status of the landed commit is
 * read. No path of this machine and no name of a forge is written in the code.
 *
 * ```json
 * {
 *   "wait_seconds": 60,
 *   "poll_seconds": 5,
 *   "source": { "kind": "command", "command": "my-status-command {commit} {context}" },
 *   "checks": [{ "context": "build", "label": "the build" }]
 * }
 * ```
 *
 * The source is either a command that prints the state of the status (the first line) and
 * its reason (the other lines), or the commit status of a forge - the URL names the place
 * and the placeholders `{owner}`, `{name}`, `{repository}`, `{commit}` and `{context}` are
 * filled in.
 */

/** How often the landing asks the source again, when the file names no interval. */
export const DEFAULT_POLL_SECONDS = 5

/** The name of the check in the report when the file names none. */
export const DEFAULT_LABEL = "the pipeline"

/** The source of the status of a commit. */
export type PipelineSource =
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "forge"; readonly url: string; readonly tokenEnv: string }

/** One status the landing waits for. */
export interface PipelineCheck {
  /** The name of the status: the context of the forge, the argument of the command. */
  readonly context: string
  /** The name of the check in the report of the landing. */
  readonly label: string
  /** The text the commit message must carry for the check to be asked; every commit when empty. */
  readonly commitContains: string
}

/** What the repository says about its pipeline. */
export interface PipelineConfig {
  /** How long the landing waits for the status, in seconds. */
  readonly waitSeconds: number
  /** How long the landing waits between two questions, in seconds. */
  readonly pollSeconds: number
  /** Where the status of the landed commit is read. */
  readonly source: PipelineSource
  /** The statuses the landing waits for. */
  readonly checks: readonly PipelineCheck[]
}

/** A configuration file that cannot be read as the configuration of a pipeline. */
export class PipelineConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PipelineConfigError"
  }
}

/** The value of a key that may be spelled in snake_case or in camelCase. */
function valueOf(raw: Record<string, unknown>, snake: string, camel: string): unknown {
  return raw[snake] ?? raw[camel]
}

/** The number of seconds a key names, or a refusal that names the file and the value. */
function secondsOf(raw: unknown, key: string, source: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new PipelineConfigError(`"${key}" in ${source} must be a number of seconds, got ${JSON.stringify(raw)}.`)
  }
  return raw
}

/** The source of the status, read from the file. */
function parseSource(raw: unknown, source: string): PipelineSource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PipelineConfigError(`"source" in ${source} must be a table.`)
  }
  const table = raw as Record<string, unknown>
  const kind = typeof table["kind"] === "string" ? table["kind"].trim() : ""
  if (kind === "command") {
    const command = typeof table["command"] === "string" ? table["command"].trim() : ""
    if (!command) {
      throw new PipelineConfigError(`"source.command" in ${source} must be a non-empty command.`)
    }
    return { kind: "command", command }
  }
  if (kind === "forge") {
    const url = typeof table["url"] === "string" ? table["url"].trim() : ""
    if (!url) {
      throw new PipelineConfigError(`"source.url" in ${source} must be a non-empty URL.`)
    }
    const tokenEnv = typeof table["token_env"] === "string" ? table["token_env"].trim() : ""
    return { kind: "forge", url, tokenEnv }
  }
  throw new PipelineConfigError(
    `"source.kind" in ${source} must be "command" or "forge", got ${JSON.stringify(table["kind"])}.`,
  )
}

/** The statuses the landing waits for, read from the file. */
function parseChecks(raw: unknown, source: string): PipelineCheck[] {
  if (raw === undefined) return [{ context: "", label: DEFAULT_LABEL, commitContains: "" }]
  if (!Array.isArray(raw)) {
    throw new PipelineConfigError(`"checks" in ${source} must be an array of tables.`)
  }
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new PipelineConfigError(`"checks[${index}]" in ${source} must be a table.`)
    }
    const table = entry as Record<string, unknown>
    const context = typeof table["context"] === "string" ? table["context"].trim() : ""
    if (!context) {
      throw new PipelineConfigError(`"checks[${index}].context" in ${source} must be a non-empty string.`)
    }
    const label = typeof table["label"] === "string" && table["label"].trim() ? table["label"].trim() : context
    const commitContains =
      typeof table["commit_contains"] === "string" ? table["commit_contains"].trim() : ""
    return { context, label, commitContains }
  })
}

/**
 * Read the configuration of the pipeline of a repository.
 *
 * A repository that carries no file asks for no pipeline - the answer is `undefined`. A file
 * that cannot be read is a refusal: the message names the file and the value that is wrong.
 */
export function readPipelineConfig(repoRoot: string): PipelineConfig | undefined {
  const file = join(repoRoot, REPO_PIPELINE_FILE)
  if (!existsSync(file)) return undefined
  let raw: Record<string, unknown>
  try {
    raw = readJsonConfig(file)
  } catch (cause) {
    throw new PipelineConfigError(
      `Could not read the pipeline configuration ${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  const waitRaw = valueOf(raw, "wait_seconds", "waitSeconds")
  if (waitRaw === undefined) {
    throw new PipelineConfigError(`"wait_seconds" is missing in ${file}.`)
  }
  const pollRaw = valueOf(raw, "poll_seconds", "pollSeconds")
  return {
    waitSeconds: secondsOf(waitRaw, "wait_seconds", file),
    pollSeconds: pollRaw === undefined ? DEFAULT_POLL_SECONDS : secondsOf(pollRaw, "poll_seconds", file),
    source: parseSource(raw["source"], file),
    checks: parseChecks(raw["checks"], file),
  }
}
