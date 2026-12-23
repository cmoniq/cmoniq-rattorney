import { existsSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { RequirementProjects } from "./requirement-projects.js"
import { splitCommands } from "./write-detect.js"

/**
 * The requirements of a workspace and the search that finds them.
 *
 * Requirement-first rule: an agent that works in a workspace whose requirements are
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

/** Parsed details of one Reqcoon lookup (`search` or `show`, CLI or MCP). */
export interface RequirementLookupCall {
  /** The query or show label recorded in the requirement context. */
  readonly query: string
  /** Target project id(s) scoped by the call; `undefined` when workspace-wide. */
  readonly projects?: readonly string[]
  /** Requirement ids explicitly inspected via `reqcoon show` / `reqcoon_show`. */
  readonly shownIds?: readonly string[]
}

/**
 * Extract the lookup details (query label, project scope, and shown ids) of a Reqcoon call.
 *
 * Covers both `reqcoon search` / `reqcoon_search` (keyword query, filter-only lookup by
 * project/path/kind, or bare unfiltered search) and `reqcoon show` / `reqcoon_show`
 * (explicit requirement ids or bare show) (SRQ-RAT-187).
 */
export function readRequirementLookup(
  tool: string,
  input: Record<string, unknown> | undefined,
  prefixToProject?: RequirementProjects,
): RequirementLookupCall | undefined {
  const name = (tool ?? "").toLowerCase()
  if (SEARCH_TOOL_NAME.test(name)) {
    return readMcpSearchLookup(mcpArguments(input))
  }
  if (SHOW_TOOL_NAME.test(name)) {
    return readMcpShowLookup(mcpArguments(input), prefixToProject)
  }
  for (const value of commandValues(input)) {
    const lookup = lookupOfCommand(value, prefixToProject)
    if (lookup) return lookup
  }
  return undefined
}

/** The query label of a requirement lookup, when the call carries one. */
export function readRequirementQuery(
  tool: string,
  input: Record<string, unknown> | undefined,
): string | undefined {
  return readRequirementLookup(tool, input)?.query
}

/** Fallback label recorded for a bare `reqcoon search` with neither keywords nor filters. */
const UNFILTERED_SEARCH_QUERY = "reqcoon search"

/** Fallback label recorded for a bare `reqcoon show` without explicit requirement ids. */
const UNSPECIFIED_SHOW_QUERY = "reqcoon show"

/** The options of `reqcoon search` that carry a value. */
const SEARCH_VALUE_OPTIONS = new Set(["root", "project", "path", "kind", "limit"])

/** The filter options of `reqcoon search` recorded when no keyword query is given. */
const SEARCH_FILTER_OPTIONS = ["project", "path", "kind"] as const
type SearchFilterOption = (typeof SEARCH_FILTER_OPTIONS)[number]

/** The options of `reqcoon show` that carry a value. */
const SHOW_VALUE_OPTIONS = new Set(["root", "project"])

function isSearchFilterOption(option: string): option is SearchFilterOption {
  return (SEARCH_FILTER_OPTIONS as readonly string[]).includes(option)
}

/** Resolve target project ids from an explicit `--project` flag or requirement id prefixes. */
function projectsFromShow(
  explicitProject: string | undefined,
  ids: readonly string[],
  prefixToProject?: RequirementProjects,
): string[] | undefined {
  const cleanProject = explicitProject?.trim()
  if (cleanProject) return [cleanProject]
  if (!prefixToProject || ids.length === 0) return undefined
  const resolved = new Set<string>()
  for (const id of ids) {
    const parts = id.split("-")
    const prefix = parts.length >= 3 ? parts[1] : undefined
    const project = prefix ? prefixToProject.get(prefix) : undefined
    if (project) resolved.add(project)
  }
  return resolved.size > 0 ? [...resolved].sort() : undefined
}

/** The MCP arguments object, unwrapping a JSON-encoded `arguments` field when present. */
function mcpArguments(input: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!input) return undefined
  // Older bridges of Antigravity carry the arguments of the call as a JSON string.
  if (typeof input.arguments === "string") {
    const parsed = safeParse(input.arguments)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  }
  return input
}

/** Format non-empty search filter options (`project`, `path`, `kind`) into a stable label. */
function formatSearchFilters(filters: Partial<Record<SearchFilterOption, string>>): string | undefined {
  const parts: string[] = []
  for (const key of SEARCH_FILTER_OPTIONS) {
    const value = filters[key]?.trim()
    if (value) parts.push(`${key}=${value}`)
  }
  return parts.length > 0 ? parts.join(" ") : undefined
}

/** Extract lookup details from a `reqcoon_search` MCP call. */
function readMcpSearchLookup(args: Record<string, unknown> | undefined): RequirementLookupCall {
  const filters: Partial<Record<SearchFilterOption, string>> = {}
  for (const key of SEARCH_FILTER_OPTIONS) {
    const value = args?.[key]
    if (typeof value === "string" && value.trim()) filters[key] = value.trim()
  }
  const rawQuery = typeof args?.query === "string" ? args.query.trim() : ""
  const query = rawQuery || formatSearchFilters(filters) || UNFILTERED_SEARCH_QUERY
  return {
    query,
    ...(filters.project ? { projects: [filters.project] } : {}),
  }
}

