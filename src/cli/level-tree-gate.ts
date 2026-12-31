import { levelOf, type LevelNode } from "./levels.js"

/**
 * The levels of the commit gate, of the hooks, of the charter, of the offline store and of
 * the service.
 *
 * The words of the groups and of their subcommands live here, so that the usage of a
 * level and the refusal of an unknown word speak about the same words.
 */
export const COMMIT_LEVEL: LevelNode = levelOf(
  "commit",
  "the approval of the commits",
  "<subcommand> [options]",
  [],
  [
    levelOf(
      "show",
      "the approval that a commit needs",
      "[--request <id>] [--repo <dir>]",
      ["--request", "--repo"],
    ),
    levelOf(
      "approve",
      "approve the content of a commit",
      "[--request <id>] [--session <id>] [--from <tip-sha>] [--staged] [--all] [--allow-unvalidated] [--repo <dir>]",
      ["--request", "--session", "--from", "--staged", "--all", "--allow-unvalidated", "--repo"],
    ),
    levelOf(
      "attest",
      "attest that a commit belongs to its request (the agent stays accountable for it)",
      "--sha <sha> [--request <id>] [--session <id>] [--repo <dir>]",
      ["--sha", "--request", "--session", "--repo"],
    ),
    levelOf(
      "check-ledger",
      "what the ledger holds about a commit",
      "[--sha <sha>] [--repo <dir>]",
      ["--sha", "--repo"],
    ),
    levelOf("check-tree", "what the ledger holds about a tree", "--tree <sha>", ["--tree"]),
    levelOf(
      "ledger-entry",
      "one entry of the ledger",
      "[--sha <sha>] [--repo <dir>]",
      ["--sha", "--repo"],
    ),
  ],
)

/** The levels of the git hooks. */
export const HOOK_LEVEL: LevelNode = levelOf(
  "hook",
  "the hooks of the repository",
  "<subcommand> [options]",
  [],
  [
    levelOf(
      "install",
      "point the hooks of the repository at the tool",
      "[--repo <dir>] [--local] [--no-seed] [--commit-msg | --no-commit-msg]",
      ["--repo", "--local", "--no-seed", "--commit-msg", "--no-commit-msg"],
    ),
    levelOf(
      "commit-msg",
      "check a commit header and changed areas against declared commit-format rules",
      "(<message-file> | --commit <sha>) [--repo <dir>] [--config <path>] [--force]",
      ["--repo", "--commit", "--config", "--force"],
    ),
    levelOf("pre-commit", "the hook of a commit", "[--repo <dir>]", ["--repo"]),
    levelOf("pre-merge-commit", "the hook of a merge commit", "[--repo <dir>]", ["--repo"]),
    levelOf(
      "post-commit",
      "the hook that runs after a commit",
      "[--repo <dir>] [--print-conclusion]",
      ["--repo", "--print-conclusion"],
    ),
    levelOf("pre-push", "the hook of a push", "[--repo <dir>]", ["--repo"]),
  ],
)

/** The levels of the configuration. */
export const CONFIG_LEVEL: LevelNode = levelOf(
  "config",
  "the configuration and feature toggles of the tool",
  "<subcommand> [options]",
  [],
  [
    levelOf("show", "show the resolved configuration and feature toggles", "[--json]", ["--json", "--as-json"]),
    levelOf(
      "set",
      "update individual feature toggles in config.json",
      "[--requests true|false] [--tasks true|false] [--incidents true|false] [--memories true|false] [--reqcoon-lookup true|false] [--commit-gate true|false] [--commit-format true|false] [--worktrees true|false] [--pipeline-wait true|false] [--documentation-warning true|false] [--prompt-provenance true|false] [--json]",
      [
        "--requests",
        "--tasks",
        "--incidents",
        "--memories",
        "--reqcoon-lookup",
        "--commit-gate",
        "--commit-format",
        "--worktrees",
        "--pipeline-wait",
        "--documentation-warning",
        "--prompt-provenance",
        "--json",
        "--as-json",
      ],
    ),
    levelOf("feature", "turn one feature toggle on or off", "<name> <true|false> [--json]", ["--json"]),
    levelOf("migrate", "move the legacy TOML configurations to JSON", "[--apply] [--repo <dir>] [--json]", ["--apply", "--repo", "--json"]),
  ],
)

/** The levels of the charter. */
export const CHARTER_LEVEL: LevelNode = levelOf(
  "charter",
  "the rules of the work",
  "<subcommand> [options]",
  [],
  [
    levelOf("init", "write the charter of the user", "[--force]", ["--force"]),
    levelOf("validate", "check the charter of the user", "", []),
    levelOf("show", "the charter of the user", "", []),
    levelOf("render", "the charter of the user, readable", "[--short] [--section <clause>]", ["--short", "--section"]),
    levelOf("audit", "the clauses whose enforcer is unknown", "", []),
  ],
)

/** The levels of the offline store. */
export const CONFLICT_LEVEL: LevelNode = levelOf(
  "conflict",
  "the conflicts of the offline store",
  "<subcommand> [options]",
  [],
  [
    levelOf("list", "the conflicts of the offline store", "[--as-json]", ["--as-json"]),
    levelOf("resolve", "resolve a conflict of the offline store", "--id <db/document> --keep remote|local", ["--id", "--keep"]),
  ],
)

/** The levels of the sync of the offline store. */
export const SYNC_LEVEL: LevelNode = levelOf(
  "sync",
  "the sync of the offline store",
  "[--dry-run] [--as-json]",
  ["--dry-run", "--as-json"],
)

/** The levels of the MCP server. */
export const MCP_LEVEL: LevelNode = levelOf(
  "mcp",
  "the MCP server of the request contract",
  "[--repo <dir>] [--session <id>] [--require-session]",
  ["--repo", "--session", "--require-session"],
)

/** The levels of the service of the store. */
export const SERVE_LEVEL: LevelNode = levelOf(
  "serve",
  "the service that holds the credentials of the store",
  "[--host <host>] [--port <port>] [--base-path <path>] [--read-token <token>] [--supervise-read-token <token>] [--supervise-token <token>] [--decide-token <token>] [--token <token>] [--repo <dir>]",
  [
    "--host",
    "--port",
    "--base-path",
    "--read-token",
    "--supervise-read-token",
    "--supervise-token",
    "--decide-token",
    "--token",
    "--repo",
  ],
)

/** The levels of the read-only task overview Web UI. */
export const UI_LEVEL: LevelNode = levelOf(
  "ui",
  "serve the read-only task overview web UI on loopback",
  "[--host <addr>] [--port <n>] [--no-open]",
  ["--host", "--port", "--no-open"],
)

/** The level of IDE adapter delegation (`mcp`, `tools`, `settings`). */
export const IDE_LEVEL: LevelNode = levelOf(
  "ide",
  "manage IDE MCP wiring, permissions, and Cmoniq registry toggles",
  "<mcp|tools|settings> <command> [options]",
  [],
)

/** The level of the help of the tool. */
export const HELP_LEVEL: LevelNode = levelOf("help", "the help of the tool", "[--all]", ["--all"])
