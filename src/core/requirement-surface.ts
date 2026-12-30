import { existsSync, readdirSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import { MANIFEST_DIR } from "./requirement-projects.js"

/**
 * The tracked implementation and specification surface of Reqcoon projects (SRQ-RAT-188).
 *
 * Maps a repo-relative written path to its owning Reqcoon project (longest matching project
 * root inside the checkout), restricted to tracked implementation, manifest-linked `impl`, and
 * `.specify/` paths so standalone test and documentation edits stay ungated.
 */

/** One written path owned by a registered Reqcoon project's gated surface. */
export interface TrackedWriteTarget {
  /** The id of the owning Reqcoon project (e.g. `"rattorney"`). */
  readonly projectId: string
  /** The project root relative to the checkout root (`""` for a workspace-root project). */
  readonly projectRootRel: string
  /** The target file path relative to the owning project root. */
  readonly fileRelToProject: string
  /** The target file path relative to the checkout root. */
  readonly repoRelativePath: string
  /** Requirement ids whose manifest `impl` links claim this exact file. */
  readonly linkedSrqs: readonly string[]
}

interface ParsedProjectSurface {
  readonly id: string
  readonly rootRel: string
  readonly trackedImpl: readonly string[]
  readonly ignoreImpl: readonly string[]
  readonly linkedImpl: ReadonlyMap<string, readonly string[]>
  readonly linkedEvidence: ReadonlySet<string>
}

/** Evidence-only directory prefixes left ungated unless explicitly linked as `impl` or under `.specify/`. */
const EVIDENCE_DIRS = new Set(["test", "tests", "__tests__", "docs", ".reqcoon"])

/** File basenames left ungated unless explicitly linked as `impl` or under `.specify/`. */
const EVIDENCE_BASENAMES = new Set(["package-lock.json", ".gitignore"])

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

function matchesPrefix(relPath: string, prefix: string): boolean {
  const clean = normalizePath(prefix)
  if (!clean) return false
  return relPath === clean || relPath.startsWith(`${clean}/`)
}

function isSpecPath(relPath: string): boolean {
  return relPath === ".specify" || relPath.startsWith(".specify/")
}

function isEvidencePath(relPath: string): boolean {
  const segments = relPath.split("/")
  if (segments.some((seg) => EVIDENCE_DIRS.has(seg))) return true
  const base = segments[segments.length - 1] ?? ""
  const lower = base.toLowerCase()
  if (EVIDENCE_BASENAMES.has(lower)) return true
  if (lower.startsWith("license")) return true
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return true
  if (lower.startsWith("test_") || /\.test\.[^.]+$/.test(lower) || /\.spec\.[^.]+$/.test(lower)) {
    return true
  }
  return false
}

function stringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    .map((entry) => normalizePath(entry.trim()))
    .filter(Boolean)
}

function resolveProjectRootRel(
  rawRoot: unknown,
  manifestDir: string,
  workspaceRoot: string,
): string | undefined {
  if (rawRoot === undefined || rawRoot === null || (typeof rawRoot === "string" && rawRoot.trim() === "")) {
    // Minimal manifest without an explicit root (e.g. single-project repo) owns the workspace root.
    return ""
  }
  if (typeof rawRoot !== "string") return undefined
  const resolved = resolve(manifestDir, rawRoot.trim())
  const rel = normalizePath(relative(workspaceRoot, resolved))
  if (rel.startsWith("..") || isAbsolute(rel)) return undefined
  return rel === "." ? "" : rel
}

