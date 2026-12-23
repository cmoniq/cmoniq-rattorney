/**
 * Git checkout inspection and qualifying commit scanning for `rattorney task maintenance` (SRQ-RAT-159).
 */

import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { relative } from "node:path"
import { gitEnvironment } from "../core/git-environment.js"
import { isMaintenanceRelevantCommit } from "../core/maintenance-commits.js"

/** The checkout of a project: the repository that holds it and the path of the project inside it. */
export interface MaintenanceCheckout {
  /** The root of the repository that holds the project. */
  readonly repoRoot: string
  /** The path of the project inside the repository - empty when the project is the repository. */
  readonly path: string
}

/** Summary of qualifying commits discovered for one project since its last closed pass. */
export interface MaintenanceCommitScan {
  readonly count: number
  readonly subjects: string[]
}

/** The checkout of a project, or undefined when its root is no checkout of git. */
export function readCheckout(root: string): MaintenanceCheckout | undefined {
  const top = runGit(root, ["rev-parse", "--show-toplevel"])
  if (!top) return undefined
  // Git names the root of the repository as the path without the links that lead to it, so
  // the path of the project inside the repository is only the right one when both of them
  // are read the same way.
  const inside = relative(top, realPath(root))
  return { repoRoot: top, path: inside === "" ? "" : inside }
}

/** The path of a directory without the links that lead to it - the path git names. */
export function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Reads qualifying code/test/config commits of a project since `since` (or across history when
 * `since` is undefined).
 *
 * Git names the moment of a commit with the second and reads `--since` with the second as its
 * finest grain, so commits are compared at millisecond resolution after narrowing with a 2-second
 * margin. Each commit's changed paths inside the project are inspected so pure doc, changelog,
 * spec, asset, or `package.json` metadata commits do not trigger maintenance passes.
 */
export function readMaintenanceCommits(
  checkout: MaintenanceCheckout,
  since: string | undefined,
  namedLimit: number,
): MaintenanceCommitScan {
  const sinceMs = since ? Date.parse(since) : undefined
  const margin = sinceMs !== undefined && Number.isFinite(sinceMs)
    ? new Date(sinceMs - 2000).toISOString()
    : undefined
  const args = ["log", "--format=%x1e%cI%x09%s", "--name-only"]
  if (margin) args.push(`--since=${margin}`)
  if (checkout.path) args.push("--", checkout.path)

  const out = runGit(checkout.repoRoot, args) ?? ""
  if (!out) return { count: 0, subjects: [] }

  const prefix = checkout.path ? `${checkout.path.replace(/\\/g, "/").replace(/\/+$/, "")}/` : ""
  const relevant: string[] = []
  for (const rawRecord of out.split("\x1e")) {
    const lines = rawRecord
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
    if (lines.length === 0) continue
    const [header, ...rawFiles] = lines
    const tab = header!.indexOf("\t")
    if (tab === -1) continue
    const at = Date.parse(header!.slice(0, tab))
    const subject = header!.slice(tab + 1)
    if (sinceMs !== undefined && Number.isFinite(sinceMs)) {
      if (!Number.isFinite(at) || at <= sinceMs) continue
    }
    const files = rawFiles.map((file) => {
      const normalized = file.replace(/\\/g, "/")
      return prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized
    })
    if (!isMaintenanceRelevantCommit({ subject, files })) continue
    relevant.push(subject)
  }
  return {
    count: relevant.length,
    subjects: relevant.slice(0, namedLimit),
  }
}

/** Run a git command in a directory and return its output - empty when git refuses. */
export function runGit(cwd: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return undefined
  }
}
