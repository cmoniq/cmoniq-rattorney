/**
 * The `rattorney memory` command group.
 *
 * The group is the human face of the shared memory store: it writes a memory, lists what is
 * there, shows one, searches the corpus and imports a folder of Markdown files.
 *
 * The rule the group carries: a memory is **created, never rewritten**. A memory that turns
 * out to be wrong is superseded by a new one that names the old one.
 */

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { memorySearchOmittedNote, type MemoryEngine } from "../core/memory-engine.js"
import { exportMemoriesToDir } from "../core/memory-export.js"
import { importMemoryCorpus } from "../core/memory-import.js"
import { summarizeMemory } from "../core/memory-summary.js"
import { MEMORY_KINDS, parseMemoryKind, type Memory, type MemoryKind } from "../core/memory-model.js"
import { InvalidTagError } from "../core/tags.js"
import { boolFlag, listFlag, parseArgs, readStdin, strFlag } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"
import { readCreateTagsFlag, readFilterTagsFlag } from "./tag-flags.js"
import { printResult, reportNote, reportRefusal, causeOf } from "../logging/output.js"
import { usageRefusal, unknownValueRefusal, notFoundRefusal, failedRefusal, nearestId } from "../logging/refusal-message.js"
import { MEMORY_NOTED, MEMORY_REFUSED } from "../logging/events.js"

export interface MemoryCommandDeps {
  engine: MemoryEngine
}

/**
 * The body of a memory, taken out of the arguments before they are parsed.
 *
 * The parser refuses a value that starts with `--`, and the Markdown of a memory with front
 * matter starts with `---`. The body is therefore read here: `--body` is followed by its
 * value, whatever the value looks like.
 */
function extractBodyArg(argv: string[]): { body?: string; rest: string[] } {
  const rest: string[] = []
  let body: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--body" && i + 1 < argv.length) {
      body = argv[i + 1]
      i++
      continue
    }
    if (arg.startsWith("--body=")) {
      body = arg.slice("--body=".length)
      continue
    }
    rest.push(arg)
  }
  return { ...(body !== undefined ? { body } : {}), rest }
}

/** The body of a memory: from the command line, from a file or from stdin. */
function readBody(flags: Record<string, string | boolean>, bodyArg?: string): string {
  if (bodyArg !== undefined) return bodyArg
  const file = strFlag(flags, "body-file")
  if (file) return readFileSync(resolve(file), "utf8")
  if (boolFlag(flags, "stdin")) return readStdin()
  return strFlag(flags, "body") ?? ""
}

const MEMORY_ADD_USAGE =
  `rattorney memory add --title "<title>" (--body "<md>" | --body-file <path> | --stdin) [--kind ${MEMORY_KINDS.join("|")}] [--date YYYY-MM-DD] [--tags a,b] [--id <id>] [--supersedes <id1,id2>]`

const MEMORY_SEARCH_USAGE =
  `rattorney memory search "<text>" [--kind ${MEMORY_KINDS.join("|")}] [--tags a,b] [--since d] [--until d] [--include-superseded] [--as-json]`

/** Read and validate an optional `--kind` CLI flag, reporting a refusal on blank or unknown values. */
function readKindFlag(
  flags: Record<string, string | boolean>,
  command: string,
  usage: string,
): { ok: true; kind?: MemoryKind } | { ok: false } {
  const present = flags.kind
  if (present === undefined) return { ok: true }
  if (typeof present !== "string") {
    reportRefusal(usageRefusal(command, usage), MEMORY_REFUSED)
    return { ok: false }
  }
  try {
    return { ok: true, kind: parseMemoryKind(present) }
  } catch {
    reportRefusal(unknownValueRefusal("memory kind", present, [...MEMORY_KINDS]), MEMORY_REFUSED)
    return { ok: false }
  }
}

/** The summary line of a memory: the id, the date, the optional kind, the title and the tags. */
function formatSummary(memory: Memory): string {
  const kind = memory.kind !== undefined ? ` (${memory.kind})` : ""
  const tags = memory.tags.length ? ` [${memory.tags.join(", ")}]` : ""
  return `${memory.id}  ${memory.date}${kind}  ${memory.title}${tags}`
}

