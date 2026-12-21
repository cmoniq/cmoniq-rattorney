/**
 * The configuration files that live in a repository itself.
 *
 * A repository decides on its own how it is committed to and how its worktrees are built,
 * so the files that say so live in the repository and not in the home directory of a machine.
 * The paths are relative to the root of the repository.
 */

/** The file that names the format of the commit messages of a repository. */
export const REPO_COMMIT_FORMAT_FILE = ".rattorney/commit-format.json"

/** The TOML file that the JSON file replaced. */
export const LEGACY_REPO_COMMIT_FORMAT_FILE = ".rattorney/commit-format.toml"

/** The file that names what a worktree of a repository needs. */
export const REPO_WORKTREE_FILE = ".rattorney/worktree.json"

/** The TOML file that the JSON file replaced. */
export const LEGACY_REPO_WORKTREE_FILE = ".rattorney/worktree.toml"

/** The file that names the pipeline of a repository and the source of its status. */
export const REPO_PIPELINE_FILE = ".rattorney/pipeline.json"

/** The file that names the commands that run around a landing (SRQ-RAT-153, SRQ-RAT-161). */
export const REPO_LAND_FILE = ".rattorney/land.json"

/** The file that names which commits need a documentation commit (SRQ-RAT-165). */
export const REPO_DOCUMENTATION_FILE = ".rattorney/documentation.json"

/** The file that names the command of the release status of a repository (SRQ-RAT-183). */
export const REPO_RELEASE_FILE = ".rattorney/release.json"
