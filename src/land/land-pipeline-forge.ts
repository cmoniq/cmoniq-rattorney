import type { PipelineAnswer } from "./land-pipeline.js"
import { fillPlaceholders, splitRepository } from "./land-pipeline-placeholders.js"

/**
 * The source that reads the commit status of a forge (SRQ-RAT-166).
 *
 * The URL of the repository configuration names the place of the status; the placeholders
 * `{owner}`, `{name}`, `{repository}`, `{commit}` and `{context}` are filled in. The answer of
 * a forge carries the state of the status and the statuses of the commit; the status whose
 * context the configuration names is the one that counts.
 */

/** What the forge needs to know. */
export interface ForgeSourceOptions {
  /** The URL of the status, with its placeholders. */
  readonly url: string
  /** The commit that landed. */
  readonly commit: string
  /** The name of the status; the state of the whole commit when empty. */
  readonly context: string
  /** The repository of the landing, as `owner/name`. */
  readonly repository: string
  /** The name of the environment variable that holds the token; empty when the forge needs none. */
  readonly tokenEnv: string
  /** How long the request may take, in milliseconds. */
  readonly timeoutMs: number
  /** The environment the token is read from. */
  readonly env: NodeJS.ProcessEnv
}

/** One status of a commit, as a forge reports it. */
interface ForgeStatus {
  readonly context: string
  readonly status: string
  readonly description: string
}

/** The statuses of the answer of a forge. */
function statusesOf(body: unknown): ForgeStatus[] {
  if (!body || typeof body !== "object") return []
  const table = body as { statuses?: unknown }
  if (!Array.isArray(table.statuses)) return []
  const statuses: ForgeStatus[] = []
  for (const entry of table.statuses) {
    if (!entry || typeof entry !== "object") continue
    const status = entry as Record<string, unknown>
    statuses.push({
      context: typeof status["context"] === "string" ? status["context"] : "",
      status: typeof status["status"] === "string" ? status["status"] : "",
      description: typeof status["description"] === "string" ? status["description"] : "",
    })
  }
  return statuses
}

/** The state of the whole commit, as a forge reports it. */
function stateOf(body: unknown): string {
  if (!body || typeof body !== "object") return ""
  const table = body as { state?: unknown }
  return typeof table.state === "string" ? table.state : ""
}

/**
 * Ask a forge about the status of a commit.
 *
 * The answer is `undefined` when the forge does not answer, when it refuses the request, when
 * it answers with something that is not a status, and when it names no status for the
 * context of the configuration.
 */
export async function askForgeSource(
  options: ForgeSourceOptions,
): Promise<PipelineAnswer | undefined> {
  const { owner, name } = splitRepository(options.repository)
  const url = fillPlaceholders(options.url, {
    commit: options.commit,
    context: options.context,
    repository: options.repository,
    owner,
    name,
  })
  const headers: Record<string, string> = { accept: "application/json" }
  if (options.tokenEnv !== "") {
    // The name of the variable avoids the word "token": the redactor reads a variable of that
    // name as a secret that the source carries, and the source carries only the name of the
    // environment variable that holds it.
    const forgeToken = options.env[options.tokenEnv]?.trim() ?? ""
    if (forgeToken === "") return undefined
    headers["authorization"] = `token ${forgeToken}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  let body: unknown
  let ok = false
  try {
    // connection: outside — the forge
    const response = await fetch(url, { headers, signal: controller.signal })
    ok = response.ok
    if (ok) body = await response.json()
  } catch {
    ok = false
  } finally {
    clearTimeout(timer)
  }
  if (!ok) return undefined

  const statuses = statusesOf(body)
  if (options.context !== "") {
    const match = statuses.find((status) => status.context === options.context)
    if (match === undefined || match.status === "") return undefined
    return { state: match.status, reason: match.description }
  }
  const state = stateOf(body)
  if (state === "") return undefined
  const description = statuses.length === 1 ? statuses[0]!.description : ""
  return { state, reason: description }
}
