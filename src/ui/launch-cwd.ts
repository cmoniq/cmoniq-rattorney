import { existsSync, readdirSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import { configPath } from "../charter/config.js"
import { MANIFEST_DIR } from "../core/requirement-projects.js"
import type { Task } from "../core/work-model.js"

/** Per-IDE command override from `~/.config/rattorney/config.json` (`ui.launch.ides.<id>`). */
export interface LaunchIdeOverride {
  readonly command?: string
  readonly extra_args?: readonly string[]
  readonly models?: readonly string[]
}

/** Optional opt-in external autonomous runner / dispatcher seam (`ui.launch.dispatcher`). */
export interface UiLaunchDispatcherConfig {
  readonly enabled: boolean
  readonly label: string
  readonly session_pattern?: string
  readonly default_summary?: string
}

const DEFAULT_DISPATCHER_LABEL = "Autonomous runner"
const MAX_DISPATCHER_LABEL_LENGTH = 48
const MAX_DISPATCHER_SUMMARY_LENGTH = 240

/** Optional `ui.launch` section in `~/.config/rattorney/config.json`. */
export interface UiLaunchConfig {
  readonly enabled?: boolean
  readonly terminal?: string
  readonly workspace_root?: string
  readonly default_cwd?: string
  readonly projects?: Readonly<Record<string, string>>
  readonly ides?: Readonly<Record<string, LaunchIdeOverride>>
  readonly dispatcher?: UiLaunchDispatcherConfig
}

export type WorkingDirSource = "worktree" | "project" | "config"

export type ResolveWorkingDirResult =
  | { readonly ok: true; readonly cwd: string; readonly source: WorkingDirSource }
  | { readonly ok: false; readonly error: "cwd_not_found"; readonly detail: string; readonly recovery: string }

function isExistingDir(dirPath: string | undefined): dirPath is string {
  if (!dirPath || !dirPath.trim()) return false
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function parseDispatcherConfig(rawDispatcher: unknown): UiLaunchDispatcherConfig | undefined {
  const entry = asPlainRecord(rawDispatcher)
  if (!entry || entry.enabled !== true) return undefined
  const rawLabel = typeof entry.label === "string" ? entry.label.trim() : ""
  const label = rawLabel ? rawLabel.slice(0, MAX_DISPATCHER_LABEL_LENGTH) : DEFAULT_DISPATCHER_LABEL
  let sessionPattern: string | undefined
  if (typeof entry.session_pattern === "string" && entry.session_pattern.trim()) {
    const candidate = entry.session_pattern.trim()
    try {
      // Validate regex syntax eagerly so browser renderers never throw on bad config.
      new RegExp(candidate, "i")
      sessionPattern = candidate
    } catch {
      sessionPattern = undefined
    }
  }
  const rawSummary = typeof entry.default_summary === "string" ? entry.default_summary.trim() : ""
  const defaultSummary = rawSummary ? rawSummary.slice(0, MAX_DISPATCHER_SUMMARY_LENGTH) : undefined
  return {
    enabled: true,
    label,
    ...(sessionPattern ? { session_pattern: sessionPattern } : {}),
    ...(defaultSummary ? { default_summary: defaultSummary } : {}),
  }
}

/** Read optional `ui.launch` settings from `~/.config/rattorney/config.json` without failing standalone hosts. */
export function readUiLaunchConfig(env: NodeJS.ProcessEnv = process.env): UiLaunchConfig {
  const file = configPath(env)
  if (!existsSync(file)) return {}
  try {
    const raw = readJsonConfig(file)
    const ui = asPlainRecord(raw.ui)
    const launch = asPlainRecord(ui?.launch)
    if (!launch) return {}

    const projects: Record<string, string> = {}
    const rawProjects = asPlainRecord(launch.projects)
    if (rawProjects) {
      for (const [k, v] of Object.entries(rawProjects)) {
        if (typeof v === "string" && v.trim()) projects[k] = v.trim()
      }
    }

    const ides: Record<string, LaunchIdeOverride> = {}
    const rawIdes = asPlainRecord(launch.ides)
    if (rawIdes) {
      for (const [k, v] of Object.entries(rawIdes)) {
        const entry = asPlainRecord(v)
        if (!entry) continue
        const command = typeof entry.command === "string" && entry.command.trim() ? entry.command.trim() : undefined
        const extraArgs = Array.isArray(entry.extra_args)
          ? entry.extra_args.filter((a): a is string => typeof a === "string")
          : undefined
        const models = Array.isArray(entry.models)
          ? entry.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
          : undefined
        if (command || extraArgs || models) {
          ides[k] = {
            ...(command ? { command } : {}),
            ...(extraArgs && extraArgs.length > 0 ? { extra_args: extraArgs } : {}),
            ...(models && models.length > 0 ? { models } : {}),
          }
        }
      }
    }

    const dispatcher = parseDispatcherConfig(launch.dispatcher)

    return {
      ...(typeof launch.enabled === "boolean" ? { enabled: launch.enabled } : {}),
      ...(typeof launch.terminal === "string" && launch.terminal.trim() ? { terminal: launch.terminal.trim() } : {}),
      ...(typeof launch.workspace_root === "string" && launch.workspace_root.trim()
        ? { workspace_root: launch.workspace_root.trim() }
        : {}),
      ...(typeof launch.default_cwd === "string" && launch.default_cwd.trim()
        ? { default_cwd: launch.default_cwd.trim() }
        : {}),
      ...(Object.keys(projects).length > 0 ? { projects } : {}),
      ...(Object.keys(ides).length > 0 ? { ides } : {}),
      ...(dispatcher ? { dispatcher } : {}),
    }
  } catch {
    return {}
  }
}

function findGitRoot(startDir: string): string | undefined {
  let cursor = resolve(startDir)
  for (;;) {
    if (existsSync(join(cursor, ".git"))) return cursor
    const parent = dirname(cursor)
    if (parent === cursor) return undefined
    cursor = parent
  }
}

function findWorkspaceWithManifests(seeds: readonly (string | undefined)[]): string | undefined {
  for (const seed of seeds) {
    if (!seed || !seed.trim()) continue
    let cursor = resolve(seed)
    for (;;) {
      const manifestsDir = join(cursor, MANIFEST_DIR)
      if (isExistingDir(manifestsDir)) {
        try {
          if (readdirSync(manifestsDir).some((name) => name.endsWith(".json"))) return cursor
        } catch {
          // ignore unreadable dir
        }
      }
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  }
  return undefined
}

function readManifestProjectDir(workspaceRoot: string, projectId: string): string | undefined {
  const manifestsDir = join(workspaceRoot, MANIFEST_DIR)
  if (!isExistingDir(manifestsDir)) return undefined
  for (const entry of readdirSync(manifestsDir).sort()) {
    if (!entry.endsWith(".json")) continue
    const manifestPath = join(manifestsDir, entry)
    try {
      const parsed = readJsonConfig(manifestPath)
      const system = asPlainRecord(parsed.system)
      const id =
        typeof system?.id === "string" && system.id.trim()
          ? system.id.trim()
          : entry.replace(/\.json$/, "")
      if (id !== projectId) continue
      const rawRoot = typeof system?.root === "string" ? system.root.trim() : ""
      if (!rawRoot) return workspaceRoot
      const resolved = resolve(dirname(manifestPath), rawRoot)
      const rel = relative(workspaceRoot, resolved)
      if (rel.startsWith("..") || isAbsolute(rel)) return undefined
      if (!isExistingDir(resolved)) return undefined
      return findGitRoot(resolved) ?? resolved
    } catch {
      continue
    }
  }
  return undefined
}

const SAFE_PROJECT_DIR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function isSafeProjectDirName(projectId: string): boolean {
  return SAFE_PROJECT_DIR_NAME_RE.test(projectId) && !projectId.includes("..")
}

function resolveStandaloneProjectDir(
  projectId: string,
  seeds: readonly (string | undefined)[],
): string | undefined {
  const seen = new Set<string>()
  for (const seed of seeds) {
    if (!seed || !seed.trim()) continue
    const absSeed = resolve(seed)
    if (seen.has(absSeed) || !isExistingDir(absSeed)) continue
    seen.add(absSeed)

    const gitRoot = findGitRoot(absSeed)
    if (gitRoot && basename(gitRoot) === projectId) {
      return resolve(gitRoot)
    }
    if (basename(absSeed) === projectId) {
      return absSeed
    }
    if (isSafeProjectDirName(projectId)) {
      const child = join(absSeed, projectId)
      if (isExistingDir(child)) {
        return resolve(findGitRoot(child) ?? child)
      }
    }
  }
  return undefined
}

/**
 * Resolve the working directory for launching an IDE session on a task.
 *
 * Precedence:
 * 1. Existing task worktree (`claim.worktree`, `delivery.worktree`, or `task.worktree`)
 * 2. Explicit `ui.launch.projects.<project>` override in `~/.config/rattorney/config.json`
 * 3. Workspace `.reqcoon/projects/<project>.json` `system.root` (promoted to its nearest `.git` root)
 * 4. Standalone git repo root, current directory, or direct child directory matching `task.project`
 * 5. Explicit `ui.launch.default_cwd`
 */
export function resolveTaskWorkingDir(
  task: Task,
  options: {
    readonly config: UiLaunchConfig
    readonly workspaceRoot?: string
    readonly cwd?: string
    readonly env?: NodeJS.ProcessEnv
  },
): ResolveWorkingDirResult {
  const env = options.env ?? process.env
  const callerCwd = options.cwd ?? process.cwd()
  const worktreeCandidates = [task.claim?.worktree, task.delivery?.worktree, task.worktree]
  for (const candidate of worktreeCandidates) {
    if (isExistingDir(candidate)) {
      return { ok: true, cwd: resolve(candidate), source: "worktree" }
    }
  }

  const configuredProject = options.config.projects?.[task.project]
  if (isExistingDir(configuredProject)) {
    return { ok: true, cwd: resolve(configuredProject), source: "config" }
  }

  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const workspaceRoot = findWorkspaceWithManifests([
    options.workspaceRoot,
    env.RATTORNEY_WORKSPACE_ROOT,
    options.config.workspace_root,
    callerCwd,
    moduleDir,
  ])

  if (workspaceRoot) {
    const fromManifest = readManifestProjectDir(workspaceRoot, task.project)
    if (isExistingDir(fromManifest)) {
      return { ok: true, cwd: resolve(fromManifest), source: "project" }
    }
    if (basename(workspaceRoot) === task.project && isExistingDir(workspaceRoot)) {
      return { ok: true, cwd: resolve(workspaceRoot), source: "project" }
    }
  }

  const standaloneDir = resolveStandaloneProjectDir(task.project, [
    options.workspaceRoot,
    env.RATTORNEY_WORKSPACE_ROOT,
    options.config.workspace_root,
    callerCwd,
  ])
  if (isExistingDir(standaloneDir)) {
    return { ok: true, cwd: resolve(standaloneDir), source: "project" }
  }

  if (isExistingDir(options.config.default_cwd)) {
    return { ok: true, cwd: resolve(options.config.default_cwd), source: "config" }
  }

  return {
    ok: false,
    error: "cwd_not_found",
    detail: `Could not locate an existing worktree or project repository for "${task.project}".`,
    recovery: `Run rattorney ui inside the "${task.project}" repo, or set ui.launch.projects["${task.project}"] / ui.launch.workspace_root / ui.launch.default_cwd in ${configPath(env)}.`,
  }
}
