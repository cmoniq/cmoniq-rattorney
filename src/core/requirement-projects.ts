import { existsSync, readdirSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"

/**
 * The Reqcoon projects of a workspace.
 *
 * A requirement id carries the prefix of its project in its middle part ("SRQ-RAT-140"), so
 * the project of an id is found in the manifests that reqcoon keeps in the workspace. The
 * manifests are the only place that knows which prefix belongs to which project - the id
 * itself does not.
 */

/** The directory that holds the manifest of every Reqcoon project of a workspace. */
export const MANIFEST_DIR = join(".reqcoon", "projects")

/** One project that reqcoon registers in a workspace. */
export interface RequirementProject {
  /** The id of the project, e.g. "rattorney". */
  readonly id: string
  /** The prefix its requirement ids carry, e.g. "RAT". */
  readonly prefix: string
  /**
   * The root of the project in the workspace - the directory its code lives in.
   *
   * The root is optional: a manifest that names none leaves the project without a place,
   * and a manifest that names a root outside of the workspace leaves it without one too.
   */
  readonly root?: string
}

/** The projects of a workspace, by the prefix their requirement ids carry. */
export type RequirementProjects = ReadonlyMap<string, string>

/**
 * The projects that reqcoon registers in a workspace.
 *
 * A manifest that cannot be read is skipped: a broken manifest of one project must not hide
 * the projects that are readable.
 */
export function listRequirementProjects(root: string): RequirementProject[] {
  const dir = join(root, MANIFEST_DIR)
  if (!existsSync(dir)) return []
  const projects: RequirementProject[] = []
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".json")) continue
    const project = readProject(join(dir, entry), entry.replace(/\.json$/, ""), root)
    if (project) projects.push(project)
  }
  return projects
}

/** The projects of a workspace, by the prefix their requirement ids carry. */
export function requirementProjectsOf(root: string): RequirementProjects {
  return new Map(listRequirementProjects(root).map((project) => [project.prefix, project.id]))
}

/**
 * The projects of the workspace that holds a directory.
 *
 * The workspace root is the directory that registers the projects; a directory without one
 * is its own workspace and registers none.
 */
export function requirementProjectsFor(from: string): RequirementProjects {
  return requirementProjectsOf(findWorkspaceRoot(from) ?? from)
}

/**
 * The root of the workspace that holds a directory.
 *
 * The search walks up: the attorney runs from the package, the workspace root is above it.
 */
export function findWorkspaceRoot(from: string): string | undefined {
  let dir = resolve(from)
  for (;;) {
    if (listRequirementProjects(dir).length > 0) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** The project of one manifest - the id, the prefix and the root it declares. */
function readProject(
  path: string,
  fallbackId: string,
  workspaceRoot: string,
): RequirementProject | undefined {
  try {
    const manifest = readJsonConfig(path)
    const system = (manifest.system ?? {}) as Record<string, unknown>
    const id = typeof system.id === "string" && system.id.trim() ? system.id.trim() : fallbackId
    const prefix = typeof system.prefix === "string" ? system.prefix.trim() : ""
    if (!prefix) return undefined
    const root = readRoot(system["root"], dirname(path), workspaceRoot)
    return { id, prefix, ...(root ? { root } : {}) }
  } catch {
    return undefined
  }
}

/**
 * The root of the project, as its manifest names it.
 *
 * The path of a manifest is relative to the directory of the manifest, and the root has to
 * stay inside the workspace: a manifest that names a root outside of it is refused, so
 * that a walk over the projects of the workspace never leaves the workspace.
 *
 * @param raw the value of the field `system.root` of the manifest.
 * @param manifestDir the directory of the manifest - the base of a relative path.
 * @param workspaceRoot the root of the workspace - the border the root has to keep.
 */
function readRoot(raw: unknown, manifestDir: string, workspaceRoot: string): string | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  const resolved = resolve(manifestDir, raw.trim())
  const inside = relative(workspaceRoot, resolved)
  // A path that leaves the workspace is refused: `..` at the front, or an absolute path
  // that the relative path could not express.
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return undefined
  return resolved
}
