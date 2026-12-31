import { MemoryEngine, memorySearchOmittedNote } from "../core/memory-engine.js"
import { InvalidMemoryKindError, parseMemoryKind, type MemoryKind } from "../core/memory-model.js"
import { summarizeMemory } from "../core/memory-summary.js"
import { coerceJsonArray } from "./json-array.js"
import { jsonResult, refusalResult } from "./mcp-results.js"
import type { JsonRpcResponse, RattorneyMcpDeps } from "./mcp-types.js"

/** The memory engine of the call - the deps may carry one, otherwise it is built from the store. */
function memoryEngine(deps: RattorneyMcpDeps): MemoryEngine {
  return deps.memories ?? new MemoryEngine(deps.store)
}

/** The maximum number of documents a listing carries, when the caller names one. */
function listingLimit(args: Record<string, unknown>): number | undefined {
  const raw = args.limit
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined
  return raw
}

/** The tags of a filter call - a transport may deliver them as an array or as a JSON string. */
function filterTagsOf(args: Record<string, unknown>): string[] {
  return (coerceJsonArray<string>(args.tags) ?? []).map((tag) => String(tag).trim()).filter(Boolean)
}

/** Raw tag list for writes, preserving invalid entries so `MemoryEngine.add` refuses them loudly. */
function rawWriteTagsOf(args: Record<string, unknown>): readonly unknown[] | undefined {
  if (args.tags === undefined) return undefined
  return coerceJsonArray<unknown>(args.tags) ?? [args.tags]
}

/** Validate an optional memory kind argument from MCP; fail loudly on non-string or unknown values. */
function kindOf(args: Record<string, unknown>): MemoryKind | undefined {
  if (args.kind === undefined) return undefined
  if (typeof args.kind !== "string") {
    throw new InvalidMemoryKindError(
      `Invalid memory kind: expected a string, received ${typeof args.kind}.`,
    )
  }
  return parseMemoryKind(args.kind)
}

async function runAddMemory(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const body = typeof args.body === "string" ? args.body : ""
  if (!body.trim()) {
    return refusalResult("A memory needs a body: it is the Markdown that is kept, verbatim.")
  }
  const kind = kindOf(args)
  const rawTags = rawWriteTagsOf(args)
  const supersedes = (coerceJsonArray<string>(args.supersedes) ?? [])
    .map((id) => String(id).trim())
    .filter(Boolean)
  const memory = await memoryEngine(deps).add({
    body,
    ...(typeof args.title === "string" ? { title: args.title } : {}),
    ...(typeof args.date === "string" ? { date: args.date } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(rawTags !== undefined ? { tags: rawTags as string[] } : {}),
    ...(typeof args.id === "string" ? { id: args.id } : {}),
    ...(supersedes.length ? { supersedes } : {}),
  })
  return jsonResult(summarizeMemory(memory))
}

async function runListMemories(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const kind = kindOf(args)
  const tags = filterTagsOf(args)
  const docs = await memoryEngine(deps).list({
    ...(tags.length ? { tags } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(typeof args.since === "string" ? { since: args.since } : {}),
    ...(typeof args.until === "string" ? { until: args.until } : {}),
    ...(typeof args.supersedes === "string" ? { supersedes: args.supersedes } : {}),
    ...(args.includeSuperseded === true ? { includeSuperseded: true } : {}),
  })
  const limit = listingLimit(args)
  const shown = limit ? docs.slice(0, limit) : docs
  return jsonResult(shown.map((doc) => summarizeMemory(doc.value)))
}

async function runGetMemory(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const id = typeof args.id === "string" ? args.id.trim() : ""
  if (!id) return refusalResult("REFUSED: a memory id is required.")
  const doc = await memoryEngine(deps).get(id)
  if (!doc) return refusalResult(`No memory with the id ${id}.`)
  // The full memory: the body is what the caller came for.
  return jsonResult(doc.value)
}

async function runSearchMemories(
  args: Record<string, unknown>,
  deps: RattorneyMcpDeps,
): Promise<JsonRpcResponse["result"]> {
  const query = typeof args.query === "string" ? args.query : ""
  const kind = kindOf(args)
  const tags = filterTagsOf(args)
  const limit = listingLimit(args)
  const result = await memoryEngine(deps).searchDetailed({
    query,
    ...(tags.length ? { tags } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(typeof args.since === "string" ? { since: args.since } : {}),
    ...(typeof args.until === "string" ? { until: args.until } : {}),
    ...(args.includeSuperseded === true ? { includeSuperseded: true } : {}),
    ...(limit ? { limit } : {}),
  })
  const summaries = result.memories.map((doc) => summarizeMemory(doc.value))
  if (result.omitted > 0) {
    return {
      content: [
        { type: "text", text: JSON.stringify(summaries, null, 2) },
        { type: "text", text: memorySearchOmittedNote(result) },
      ],
    }
  }
  return jsonResult(summaries)
}

/** The memory tools of the MCP server, keyed by tool name. */
export const MEMORY_TOOL_HANDLERS: Record<
  string,
  (args: Record<string, unknown>, deps: RattorneyMcpDeps) => Promise<JsonRpcResponse["result"]>
> = {
  add_memory: runAddMemory,
  list_memories: runListMemories,
  get_memory: runGetMemory,
  search_memories: runSearchMemories,
}
