import { existsSync } from "node:fs"
import { join } from "node:path"
import { copyPath } from "./copy-path.js"
import { appendExcludePaths, ensureExcludeFile } from "./exclude-paths.js"
import { linkPath } from "./link-path.js"
import { readWorktreeConfig } from "./worktree-config.js"
import { readIncludeEntries } from "./worktree-include.js"

/**
 * The bootstrap of a linked worktree.
 *
 * A linked worktree holds the tracked files of the branch and nothing else: the secrets of
 * the machine and the shared working directory live in the primary checkout. The bootstrap
 * copies them over, and it never overwrites what the worktree already holds - a second run
 * of the bootstrap changes nothing.
 */

/** What a bootstrap needs to know. */
export interface BootstrapOptions {
  /** The root of the primary checkout, the place the files are copied from. */
  readonly primaryRoot: string
  /** The root of the linked worktree, the place the files are copied into. */
  readonly targetRoot: string
  /** The branch of the worktree. */
  readonly branch: string
  /** The exclude file of the repository. */
  readonly excludeFile: string
}

/** What a bootstrap has done. */
export interface BootstrapResult {
  /** The files that were copied into the worktree. */
  readonly copiedFiles: readonly string[]
  /** The directories that were copied into the worktree. */
  readonly copiedDirs: readonly string[]
  /** The directories that were linked into the worktree. */
  readonly linkedDirs: readonly string[]
  /** The paths that were written into the exclude file of the repository. */
  readonly excluded: readonly string[]
  /** The paths that the worktree already held, or that the primary checkout does not have. */
  readonly skipped: readonly string[]
  /** Configured `copy_dirs` entries absent from both the primary checkout and the worktree. */
  readonly missingCopyDirs: readonly string[]
  /** Whether the branch is an isolated one, a branch whose worktree holds no secret. */
  readonly isolated: boolean
}

/**
 * Copy the files of the primary checkout into a linked worktree.
 *
 * The files of the include list and the linked directories are left out for an isolated
 * branch: such a worktree holds no secret and no shared working directory.
 */
export function bootstrapWorktree(options: BootstrapOptions): BootstrapResult {
  const config = readWorktreeConfig(options.primaryRoot)
  const isolated = config.isolatedBranches.includes(options.branch)
  const copiedFiles: string[] = []
  const copiedDirs: string[] = []
  const linkedDirs: string[] = []
  const skipped: string[] = []
  const missingCopyDirs: string[] = []

  const entries = isolated ? [] : readIncludeEntries(options.primaryRoot)
  for (const entry of entries) {
    const copied = copyPath(join(options.primaryRoot, entry), join(options.targetRoot, entry))
    if (copied) copiedFiles.push(entry)
    else skipped.push(entry)
  }

  for (const dir of config.copyDirs) {
    const source = join(options.primaryRoot, dir)
    const destination = join(options.targetRoot, dir)
    if (existsSync(destination)) {
      skipped.push(dir)
    } else if (!existsSync(source)) {
      missingCopyDirs.push(dir)
      skipped.push(dir)
    } else if (copyPath(source, destination)) {
      copiedDirs.push(dir)
    } else {
      skipped.push(dir)
    }
  }

  for (const dir of isolated ? [] : config.linkDirs) {
    const linked = linkPath(join(options.primaryRoot, dir), join(options.targetRoot, dir))
    if (linked) linkedDirs.push(dir)
    else skipped.push(dir)
  }

  const excluded = appendExcludePaths(
    ensureExcludeFile(options.excludeFile),
    [...copiedFiles, ...copiedDirs, ...linkedDirs],
  )

  return { copiedFiles, copiedDirs, linkedDirs, excluded, skipped, missingCopyDirs, isolated }
}
