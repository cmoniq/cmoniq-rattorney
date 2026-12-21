import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import { assertNoLegacyToml, loadConfig } from "../charter/config.js"
import {
  LEGACY_REPO_COMMIT_FORMAT_FILE,
  REPO_COMMIT_FORMAT_FILE,
} from "../charter/repo-config.js"

/**
 * Declarative configuration for the optional `commit-msg` syntax & area gate (SRQ-RAT-149).
 *
 * Resolution order:
 * 1. Explicit `--config <path>`
 * 2. Repository `.rattorney/commit-format.json`
 * 3. Repository `.reqcoon/workspace.json` (`workspace.projects` + `commit_areas`)
 * 4. User `config.json` `commit_format`
 * 5. None declared -> `undefined` (gate skips unconfigured repositories cleanly).
 */

export const REPO_COMMIT_FORMAT_PATH = REPO_COMMIT_FORMAT_FILE
export const LEGACY_REPO_COMMIT_FORMAT_PATH = LEGACY_REPO_COMMIT_FORMAT_FILE
export const REQCOON_WORKSPACE_PATH = join(".reqcoon", "workspace.json")

export const DEFAULT_KINDS = ["FEAT", "CHANGE", "FIX", "QUALITY", "MAINTENANCE", "CLEAN"] as const
export const DEFAULT_PREFIX_SEPARATOR = " --- "
export const DEFAULT_REQUIREMENT_ID_PATTERN = "(?:PRQ|EPI|UC|SRQ)-[A-Z0-9-]+"
export const DEFAULT_TASK_ID_PATTERN = "t-[0-9a-f]{6,64}"
export const DEFAULT_IGNORE_PATTERNS = [
  "^Merge ",
  '^Revert "',
  "^(?:fixup|squash|amend)! ",
] as const

export interface GeneratedBlockRule {
  readonly start: string
  readonly end: string
}

export interface CommitAreaRule {
  readonly prefix: string
  readonly name: string
  readonly paths: readonly string[]
  readonly ignoreTableColumns?: readonly string[]
  readonly forbidExistingIgnoredColumnEdits?: boolean
  readonly generatedBlock?: GeneratedBlockRule
}

export interface CommitFormatConfig {
  readonly source: string
  readonly mode: "pattern" | "structured"
  readonly pattern?: string
  readonly kinds: readonly string[]
  readonly prefixSeparator: string
  readonly allowBreaking: boolean
  readonly forbidBreakingWithPrefix: boolean
  readonly requireProject: boolean
  readonly projects: readonly string[]
  readonly requireRequirementId: boolean
  readonly requirementIdPattern: string
  readonly taskIdPattern: string
  readonly areas: readonly CommitAreaRule[]
  readonly expectedForm?: string
  readonly example?: string
  readonly docsReference?: string
  readonly ignorePatterns: readonly string[]
}

export class CommitFormatConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CommitFormatConfigError"
  }
}

function readStringArray(raw: unknown, field: string, source: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    throw new CommitFormatConfigError(`"${field}" in ${source} must be an array of strings.`)
  }
  return raw
}

function assertValidRegex(pattern: string, field: string, source: string): void {
  try {
    new RegExp(pattern)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new CommitFormatConfigError(`Invalid regex in "${field}" (${source}): ${detail}`)
  }
}

function parseAreaRule(raw: unknown, index: number, source: string): CommitAreaRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CommitFormatConfigError(`areas[${index}] in ${source} must be a table.`)
  }
  const obj = raw as Record<string, unknown>
  const prefix = typeof obj.prefix === "string" ? obj.prefix.trim() : ""
  const name = typeof obj.name === "string" ? obj.name.trim() : ""
  const paths = readStringArray(obj.paths, `areas[${index}].paths`, source) ?? []
  if (!prefix) throw new CommitFormatConfigError(`areas[${index}] in ${source} requires non-empty "prefix".`)
  if (!name) throw new CommitFormatConfigError(`areas[${index}] in ${source} requires non-empty "name".`)
  if (paths.length === 0) {
    throw new CommitFormatConfigError(`areas[${index}] in ${source} requires at least one path pattern in "paths".`)
  }

  const ignoreTableColumns = readStringArray(
    obj.ignoreTableColumns ?? obj.ignore_table_columns,
    `areas[${index}].ignoreTableColumns`,
    source,
  )

  let generatedBlock: GeneratedBlockRule | undefined
  const rawGen = obj.generatedBlock ?? obj.generated_block
  if (rawGen !== undefined) {
    if (!rawGen || typeof rawGen !== "object" || Array.isArray(rawGen)) {
      throw new CommitFormatConfigError(`areas[${index}].generatedBlock in ${source} must be a table.`)
    }
    const gen = rawGen as Record<string, unknown>
    if (typeof gen.start !== "string" || !gen.start || typeof gen.end !== "string" || !gen.end) {
      throw new CommitFormatConfigError(
        `areas[${index}].generatedBlock in ${source} requires non-empty "start" and "end" strings.`,
      )
    }
    generatedBlock = { start: gen.start, end: gen.end }
  }

  const forbidExisting =
    typeof obj.forbidExistingIgnoredColumnEdits === "boolean"
      ? obj.forbidExistingIgnoredColumnEdits
      : typeof obj.forbid_existing_ignored_column_edits === "boolean"
        ? obj.forbid_existing_ignored_column_edits
        : Boolean(ignoreTableColumns && ignoreTableColumns.length > 0)

  return {
    prefix,
    name,
    paths,
    ...(ignoreTableColumns ? { ignoreTableColumns } : {}),
    ...(ignoreTableColumns ? { forbidExistingIgnoredColumnEdits: forbidExisting } : {}),
    ...(generatedBlock ? { generatedBlock } : {}),
  }
}

