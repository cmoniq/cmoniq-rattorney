/**
 * The pure helpers of the adapter: the shapes it reads, the summaries it shows and
 * the paths it names relative to the repository.
 */
import { isAbsolute, join, relative, resolve } from "node:path"
import {
  evidenceState,
  hasAwaitingQuestions,
  isClosedState,
  isRequestInProgress,
  phaseOfRequest,
  questionsOfRequest,
  type AnyValidationVerdict,
  type MessageRecord,
} from "../core/model.js"
import { formatRequirementRefs } from "../core/requirement-refs.js"
import { STATE_PROGRESS, STATE_QUESTION, STATE_READING } from "../core/states.js"

/** One active request item for status summaries. */
export interface ActiveRequestItem {
  id: string
  phase: string
  text: string
  awaiting?: string[]
}

/**
 * The path of a file relative to the root of the repository.
 *
 * A path outside the repository keeps its own form: it names a file that the checkout does
 * not hold, and the scope check has to see it as it is.
 */
export function toRepoRelative(filePath: string, workDir: string, repoRoot: string): string {
  const abs = isAbsolute(filePath) ? filePath : resolve(workDir, filePath)
  const rel = relative(repoRoot, abs)
  return rel.startsWith("..") ? filePath : rel.replace(/\\/g, "/")
}

/**
 * Whether a path of the repository lies inside the checkout.
 *
 * The paths of the scope check are relative to the root of the repository; the checkout guard
 * needs to know whether the write lands in the checkout of the session or somewhere else.
 */
export function isInsideCheckout(path: string, repoRoot: string): boolean {
  const absolute = isAbsolute(path) ? path : resolve(repoRoot, path)
  const rel = relative(repoRoot, absolute)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

export function oneLineSummary(text: string, maxLen = 110): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= maxLen) return clean
  const limit = Math.max(1, maxLen - 1)
  const slice = clean.slice(0, limit)
  const lastSpace = slice.lastIndexOf(" ")
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice
  return `${cut.trimEnd()}…`
}

export function buildActiveRequests(records: MessageRecord[], current: MessageRecord): ActiveRequestItem[] {
  const items: ActiveRequestItem[] = []
  for (const record of records) {
    for (const req of record.requests) {
      if (!isRequestInProgress(req)) continue
      const phase = phaseOfRequest(req, record)
      const rawText =
        req.reading?.title?.trim() ||
        req.reading?.["requested-action"] ||
        req.reading?.["expected-result"] ||
        record.prompt
      const awaiting = questionsOfRequest(req)
      const requirementLines = formatRequirementRefs(req.reading?.requirements)
      items.push({
        id: req.id,
        phase,
        text: oneLineSummary(rawText),
        ...(awaiting.length > 0 ? { awaiting } : {}),
        ...(requirementLines.length > 0 ? { requirements: requirementLines } : {}),
      })
    }
  }
  const currentState = evidenceState(current)
  if (items.length === 0 && currentState === STATE_READING && current.prompt.trim()) {
    items.push({
      id: current.id,
      phase: STATE_READING,
      text: oneLineSummary(current.prompt),
    })
  }
  return items.sort(
    (a, b) =>
      (STATE_PROGRESS[a.phase as keyof typeof STATE_PROGRESS] ?? 99) -
      (STATE_PROGRESS[b.phase as keyof typeof STATE_PROGRESS] ?? 99),
  )
}

