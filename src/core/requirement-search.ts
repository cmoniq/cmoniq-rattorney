import { existsSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { splitCommands } from "./write-detect.js"

/**
 * The requirements of a workspace and the search that finds them.
 *
 * Simon's rule of 2026-11-27: an agent that works in a workspace whose requirements are
 * registered in Reqcoon has to look at the requirements before it says what it understands.
 * The rule is enforced here, in the attorney, because the attorney owns the reading - and
 * the *proof* that the search ran is kept in memory, per turn: the record of the reading
 * stays free of search metadata, so the record says what governs the work and not how the
 * agent got there.
 */

/** The directory that holds the manifest of every Reqcoon project of a workspace. */
const MANIFEST_DIR = join(".reqcoon", "projects")

/** The tools of the Reqcoon MCP server. */
const SEARCH_TOOL_NAME = /reqcoon[-_]search\b/i
const SHOW_TOOL_NAME = /reqcoon[-_]show\b/i

/** The binaries that may stand in front of the command without changing what it does. */
const COMMAND_PREFIXES = new Set(["sudo", "env", "command", "exec"])

/**
 * The workspace of a checkout, when it registers its requirements in Reqcoon.
 *
 * The answer is the directory of the manifests: a workspace without a manifest is a
 * workspace whose requirements nobody registered, and the rule does not apply to it.
 */
export function findRequirementWorkspace(root: string): string | undefined {
  const dir = join(root, MANIFEST_DIR)
  if (!existsSync(dir)) return undefined
  return listRegisteredProjectIds(root).length > 0 ? dir : undefined
}

/**
 * The ids of the Reqcoon projects that the workspace of a directory registers.
 *
 * The search walks up: the attorney runs from the package, the workspace root is above it.
 * A directory whose workspace registers no project has no requirements to look at.
 */
export function listRegisteredProjects(from: string): string[] {
  let dir = resolve(from)
  for (;;) {
    const projects = listRegisteredProjectIds(dir)
    if (projects.length > 0) return projects
    const parent = dirname(dir)
    if (parent === dir) return []
    dir = parent
  }
}

/**
 * The ids of the Reqcoon projects that a workspace registers.
 *
 * The name of a manifest is the id of its project - the two are kept in step by hand, and
 * every manifest in the repository carries the id of its file in its `[system]` block.
 */
export function listRegisteredProjectIds(root: string): string[] {
  try {
    return readdirSync(join(root, MANIFEST_DIR))
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => entry.slice(0, -".json".length))
      .sort()
  } catch {
    return []
  }
}

/**
 * Whether a tool call asked Reqcoon for requirements.
 *
 * Two ways to ask: the tools of the MCP server, and the command line. The command line is
 * read the way a shell reads it - the command has to *be* the search, not mention it: a
 * command that writes the words "reqcoon search" into a document is not a search.
 */
export function detectRequirementSearch(tool: string, input: Record<string, unknown> | undefined): boolean {
  const name = (tool ?? "").toLowerCase()
  if (SEARCH_TOOL_NAME.test(name) || SHOW_TOOL_NAME.test(name)) return true

  for (const value of commandValues(input)) {
    if (mentionsRequirementSearch(value)) return true
  }
  return false
}

/** The command-like values of a tool input. */
function commandValues(input: Record<string, unknown> | undefined): string[] {
  if (!input) return []
  const values: string[] = []
  for (const key of ["command", "cmd", "script", "code"]) {
    const value = input[key]
    if (typeof value === "string") values.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") values.push(item)
    }
  }
  return values
}

/**
 * Whether a text asks for requirements.
 *
 * A command is judged by its parts: the part has to start with the command itself. The code
 * of the code mode is judged by the words it holds - there, the call is written inside a
 * string, and the shape of the shell around it cannot be read off the text.
 */
function mentionsRequirementSearch(value: string): boolean {
  const parts = splitCommands(value)
  if (parts.length > 0 && parts.some(isRequirementSearchCommand)) return true
  return /\breqcoon\s+(search|show)\b/.test(value)
}