function readProjectSurface(
  manifestPath: string,
  fallbackId: string,
  workspaceRoot: string,
): ParsedProjectSurface | undefined {
  try {
    const manifest = readJsonConfig(manifestPath)
    const system = (manifest.system ?? {}) as Record<string, unknown>
    const id = typeof system.id === "string" && system.id.trim() ? system.id.trim() : fallbackId
    const rootRel = resolveProjectRootRel(system.root, dirname(manifestPath), workspaceRoot)
    if (rootRel === undefined) return undefined

    const coverage = (manifest.coverage ?? {}) as Record<string, unknown>
    const trackedImpl = stringArray(coverage.tracked_impl)
    const ignoreImpl = stringArray(coverage.ignore_impl)

    const linkedImpl = new Map<string, string[]>()
    const linkedEvidence = new Set<string>()
    const rawLinks = Array.isArray(manifest.links) ? manifest.links : []
    for (const entry of rawLinks) {
      if (!entry || typeof entry !== "object") continue
      const link = entry as Record<string, unknown>
      const srq = typeof link.srq === "string" ? link.srq.trim() : ""
      for (const file of stringArray(link.impl)) {
        if (!srq) continue
        const existing = linkedImpl.get(file)
        if (existing) {
          if (!existing.includes(srq)) existing.push(srq)
        } else {
          linkedImpl.set(file, [srq])
        }
      }
      for (const file of [...stringArray(link.tests), ...stringArray(link.docs)]) {
        linkedEvidence.add(file)
      }
    }

    return { id, rootRel, trackedImpl, ignoreImpl, linkedImpl, linkedEvidence }
  } catch {
    return undefined
  }
}

function loadWorkspaceSurfaces(workspaceRoot: string): ParsedProjectSurface[] {
  const dir = join(workspaceRoot, MANIFEST_DIR)
  if (!existsSync(dir)) return []
  const surfaces: ParsedProjectSurface[] = []
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".json")) continue
    const surface = readProjectSurface(join(dir, entry), entry.slice(0, -".json".length), workspaceRoot)
    if (surface) surfaces.push(surface)
  }
  // Longest project root wins when projects nest (e.g. rattorney inside a workspace monorepo).
  return surfaces.sort((a, b) => b.rootRel.length - a.rootRel.length || a.id.localeCompare(b.id))
}

function relativeToProject(repoRelPath: string, projectRootRel: string): string | undefined {
  if (projectRootRel === "") return repoRelPath
  if (repoRelPath === projectRootRel) return ""
  return repoRelPath.startsWith(`${projectRootRel}/`)
    ? repoRelPath.slice(projectRootRel.length + 1)
    : undefined
}

function isGatedInSurface(surface: ParsedProjectSurface, fileRelToProject: string): boolean {
  if (!fileRelToProject) return false
  if (surface.ignoreImpl.some((ignored) => matchesPrefix(fileRelToProject, ignored))) return false
  if (surface.linkedImpl.has(fileRelToProject)) return true
  if (isSpecPath(fileRelToProject)) return true
  if (surface.linkedEvidence.has(fileRelToProject)) return false
  if (isEvidencePath(fileRelToProject)) return false
  if (surface.trackedImpl.length > 0) {
    return surface.trackedImpl.some((tracked) => matchesPrefix(fileRelToProject, tracked))
  }
  return true
}

/** Resolve one repo-relative path to its gated Reqcoon project target, if any. */
export function resolveTrackedProjectForPath(
  repoRoot: string,
  repoRelativePath: string,
): TrackedWriteTarget | undefined {
  const targets = resolveTrackedTargets(repoRoot, [repoRelativePath])
  return targets[0]
}

/** Resolve a batch of repo-relative written paths to their gated Reqcoon project targets. */
export function resolveTrackedTargets(
  repoRoot: string,
  repoRelativePaths: readonly string[],
): TrackedWriteTarget[] {
  if (!repoRoot || repoRelativePaths.length === 0) return []
  const surfaces = loadWorkspaceSurfaces(repoRoot)
  if (surfaces.length === 0) return []

  const results: TrackedWriteTarget[] = []
  const seen = new Set<string>()
  for (const rawPath of repoRelativePaths) {
    const repoRelativePath = normalizePath(rawPath)
    if (!repoRelativePath || seen.has(repoRelativePath)) continue
    seen.add(repoRelativePath)

    // Pick the most specific matching project root; do not fall back to an outer root if
    // the inner project intentionally left this file ungated (e.g. a package's own tests).
    const owner = surfaces.find((surface) => relativeToProject(repoRelativePath, surface.rootRel) !== undefined)
    if (!owner) continue
    const fileRelToProject = relativeToProject(repoRelativePath, owner.rootRel)
    if (!fileRelToProject || !isGatedInSurface(owner, fileRelToProject)) continue

    results.push({
      projectId: owner.id,
      projectRootRel: owner.rootRel,
      fileRelToProject,
      repoRelativePath,
      linkedSrqs: owner.linkedImpl.get(fileRelToProject) ?? [],
    })
  }
  return results
}