export async function runMemoryCommand(
  sub: string | undefined,
  argv: string[],
  deps: MemoryCommandDeps,
): Promise<number> {
  const extracted = extractBodyArg(argv)
  const { json, argv: withoutJson } = splitJsonFlag(extracted.rest)
  const { flags, multi, positional } = parseArgs(withoutJson)
  const asJson = json || boolFlag(flags, "as-json")
  const engine = deps.engine

  if (!sub) {
    reportRefusal(usageRefusal("memory", "rattorney memory <add|list|show|search|import|export> [options]"), MEMORY_REFUSED)
    return 2
  }

  if (sub === "add") {
    const body = readBody(flags, extracted.body)
    if (!body.trim()) {
      reportRefusal(usageRefusal("memory add", MEMORY_ADD_USAGE), MEMORY_REFUSED)
      return 2
    }
    const kindParsed = readKindFlag(flags, "memory add", MEMORY_ADD_USAGE)
    if (!kindParsed.ok) return 2
    const tagsFlag = readCreateTagsFlag(flags, multi, "memory add")
    if (!tagsFlag.ok) {
      reportRefusal(tagsFlag.error, MEMORY_REFUSED)
      return 2
    }
    try {
      const memory = await engine.add({
        body,
        ...(strFlag(flags, "title") ? { title: strFlag(flags, "title") } : {}),
        ...(strFlag(flags, "date") ? { date: strFlag(flags, "date") } : {}),
        ...(kindParsed.kind !== undefined ? { kind: kindParsed.kind } : {}),
        ...(tagsFlag.provided ? { tags: tagsFlag.tags } : {}),
        ...(strFlag(flags, "id") ? { id: strFlag(flags, "id") } : {}),
        ...(listFlag(flags, "supersedes").length
          ? { supersedes: listFlag(flags, "supersedes") }
          : {}),
      })
      printResult(`Stored the memory ${memory.id}`)
      return 0
    } catch (err) {
      reportRefusal(failedRefusal("adding the memory", err instanceof Error ? err.message : String(err)), MEMORY_REFUSED, causeOf(err))
      return err instanceof InvalidTagError ? 2 : 1
    }
  }

  if (sub === "list") {
    const listUsage = `rattorney memory list [--kind ${MEMORY_KINDS.join("|")}] [--tags a,b] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--supersedes <id>] [--include-superseded] [--limit <n>] [--as-json]`
    const kindParsed = readKindFlag(flags, "memory list", listUsage)
    if (!kindParsed.ok) return 2
    const filterTags = readFilterTagsFlag(flags, multi)
    const docs = await engine.list({
      ...(filterTags.length ? { tags: filterTags } : {}),
      ...(kindParsed.kind !== undefined ? { kind: kindParsed.kind } : {}),
      ...(strFlag(flags, "since") ? { since: strFlag(flags, "since") } : {}),
      ...(strFlag(flags, "until") ? { until: strFlag(flags, "until") } : {}),
      ...(strFlag(flags, "supersedes") ? { supersedes: strFlag(flags, "supersedes") } : {}),
      ...(boolFlag(flags, "include-superseded") ? { includeSuperseded: true } : {}),
    })
    const limit = Number(strFlag(flags, "limit") ?? "")
    const shown = Number.isFinite(limit) && limit > 0 ? docs.slice(0, limit) : docs
    if (asJson) {
      printResult(JSON.stringify(shown.map((doc) => summarizeMemory(doc.value)), null, 2))
      return 0
    }
    printResult(`${docs.length} memories`)
    for (const doc of shown) printResult(formatSummary(doc.value))
    return 0
  }

  if (sub === "show") {
    const id = positional[0]
    if (!id) {
      reportRefusal(usageRefusal("memory show", "rattorney memory show <id> [--as-json]"), MEMORY_REFUSED)
      return 2
    }
    const doc = await engine.get(id)
    if (!doc) {
      const known = await engine.list({ includeSuperseded: true })
      const nearest = nearestId(id, known.map((entry) => entry.value.id))
      reportRefusal(
        notFoundRefusal(
          "memory",
          id,
          "the memories of this store",
          nearest,
          nearest === undefined ? undefined : `rattorney memory show ${nearest}`,
        ),
        MEMORY_REFUSED,
      )
      return 1
    }
    if (asJson) {
      printResult(JSON.stringify(doc.value, null, 2))
      return 0
    }
    // The body is printed as it is stored: a memory is read as it was written. The line
    // break of the body belongs to the body, so it is taken off before the print and the
    // print puts one back.
    printResult(doc.value.body.replace(/\n$/, ""))
    return 0
  }

  if (sub === "search") {
    const query = positional.join(" ").trim()
    if (!query) {
      reportRefusal(usageRefusal("memory search", MEMORY_SEARCH_USAGE), MEMORY_REFUSED)
      return 2
    }
    const kindParsed = readKindFlag(flags, "memory search", MEMORY_SEARCH_USAGE)
    if (!kindParsed.ok) return 2
    const rawLimit = Number(strFlag(flags, "limit") ?? "")
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined
    const filterTags = readFilterTagsFlag(flags, multi)
    const result = await engine.searchDetailed({
      query,
      ...(filterTags.length ? { tags: filterTags } : {}),
      ...(kindParsed.kind !== undefined ? { kind: kindParsed.kind } : {}),
      ...(strFlag(flags, "since") ? { since: strFlag(flags, "since") } : {}),
      ...(strFlag(flags, "until") ? { until: strFlag(flags, "until") } : {}),
      ...(boolFlag(flags, "include-superseded") ? { includeSuperseded: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (asJson) {
      printResult(JSON.stringify(result.memories.map((doc) => summarizeMemory(doc.value)), null, 2))
      if (result.omitted > 0) {
        reportNote(memorySearchOmittedNote(result), MEMORY_NOTED, {
          shown: result.memories.length,
          total: result.total,
          omitted: result.omitted,
        })
      }
      return 0
    }
    const summaryLine =
      result.omitted > 0
        ? `${result.total} memories match (${result.memories.length} shown, ${result.omitted} left out)`
        : `${result.total} memories match`
    printResult(summaryLine)
    for (const doc of result.memories) printResult(formatSummary(doc.value))
    return 0
  }

  if (sub === "import") {
    const dir = strFlag(flags, "dir")
    if (!dir) {
      reportRefusal(usageRefusal("memory import", "rattorney memory import --dir <folder> [--index <index.json>] [--dry-run]"), MEMORY_REFUSED)
      return 2
    }
    const result = await importMemoryCorpus(engine, {
      dir: resolve(dir),
      ...(strFlag(flags, "index") ? { indexPath: resolve(strFlag(flags, "index")!) } : {}),
      ...(boolFlag(flags, "include-readme") ? { includeReadme: true } : {}),
      ...(boolFlag(flags, "dry-run") ? { dryRun: true } : {}),
    })
    printResult(
      `${boolFlag(flags, "dry-run") ? "Would import" : "Imported"} ${result.imported.length} of ${result.found} files`,
    )
    for (const skip of result.skipped) printResult(`skipped ${skip.id}: ${skip.reason}`)
    for (const failure of result.failed) reportRefusal(failedRefusal(`adding the memory ${failure.id}`, failure.reason), MEMORY_REFUSED)
    return result.failed.length > 0 ? 1 : 0
  }

  if (sub === "export") {
    const out = strFlag(flags, "out") ?? strFlag(flags, "out-dir")
    if (!out) {
      reportRefusal(usageRefusal("memory export", "rattorney memory export --out <folder>"), MEMORY_REFUSED)
      return 2
    }
    const result = await exportMemoriesToDir(engine, resolve(out))
    printResult(`Exported ${result.catalogEntries} memories to ${result.outDir}`)
    return 0
  }

  // Every subcommand of the group is answered above: the level model refuses a word the
  // memory group does not know before the dispatch.
  return 2
}