function isRequirementSearchCommand(part: string): boolean {
  const tokens = part.split(/\s+/)
  let index = 0
  while (index < tokens.length && COMMAND_PREFIXES.has(tokens[index].replace(/^.*\//, ""))) index++
  const bin = tokens[index]?.replace(/^.*\//, "") ?? ""
  if (bin !== "reqcoon") return false
  const group = tokens[index + 1] ?? ""
  return group === "search" || group === "show"
}

/**
 * The query of a requirement search, when the call carries one.
 *
 * The tool of the MCP server carries it in its input; the command line carries it as the
 * words that follow the options of the search. The query is what the requirement context
 * holds next to the number of matches (SRQ-RAT-187).
 */
export function readRequirementQuery(
  tool: string,
  input: Record<string, unknown> | undefined,
): string | undefined {
  const name = (tool ?? "").toLowerCase()
  if (SEARCH_TOOL_NAME.test(name)) {
    const query = input?.query
    if (typeof query === "string" && query.trim()) return query.trim()
    // The bridge of Antigravity carries the arguments of the call as a JSON string.
    const argumentsValue = input?.arguments
    if (typeof argumentsValue === "string") {
      const parsed = safeParse(argumentsValue) as { query?: unknown } | undefined
      if (typeof parsed?.query === "string" && parsed.query.trim()) return parsed.query.trim()
    }
    return undefined
  }
  for (const value of commandValues(input)) {
    const query = queryOfCommand(value)
    if (query) return query
  }
  return undefined
}

/** The options of `reqcoon search` that carry a value. */
const SEARCH_VALUE_OPTIONS = new Set(["project", "path", "kind", "limit"])

/** The query of the search that a command runs. */
function queryOfCommand(value: string): string | undefined {
  for (const part of splitCommands(value)) {
    const tokens = part.split(/\s+/)
    let index = 0
    while (index < tokens.length && COMMAND_PREFIXES.has(tokens[index].replace(/^.*\//, ""))) index++
    const bin = tokens[index]?.replace(/^.*\//, "") ?? ""
    if (bin !== "reqcoon") continue
    if ((tokens[index + 1] ?? "") !== "search") continue
    const rest = tokens.slice(index + 2)
    let position = 0
    while (position < rest.length) {
      const word = rest[position]
      if (word.startsWith("-")) {
        const option = word.replace(/^--?/, "")
        position += SEARCH_VALUE_OPTIONS.has(option) ? 2 : 1
        continue
      }
      const query = withoutRedirects(rest.slice(position)).join(" ").trim()
      return query || undefined
    }
  }
  return undefined
}

/** A redirect of the shell: `2>&1`, `>out.txt`, `2>/dev/null`, `&>log`, `<in.txt`. */
const REDIRECT_WORD = /^(\d*|&)(>>?|<)/

/** A redirect whose target is the next word: `>` `out.txt`. */
const REDIRECT_WITHOUT_TARGET = /^(\d*|&)(>>?|<)&?$/

/** The words of a command without its redirects - the shell takes them, the command never sees them. */
function withoutRedirects(words: readonly string[]): string[] {
  const kept: string[] = []
  for (let index = 0; index < words.length; index++) {
    const word = words[index]
    if (!REDIRECT_WORD.test(word)) {
      kept.push(word)
      continue
    }
    if (REDIRECT_WITHOUT_TARGET.test(word)) index++
  }
  return kept
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * The refusal of a reading that arrives without a search.
 *
 * The refusal names the way out, because a gate that only says "no" costs the agent a turn
 * to find out what "yes" is.
 */
export function buildRequirementSearchRefusal(projects: readonly string[]): string {
  const known = projects.length > 0 ? projects.join(", ") : "(the projects of this workspace)"
  return [
    "The reading is not on record: this workspace registers its requirements in Reqcoon, and no requirement search ran in this turn.",
    "",
    "Do this first:",
    '1. Use `reqcoon search --project <id> [--path <file>] <query>` with short keywords or an exact concept or alias. The projects of this workspace: ' + known + ".",
    '2. Inspect candidates with `reqcoon show <ID>`. Add `--chain --tests` for context and evidence.',
    '3. Record the reading again with the requirements that govern it: `requests[].requirements` = ["SRQ-RAT-140", "UC-RAT-001"] - the plain ids of the requirements, one string each.',
    "",
    "Cite only the requirements that govern the work - never every hit of the search. Leave the list empty only if no requirement applies.",
  ].join("\n")
}