export function buildPhaseCounts(records: MessageRecord[]): Array<{ state: string; count: number }> {
  const counts = new Map<string, number>()
  for (const record of records) {
    for (const req of record.requests) {
      if (!isRequestInProgress(req)) continue
      const phase = phaseOfRequest(req, record)
      counts.set(phase, (counts.get(phase) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .map(([state, count]) => ({ state, count }))
    .sort((a, b) => (STATE_PROGRESS[a.state as keyof typeof STATE_PROGRESS] ?? 99) - (STATE_PROGRESS[b.state as keyof typeof STATE_PROGRESS] ?? 99))
}

/**
 * The keys under which a transport may nest the arguments of a tool call.
 */
const INPUT_WRAPPER_KEYS = ["input", "arguments", "args"] as const

/**
 * The number of argument keys the log names. A payload with a thousand keys
 * would drown the line that has to stay readable.
 */
const MAX_KEYS_IN_LOG = 12

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Coerce the input of a tool call into the object that carries the arguments.
 *
 * The schema of a tool says what an argument is; the transport decides how it
 * arrives. Three shapes were observed in the wild, and every one of them means
 * the same thing to the engine:
 *
 * | Shape | Example |
 * |---|---|
 * | the arguments themselves | `{ "requests": [...] }` |
 * | a JSON string of the arguments | `"{ \"requests\": [...] }"` |
 * | the arguments nested under a key | `{ "input": { "requests": [...] } }` |
 *
 * A reading that is dropped is a gate that blocks every change of the session,
 * so the adapter reads the shapes it is given instead of insisting on one of
 * them. A JSON string that still holds a string after one parse is parsed
 * again: some transports deliver the argument one JSON level deeper than the
 * schema expects.
 */
export function coerceInputObject(input: unknown): Record<string, unknown> {
  let value: unknown = input
  for (let depth = 0; depth < 3; depth++) {
    if (typeof value !== "string") break
    const text = value.trim()
    if (!text.startsWith("{") && !text.startsWith('"')) break
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      break
    }
    value = parsed
  }
  if (!isPlainObject(value)) return {}
  for (const key of INPUT_WRAPPER_KEYS) {
    const inner = value[key]
    if (!isPlainObject(inner)) continue
    // The reading inside the wrapper wins; the parts around it stay.
    return { ...inner, ...value }
  }
  return value
}

/**
 * The shape of what arrived: the keys of the arguments and their types, never
 * their values.
 *
 * A reading that is lost leaves no other trace, and the shape of the arrival
 * is then the only thing that says where it was lost. A value is never part
 * of the shape: the log names what came in, never what it said.
 */
export function describeArgumentShape(input: unknown): string {
  if (input === undefined) return "nothing"
  if (input === null) return "null"
  if (typeof input === "string") return "a JSON string"
  if (Array.isArray(input)) return "an array"
  if (!isPlainObject(input)) return `a ${typeof input}`
  const keys = Object.keys(input)
  if (!keys.length) return "an empty object"
  const named = keys.slice(0, MAX_KEYS_IN_LOG).map((key) => `"${key}" (${describeValueType(input[key])})`)
  const rest = keys.length - named.length
  return `an object with the keys ${named.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`
}

function describeValueType(value: unknown): string {
  if (value === undefined) return "missing"
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

/**
 * The parts of a reading that arrived, named for a refusal that has to point
 * at the way out instead of repeating the instruction.
 */
export function describeReadingParts(args: Record<string, unknown>): string {
  const parts: string[] = []
  if (typeof args.facts === "string") parts.push("a facts block")
  if (typeof args["self-disclosure"] === "string") parts.push("a self-disclosure")
  if (args.mood !== undefined) parts.push("a mood")
  if (typeof args.chat === "string") parts.push("a chat line")
  if (args.requests !== undefined) parts.push("a requests field")
  if (args.decisions !== undefined) parts.push("a decisions field")
  return parts.length ? parts.join(", ") : "nothing"
}

/**
 * The shape of the arrival and of the arguments it was read into, so the log
 * shows both the shape that came in and the shape the adapter worked with.
 */
export function describeArrival(arrived: unknown, args: Record<string, unknown>): string {
  const raw = describeArgumentShape(arrived)
  const coerced = describeArgumentShape(args)
  return raw === coerced ? coerced : `${raw} -> ${coerced}`
}

/** Phase instructions — rules from charter, interface from `instruction.ts`. */
