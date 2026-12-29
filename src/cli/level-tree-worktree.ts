import { levelOf, type LevelNode } from "./levels.js"

/**
 * The levels of the worktree group and of the landing (SRQ-RAT-151, SRQ-RAT-152, SRQ-RAT-153).
 *
 * The commands of the group work on the worktrees of a repository; the landing moves a branch
 * into its base branch.
 */

/** The level of the worktree group. */
export const WORKTREE_LEVEL: LevelNode = levelOf(
  "worktree",
  "the worktrees of a repository",
  "bootstrap|create|session|list|clean [options]",
  [],
  [
    levelOf(
      "bootstrap",
      "copy the files of the primary checkout into a linked worktree",
      "[path] [--json]",
      ["--json"],
    ),
    levelOf(
      "create",
      "create a linked worktree on a branch of its own and bootstrap it",
      "<branch> [--path <dir>] [--from <ref>] [--session <id>] [--json]",
      ["--path", "--from", "--session", "--json"],
    ),
    levelOf(
      "session",
      "create the worktree of a session on a branch of its own and bootstrap it",
      "<session-id> [--from <ref>] [--json]",
      ["--from", "--json"],
    ),
    levelOf(
      "list",
      "list the linked worktrees, the session that created them and the work they hold",
      "[--base <branch>] [--json]",
      ["--base", "--json"],
    ),
    levelOf(
      "clean",
      "remove landed, merged-in-base, untouched session, and empty taskybara worktrees that are safe to reclaim",
      "[--apply] [--untouched-age <seconds>] [--attention-age <seconds>] [--fail-on-attention] [--path <dir>] [--json]",
      ["--apply", "--untouched-age", "--attention-age", "--fail-on-attention", "--path", "--json"],
    ),
  ],
)

/** The level of the landing. */
export const LAND_LEVEL: LevelNode = levelOf(
  "land",
  "land the branch of this checkout into its base branch",
  "[--base <branch>] [--remote <name>] [--request <id>] [--session <id>] [--landed-ref-prefix <ref>] [--no-ff-base] [--isolated-no-hooks --expect-head <sha>] [--dry-run] [--finish] [--keep-worktree] [--json]",
  [
    "--base",
    "--remote",
    "--request",
    "--session",
    "--landed-ref-prefix",
    "--no-ff-base",
    "--isolated-no-hooks",
    "--expect-head",
    "--dry-run",
    "--finish",
    "--keep-worktree",
    "--json",
  ],
)