/** Parse a declarative commit-format table (from `.rattorney/commit-format.json` or `config.json`). */
export function parseCommitFormatTable(raw: Record<string, unknown>, source: string): CommitFormatConfig {
  const pattern = typeof raw.pattern === "string" && raw.pattern.trim() ? raw.pattern.trim() : undefined
  const modeRaw = typeof raw.mode === "string" ? raw.mode.trim() : undefined
  let mode: "pattern" | "structured"
  if (modeRaw === "pattern" || modeRaw === "structured") {
    mode = modeRaw
  } else if (modeRaw !== undefined) {
    throw new CommitFormatConfigError(`Unknown commit-format mode "${modeRaw}" in ${source} — use "pattern" or "structured".`)
  } else {
    mode = pattern ? "pattern" : "structured"
  }
  if (mode === "pattern") {
    if (!pattern) {
      throw new CommitFormatConfigError(`Commit-format mode "pattern" in ${source} requires a non-empty "pattern" regex.`)
    }
    assertValidRegex(pattern, "pattern", source)
  }

  const kinds = readStringArray(raw.kinds, "kinds", source) ?? [...DEFAULT_KINDS]
  const projects = readStringArray(raw.projects, "projects", source) ?? []
  const prefixSeparator =
    typeof raw.prefixSeparator === "string"
      ? raw.prefixSeparator
      : typeof raw.prefix_separator === "string"
        ? raw.prefix_separator
        : DEFAULT_PREFIX_SEPARATOR
  const allowBreaking =
    typeof raw.allowBreaking === "boolean"
      ? raw.allowBreaking
      : typeof raw.allow_breaking === "boolean"
        ? raw.allow_breaking
        : true
  const forbidBreakingWithPrefix =
    typeof raw.forbidBreakingWithPrefix === "boolean"
      ? raw.forbidBreakingWithPrefix
      : typeof raw.forbid_breaking_with_prefix === "boolean"
        ? raw.forbid_breaking_with_prefix
        : true
  const requireProject =
    typeof raw.requireProject === "boolean"
      ? raw.requireProject
      : typeof raw.require_project === "boolean"
        ? raw.require_project
        : projects.length > 0
  const requireRequirementId =
    typeof raw.requireRequirementId === "boolean"
      ? raw.requireRequirementId
      : typeof raw.require_requirement_id === "boolean"
        ? raw.require_requirement_id
        : false
  const requirementIdPattern =
    typeof raw.requirementIdPattern === "string"
      ? raw.requirementIdPattern
      : typeof raw.requirement_id_pattern === "string"
        ? raw.requirement_id_pattern
        : DEFAULT_REQUIREMENT_ID_PATTERN
  const taskIdPattern =
    typeof raw.taskIdPattern === "string"
      ? raw.taskIdPattern
      : typeof raw.task_id_pattern === "string"
        ? raw.task_id_pattern
        : DEFAULT_TASK_ID_PATTERN
  const ignorePatterns =
    readStringArray(raw.ignorePatterns ?? raw.ignore_patterns, "ignorePatterns", source) ?? [
      ...DEFAULT_IGNORE_PATTERNS,
    ]

  assertValidRegex(requirementIdPattern, "requirementIdPattern", source)
  assertValidRegex(taskIdPattern, "taskIdPattern", source)
  for (const [index, pat] of ignorePatterns.entries()) {
    assertValidRegex(pat, `ignorePatterns[${index}]`, source)
  }

  const rawAreas = raw.areas ?? raw.area
  const areas: CommitAreaRule[] = []
  if (rawAreas !== undefined) {
    if (!Array.isArray(rawAreas)) {
      throw new CommitFormatConfigError(`"areas" in ${source} must be an array of tables ([[areas]]).`)
    }
    for (const [i, item] of rawAreas.entries()) {
      areas.push(parseAreaRule(item, i, source))
    }
  }

  const expectedForm =
    typeof raw.expectedForm === "string"
      ? raw.expectedForm
      : typeof raw.expected_form === "string"
        ? raw.expected_form
        : undefined
  const example = typeof raw.example === "string" ? raw.example : undefined
  const docsReference =
    typeof raw.docsReference === "string"
      ? raw.docsReference
      : typeof raw.docs_reference === "string"
        ? raw.docs_reference
        : undefined

  return {
    source,
    mode,
    ...(pattern ? { pattern } : {}),
    kinds,
    prefixSeparator,
    allowBreaking,
    forbidBreakingWithPrefix,
    requireProject,
    projects,
    requireRequirementId,
    requirementIdPattern,
    taskIdPattern,
    areas,
    ...(expectedForm ? { expectedForm } : {}),
    ...(example ? { example } : {}),
    ...(docsReference ? { docsReference } : {}),
    ignorePatterns,
  }
}

