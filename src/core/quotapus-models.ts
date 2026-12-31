/**
 * The models that quotapus serves.
 *
 * quotapus answers with the models it serves (SRQ-RAT-158), and it records them in its
 * entry of the registry of the tools of the machine (SRQ-QTP-013). rattorney asks quotapus
 * first and reads the registry as the fallback: the answer of quotapus is the truth of the
 * moment, the registry is what quotapus last wrote down - and that list may be outdated.
 *
 * Nothing known means nothing refused: a quotapus that does not answer and a registry that
 * names no models leave every model acceptable. The list guards against a typo in a model
 * tag; it is not a gate of its own that needs a decision.
 */
import {
  cmoniqToolsPath,
  readCmoniqToolsRegistry,
  type CmoniqToolEntry,
} from "@cmoniq/cmoniq-config"
import { connectTo } from "@cmoniq/cmoniq-logging"
import {
  QUOTAPUS_BASE_URL,
  buildQuotapusRequestHeaders,
  resolveQuotapusBaseUrl,
} from "./quotapus-limits.js"

/** The name of quotapus in the registry of the tools of the machine. */
const QUOTAPUS_TOOL = "quotapus"

/** Where quotapus answers with the models it serves by default. */
export const QUOTAPUS_MODELS_URL = `${QUOTAPUS_BASE_URL}/v1/models`

/** How long rattorney waits for quotapus before it gives the reading up. */
const READ_TIMEOUT_MS = 5_000

/** What is known about the models that quotapus serves. */
export type ServedModelsReading =
  | { state: "known"; models: string[] }
  | { state: "unknown"; reason: string }

/**
 * The models that quotapus serves, or undefined when the registry names none.
 *
 * @param env the environment of the caller - the registry of the machine is named by it.
 */
export function servedModelsOfQuotapus(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  let entry: CmoniqToolEntry | undefined
  try {
    entry = readCmoniqToolsRegistry(cmoniqToolsPath(env)).tools[QUOTAPUS_TOOL]
  } catch {
    // A registry that cannot be read says nothing about the models of quotapus.
    return undefined
  }
  const models = entry?.["models"]
  if (!Array.isArray(models)) return undefined
  const names = models
    .filter((model): model is string => typeof model === "string" && model.trim().length > 0)
    .map((model) => model.trim())
  return names.length > 0 ? names : undefined
}

/**
 * The address of the models of quotapus, as the environment names it.
 *
 * Precedence: `RATTORNEY_QUOTAPUS_URL` -> `QUOTAPUS_REMOTE_URL` -> `http://127.0.0.1:8791`.
 *
 * @param env the environment of the caller.
 */
export function quotapusModelsUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${resolveQuotapusBaseUrl(env)}/v1/models`
}

/** The reason of a quotapus that did not answer - the words of the failure, not the stack. */
function reasonOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  if (err.name === "TimeoutError" || err.name === "AbortError") return "the request timed out"
  const cause = (err as { cause?: { code?: string } }).cause
  if (cause?.code === "ECONNREFUSED") return "the connection was refused"
  if (cause?.code === "ECONNRESET") return "the connection was reset"
  if (cause?.code === "ENOTFOUND" || cause?.code === "EHOSTUNREACH") return "quotapus could not be reached"
  return err.message
}

/**
 * Read the models that quotapus serves.
 *
 * The reading never throws: a quotapus that does not answer, that answers with another
 * status or with another shape leaves the reading unknown, with the reason, and the caller
 * decides what an unknown reading means.
 *
 * @param options the address, optional bearer token, environment, and fetch to use.
 */
export async function readServedModels(options?: {
  url?: string
  apiToken?: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
}): Promise<ServedModelsReading> {
  const url = options?.url ?? quotapusModelsUrl(options?.env)
  const headers = buildQuotapusRequestHeaders(options)
  const doFetch = options?.fetchImpl ?? fetch
  let answer: unknown
  try {
    connectTo("quotapus", "http")
    const response = await doFetch(url, {
      ...(headers !== undefined ? { headers } : {}),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    })
    if (!response.ok) {
      return { state: "unknown", reason: `quotapus answered ${response.status}` }
    }
    answer = await response.json()
  } catch (err) {
    return { state: "unknown", reason: reasonOf(err) }
  }
  const data = (answer as { data?: unknown })?.data
  if (!Array.isArray(data)) {
    return { state: "unknown", reason: "the answer of quotapus carries no models" }
  }
  const models = data
    .map((entry) => (typeof entry === "object" && entry !== null ? (entry as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    .map((id) => id.trim())
  if (models.length === 0) {
    return { state: "unknown", reason: "quotapus names no models" }
  }
  return { state: "known", models }
}
