import { existsSync } from "node:fs"
import { join } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import { REPO_RELEASE_FILE } from "../charter/repo-config.js"

/**
 * The release status of a repository: the tasks that wait for a release.
 *
 * A repository that publishes things names the command that answers which of them wait for
 * a release. The command is the one source of the answer and the repository owns it, so
 * rattorney asks the command, creates the tasks it names and prints the lines it answers -
 * it never learns what the things are (SRQ-RAT-183).
 *
 * The answer of the command is a JSON object:
 *
 * ```json
 * { "tools": [ { "tool": "a-tool", "summary": "why it waits", "task": { "title": "...", "body": "...", "check": "..." } } ] }
 * ```
 *
 * A tool that waits for no release carries no task: the answer names the tools that carry
 * unreleased changes, and the task of the ones that wait for a release.
 */

/** What the repository names about the command of the release status. */
export interface ReleaseStatusConfig {
  /** The file the configuration was read from. */
  readonly source: string
  /** The id of the project the release tasks belong to. */
  readonly project: string
  /** The command that answers with the status. */
  readonly command: string
}

/** The task of a release that waits: the title, the body and the check of the task. */
export interface ReleaseTask {
  /** The title of the task. */
  readonly title: string
  /** The body of the task. */
  readonly body: string
  /** The done-when check of the task. */
  readonly check: string
}

/** One tool of the answer: what it carries and the task that waits for its release. */
export interface ReleaseEntry {
  /** The name of the tool. */
  readonly tool: string
  /** Why the tool carries unreleased changes. */
  readonly summary: string
  /** The task of the release, when a release is due. */
  readonly task?: ReleaseTask
}

/** The answer of the command of the release status. */
export interface ReleaseStatus {
  /** The tools that carry unreleased changes. */
  readonly tools: readonly ReleaseEntry[]
}

/** A configuration file that cannot be read as the configuration of the release status. */
export class ReleaseStatusConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ReleaseStatusConfigError"
  }
}

/**
 * Read the command of the release status of a repository.
 *
 * A repository that carries no file has no release status - the answer is `undefined`. A
 * file that cannot be read is a refusal: the message names the file and the value that is
 * wrong.
 *
 * @param repoRoot the root of the repository.
 * @returns the command of the repository, or undefined when the repository names none.
 */
export function readReleaseStatusConfig(repoRoot: string): ReleaseStatusConfig | undefined {
  const file = join(repoRoot, REPO_RELEASE_FILE)
  if (!existsSync(file)) return undefined
  let raw: unknown
  try {
    raw = readJsonConfig(file)
  } catch (cause) {
    throw new ReleaseStatusConfigError(
      `Could not read the release status ${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ReleaseStatusConfigError(`${file} must hold a JSON object.`)
  }
  const table = raw as Record<string, unknown>
  const status = table["status"]
  if (status === undefined) return undefined
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    throw new ReleaseStatusConfigError(`"status" in ${file} must hold an object.`)
  }
  const source = status as Record<string, unknown>
  const kind = source["kind"]
  if (kind !== "command") {
    throw new ReleaseStatusConfigError(
      `"status.kind" in ${file} must be "command", but it is ${JSON.stringify(kind)}.`,
    )
  }
  const command = source["command"]
  if (typeof command !== "string" || command.trim() === "") {
    throw new ReleaseStatusConfigError(`"status.command" in ${file} must be a non-empty command.`)
  }
  // The project that owns the release tasks is named by the repository: the root of a
  // workspace is no project of its own, so the tasks need a home the repository names.
  const project = table["project"]
  if (typeof project !== "string" || project.trim() === "") {
    throw new ReleaseStatusConfigError(`"project" in ${file} must name the project of the release tasks.`)
  }
  return { source: file, project: project.trim(), command: command.trim() }
}

/**
 * Read the answer of the command of the release status.
 *
 * The answer is a JSON object with the tools that carry unreleased changes. A value that
 * does not have that shape is a refusal: the message names the value that is wrong.
 *
 * @param raw the text the command printed.
 * @param source the file that named the command.
 * @returns the answer of the command.
 */
export function parseReleaseStatus(raw: string, source: string): ReleaseStatus {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new ReleaseStatusConfigError(
      `The release status of ${source} is not JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ReleaseStatusConfigError(`The release status of ${source} must hold a JSON object.`)
  }
  const tools = (parsed as Record<string, unknown>)["tools"]
  if (!Array.isArray(tools)) {
    throw new ReleaseStatusConfigError(`The release status of ${source} must hold a "tools" array.`)
  }
  return { tools: tools.map((entry) => parseEntry(entry, source)) }
}

/** One tool of the answer: the fields it must carry. */
function parseEntry(entry: unknown, source: string): ReleaseEntry {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new ReleaseStatusConfigError(`A tool of the release status of ${source} must hold an object.`)
  }
  const tool = entry as Record<string, unknown>
  const name = tool["tool"]
  if (typeof name !== "string" || name.trim() === "") {
    throw new ReleaseStatusConfigError(`A tool of the release status of ${source} must name itself.`)
  }
  const summary = tool["summary"]
  if (typeof summary !== "string") {
    throw new ReleaseStatusConfigError(`The tool ${name} of the release status of ${source} needs a summary.`)
  }
  const task = tool["task"]
  if (task === undefined) return { tool: name.trim(), summary }
  if (!task || typeof task !== "object" || Array.isArray(task)) {
    throw new ReleaseStatusConfigError(`The task of the tool ${name} in ${source} must hold an object.`)
  }
  return { tool: name.trim(), summary, task: parseTask(task as Record<string, unknown>, name, source) }
}

/** The task of a release: the fields it must carry. */
function parseTask(task: Record<string, unknown>, tool: string, source: string): ReleaseTask {
  const title = task["title"]
  if (typeof title !== "string" || title.trim() === "") {
    throw new ReleaseStatusConfigError(`The task of the tool ${tool} in ${source} needs a title.`)
  }
  const body = task["body"]
  if (typeof body !== "string") {
    throw new ReleaseStatusConfigError(`The task of the tool ${tool} in ${source} needs a body.`)
  }
  const check = task["check"]
  if (typeof check !== "string" || check.trim() === "") {
    throw new ReleaseStatusConfigError(`The task of the tool ${tool} in ${source} needs a check.`)
  }
  return { title: title.trim(), body, check: check.trim() }
}

/**
 * The lines of a release status: one line per tool that carries unreleased changes.
 *
 * @param status the answer of the command of the release status.
 * @returns the lines of the status.
 */
export function releaseStatusLines(status: ReleaseStatus): string[] {
  return status.tools.map((entry) => `${entry.tool}: ${entry.summary}`)
}