/** Adapt `.reqcoon/workspace.json` into a declarative `CommitFormatConfig`. */
function parseReqcoonWorkspace(file: string): CommitFormatConfig {
  let raw: Record<string, unknown>
  try {
    raw = readJsonConfig(file)
  } catch (err) {
    throw new CommitFormatConfigError(
      `Could not parse ${file}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const workspace = (raw.workspace ?? {}) as Record<string, unknown>
  const projects = readStringArray(workspace.projects, "workspace.projects", file) ?? []
  if (projects.length === 0) {
    throw new CommitFormatConfigError(
      `The project registry names no projects: ${file}\n` +
        `Add at least one project under workspace.projects, then commit again.`,
    )
  }
  const commitAreas = (raw.commit_areas ?? {}) as Record<string, unknown>
  const reqPaths = readStringArray(commitAreas.requirement, "commit_areas.requirement", file) ?? []
  const docPaths = readStringArray(commitAreas.documentation, "commit_areas.documentation", file) ?? []
  const areas: CommitAreaRule[] = []
  if (reqPaths.length > 0) {
    areas.push({
      prefix: "%REQ",
      name: "requirement",
      paths: reqPaths,
      ignoreTableColumns: ["verification", "state"],
      forbidExistingIgnoredColumnEdits: true,
    })
  }
  if (docPaths.length > 0) {
    areas.push({
      prefix: "%DOC",
      name: "documentation",
      paths: docPaths,
      generatedBlock: { start: "<!-- generated:", end: "<!-- /generated -->" },
    })
  }

  return {
    source: file,
    mode: "structured",
    kinds: [...DEFAULT_KINDS],
    prefixSeparator: DEFAULT_PREFIX_SEPARATOR,
    allowBreaking: true,
    forbidBreakingWithPrefix: true,
    requireProject: true,
    projects,
    requireRequirementId: true,
    requirementIdPattern: DEFAULT_REQUIREMENT_ID_PATTERN,
    taskIdPattern: DEFAULT_TASK_ID_PATTERN,
    areas,
    ignorePatterns: [...DEFAULT_IGNORE_PATTERNS],
  }
}

/**
 * Load declarative commit-format rules for a repository.
 *
 * Returns `undefined` when neither the repository nor user config declares commit-format rules.
 */
export function loadCommitFormatConfig(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitConfigPath?: string,
): CommitFormatConfig | undefined {
  if (explicitConfigPath) {
    const file = resolve(repoRoot, explicitConfigPath)
    if (!existsSync(file)) {
      throw new CommitFormatConfigError(`Commit-format config file not found: ${file}`)
    }
    return parseCommitFormatTable(readJsonConfig(file), file)
  }

  const repoFile = join(repoRoot, REPO_COMMIT_FORMAT_PATH)
  assertNoLegacyToml(join(repoRoot, LEGACY_REPO_COMMIT_FORMAT_PATH), repoFile)
  if (existsSync(repoFile)) {
    return parseCommitFormatTable(readJsonConfig(repoFile), repoFile)
  }

  const reqcoonFile = join(repoRoot, REQCOON_WORKSPACE_PATH)
  if (existsSync(reqcoonFile)) {
    return parseReqcoonWorkspace(reqcoonFile)
  }

  const userFormat = loadConfig(env).commit_format
  if (userFormat && Object.keys(userFormat).length > 0) {
    return parseCommitFormatTable(userFormat, "config.json commit_format")
  }

  return undefined
}