/** Extract lookup details from a `reqcoon_show` MCP call. */
function readMcpShowLookup(
  args: Record<string, unknown> | undefined,
  prefixToProject?: RequirementProjects,
): RequirementLookupCall {
  const ids: string[] = []
  if (Array.isArray(args?.ids)) {
    for (const entry of args.ids) {
      if (typeof entry === "string" && entry.trim()) ids.push(entry.trim())
    }
  } else if (typeof args?.id === "string" && args.id.trim()) {
    ids.push(args.id.trim())
  }
  const explicitProject = typeof args?.project === "string" ? args.project.trim() : undefined
  const projects = projectsFromShow(explicitProject, ids, prefixToProject)
  return {
    query: ids.length > 0 ? `show ${ids.join(" ")}` : UNSPECIFIED_SHOW_QUERY,
    ...(projects ? { projects } : {}),
    ...(ids.length > 0 ? { shownIds: ids } : {}),
  }
}

/** The lookup details of the search or show that a command runs. */
function lookupOfCommand(
  value: string,
  prefixToProject?: RequirementProjects,
): RequirementLookupCall | undefined {
  for (const part of splitCommands(value)) {
    const tokens = part.split(/\s+/).filter(Boolean)
    let index = 0
    while (index < tokens.length && COMMAND_PREFIXES.has(tokens[index].replace(/^.*\//, ""))) index++
    const bin = tokens[index]?.replace(/^.*\//, "") ?? ""
    if (bin !== "reqcoon") continue
    const group = tokens[index + 1] ?? ""
    if (group === "search") return lookupOfSearchArgs(withoutRedirects(tokens.slice(index + 2)))
    if (group === "show") {
      return lookupOfShowArgs(withoutRedirects(tokens.slice(index + 2)), prefixToProject)
    }
  }
  return undefined
}

/** Parse arguments after `reqcoon search` into keywords, filter summary, and project scope. */
function lookupOfSearchArgs(args: readonly string[]): RequirementLookupCall {
  const filters: Partial<Record<SearchFilterOption, string>> = {}
  const positional: string[] = []
  let position = 0
  while (position < args.length) {
    const word = args[position]
    if (word === "--") {
      positional.push(...args.slice(position + 1))
      break
    }
    if (word.startsWith("-")) {
      const stripped = word.replace(/^--?/, "")
      const eqIndex = stripped.indexOf("=")
      const option = eqIndex >= 0 ? stripped.slice(0, eqIndex) : stripped
      const inlineValue = eqIndex >= 0 ? stripped.slice(eqIndex + 1) : undefined
      if (SEARCH_VALUE_OPTIONS.has(option)) {
        const value = inlineValue !== undefined ? inlineValue : args[position + 1]
        if (value !== undefined && isSearchFilterOption(option)) filters[option] = value
        position += inlineValue !== undefined ? 1 : 2
      } else {
        position += 1
      }
      continue
    }
    positional.push(word)
    position += 1
  }
  const query = positional.join(" ").trim() || formatSearchFilters(filters) || UNFILTERED_SEARCH_QUERY
  return {
    query,
    ...(filters.project?.trim() ? { projects: [filters.project.trim()] } : {}),
  }
}

/** Parse arguments after `reqcoon show` into `show <ID...>`, project scope, and shown ids. */
function lookupOfShowArgs(
  args: readonly string[],
  prefixToProject?: RequirementProjects,
): RequirementLookupCall {
  const ids: string[] = []
  let explicitProject: string | undefined
  let position = 0
  while (position < args.length) {
    const word = args[position]
    if (word === "--") {
      ids.push(...args.slice(position + 1))
      break
    }
    if (word.startsWith("-")) {
      const stripped = word.replace(/^--?/, "")
      const eqIndex = stripped.indexOf("=")
      const option = eqIndex >= 0 ? stripped.slice(0, eqIndex) : stripped
      const inlineValue = eqIndex >= 0 ? stripped.slice(eqIndex + 1) : undefined
      if (SHOW_VALUE_OPTIONS.has(option)) {
        const value = inlineValue !== undefined ? inlineValue : args[position + 1]
        if (option === "project" && value) explicitProject = value
        position += inlineValue !== undefined ? 1 : 2
      } else {
        position += 1
      }
      continue
    }
    ids.push(word)
    position += 1
  }
  const projects = projectsFromShow(explicitProject, ids, prefixToProject)
  const joined = ids.join(" ").trim()
  return {
    query: joined ? `show ${joined}` : UNSPECIFIED_SHOW_QUERY,
    ...(projects ? { projects } : {}),
    ...(ids.length > 0 ? { shownIds: ids } : {}),
  }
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
