/**
 * The tables that tell a command that reads from a command that writes.
 *
 * The lists name the commands of the ecosystem of the gate (rattorney, reqcoon, git) and the
 * commands that write whatever they are asked to write. Everything the tables do not name
 * stays a write: the check fails closed on what it cannot see into.
 */

export const READ_ONLY_COMMANDS = new Set([
  "cd", "ls", "cat", "head", "tail", "grep", "rg", "egrep", "fgrep", "fd", "wc", "stat",
  "file", "du", "df", "tree", "pwd", "which", "whereis", "echo", "printf", "date", "whoami", "id",
  "basename", "dirname", "realpath", "readlink", "jq", "uniq", "cut", "tr", "diff",
  "cmp", "md5sum", "sha1sum", "sha256sum", "sha512sum", "cksum", "base64", "ps", "uptime",
  "uname", "hostname", "ip", "ss", "ping", "dig", "host", "nslookup", "getent", "true", "false",
  "paste", "test", "[", "seq", "comm", "nl", "tac", "rev", "printenv", "free", "nproc",
])

/** PowerShell cmdlets that only change shell directory state (matched case-insensitively). */
export const CASE_INSENSITIVE_READ_ONLY_COMMANDS = new Set(["set-location"])

export const READ_ONLY_REQCOON = new Set(["search", "show", "ontology", "list", "report", "help", "version"])

export const READ_ONLY_GIT = new Set([
  "status", "log", "show", "ls-files", "ls-tree", "ls-remote", "blame", "rev-parse", "describe",
  "shortlog", "cat-file", "grep", "whatchanged", "merge-base", "rev-list", "for-each-ref",
  "show-ref", "diff-tree", "diff-files", "diff-index", "name-rev", "check-ignore", "check-attr",
  "var", "count-objects", "cherry", "range-diff",
])

/** The flags that ask a command to talk instead of to act. */
export const HELP_FLAGS = new Set(["--help", "-h", "--version"])

/**
 * The commands that write whatever they are asked to write.
 *
 * They stay writes even when they carry a help flag: the flag tells a command that it is
 * asked to act, not that it may act. The interpreters are among them, because the code they
 * run is not visible to the check.
 */
export const KNOWN_WRITE_COMMANDS = new Set([
  "rm", "rmdir", "cp", "mv", "install", "mkdir", "touch", "tee", "chmod", "chown",
  "dd", "truncate", "shred", "ln", "npm", "pnpm", "yarn", "pip", "pip3", "uv",
  "apt", "apt-get", "brew", "docker", "podman", "service", "ssh", "scp",
  "rsync", "sftp", "curl", "wget", "python", "python3", "node", "nodejs", "bun", "deno",
  "kill", "pkill", "killall", "tar", "unzip", "zip", "gzip", "gunzip", "make", "cmake",
  "pytest", "cargo", "go", "mvn", "gradle",
])

/** The commands that run the command that follows them instead of doing a thing of their own. */
export const WRAPPER_COMMANDS = new Set(["timeout", "time", "nice", "env", "command", "nohup", "stdbuf"])

/** The flags of the wrappers that carry a value of their own. */
export const WRAPPER_VALUE_FLAGS: Record<string, Set<string>> = {
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  nice: new Set(["-n", "--adjustment"]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
}

/** The verbs of the rattorney CLI that only read. */
export const RATTORNEY_READ_VERBS: Record<string, Set<string>> = {
  task: new Set(["show", "list", "ready", "history"]),
  request: new Set(["status", "session", "thread", "open"]),
  incident: new Set(["list", "show"]),
  memory: new Set(["list", "show", "search"]),
  commit: new Set(["show"]),
  config: new Set(["show"]),
  charter: new Set(["show", "render", "audit"]),
  store: new Set(["health"]),
}

/** The flags of git that stand before its sub-command. */
export const GIT_GLOBAL_FLAGS_WITH_VALUE = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env",
])

/** The keywords that open a body of commands. */
export const LOOP_START = /^(for|while|until)\b/
/** The keyword that closes the body of a loop. */
export const LOOP_END = /^done\b/
/** The keyword that opens the body of a loop. */
export const LOOP_BODY_START = /^do\b\s*/

/** An assignment at the head of a command, such as `LANG=C`. */
export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

export const GIT_WRITE_FORMS: Record<string, (args: string[]) => boolean> = {
  stash: (args) => !["list", "show"].includes(args[0] ?? ""),
  tag: (args) =>
    !args.some((arg) => arg === "-l" || arg === "--list") &&
    args.some((arg) => !arg.startsWith("-")),
  branch: (args) => {
    // Listing filters consume a revision. A bare revision without a filter creates a branch.
    if (args.some((arg) => /^-(?:[dDmMcCf]|[ar]+[dDmMcCf])|^--(?:delete|move|copy|force|edit-description|set-upstream|unset-upstream)/.test(arg))) return true
    if (args.some((arg) => ["-l", "--list", "-a", "--all", "-r", "--remotes"].includes(arg))) return false
    return args.some((arg, index) => !arg.startsWith("-") &&
      !["--merged", "--no-merged", "--contains", "--no-contains", "--points-at"].includes(args[index - 1] ?? ""))
  },
  remote: (args) =>
    ["add", "append", "rename", "remove", "rm", "set-head", "set-branches", "set-url", "prune", "update"].includes(
      args[0] ?? "",
    ),
  config: (args) =>
    !args.some((arg) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg)),
  reflog: (args) => args.some((arg) => ["expire", "delete"].includes(arg)),
  diff: (args) => args.some((arg) => arg === "--output" || arg.startsWith("--output=")),
  // `git apply` with `--stat`, `--numstat`, `--summary`, or `--check` only inspects unless `--apply` is also given.
  apply: (args) => {
    const hasReadOnlyFlag = args.some((arg) => ["--stat", "--numstat", "--summary", "--check"].includes(arg))
    const forcesApply = args.some((arg) => arg === "--apply")
    return !hasReadOnlyFlag || forcesApply
  },
}

/** The flags of journalctl that change the journal; every other flag only reads it. */
const JOURNALCTL_WRITE_FLAGS = new Set([
  "--vacuum-size", "--vacuum-time", "--vacuum-files", "--rotate", "--flush", "--sync",
  "--relinquish-var", "--smart-relinquish-var", "--setup-keys", "--update-catalog",
])

/** The subcommands of systemctl that only inspect units; every other subcommand acts on them. */
const SYSTEMCTL_READ_SUBCOMMANDS = new Set([
  "status", "show", "cat", "help", "list-units", "list-unit-files", "list-timers", "list-sockets",
  "list-dependencies", "list-jobs", "list-machines", "is-active", "is-enabled", "is-failed",
  "is-system-running", "show-environment", "get-default",
])

/** The flags of systemctl that carry a value as the next word. */
const SYSTEMCTL_VALUE_FLAGS = new Set([
  "-n", "--lines", "-p", "--property", "-t", "--type", "--state", "-o", "--output", "-H", "--host",
  "-M", "--machine",
])

/** The subcommand of a systemctl call: the first word that is neither a flag nor its value. */
function systemctlSubcommand(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (SYSTEMCTL_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (!arg.startsWith("-")) return arg
  }
  return undefined
}

const MUTATING_FIND_FLAGS = new Set([
  "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fls", "-fprint", "-fprint0", "-fprintf",
])

/** Read-only `ssh-keygen` mode flags: fingerprint (`-l`), print public key (`-y`), search known_hosts (`-F`). */
const SSH_KEYGEN_READ_MODES = new Set(["l", "y", "F"])
/** All short flags permitted alongside a read-only `ssh-keygen` mode (`f`, `E`, `v`, `B`, `m`). */
const SSH_KEYGEN_READ_FLAGS = new Set(["l", "y", "F", "f", "E", "v", "B", "m"])
/** Short flags of `ssh-keygen` that consume the next argument when standing at the end of a flag cluster. */
const SSH_KEYGEN_VALUE_FLAGS = new Set(["f", "E", "F", "m"])

/** Whether an `ssh-keygen` invocation writes keys or known_hosts instead of only inspecting them. */
function sshKeygenWrites(args: string[]): boolean {
  let hasReadMode = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === "--") break
    if (!arg.startsWith("-") || arg === "-") continue
    if (arg.startsWith("--")) return true
    const chars = arg.slice(1)
    if (chars.length === 0) return true
    for (let c = 0; c < chars.length; c += 1) {
      const flag = chars[c]
      if (!SSH_KEYGEN_READ_FLAGS.has(flag)) return true
      if (SSH_KEYGEN_READ_MODES.has(flag)) hasReadMode = true
      if (SSH_KEYGEN_VALUE_FLAGS.has(flag)) {
        if (c === chars.length - 1) i += 1
        break
      }
    }
  }
  return !hasReadMode
}

/** Inspection subcommands of `openssl` that only read unless given an output/signing flag. */
const OPENSSL_READ_SUBCOMMANDS = new Set([
  "x509", "dgst", "md5", "sha1", "sha256", "sha512", "verify", "version", "list", "ciphers",
  "asn1parse", "s_client",
])

const OPENSSL_WRITE_FLAGS = new Set([
  "-out", "-keyout", "-sign", "-signkey", "-CA", "-CAkey", "-CAcreateserial", "-CAserial",
])

/** Whether an `openssl` invocation writes files or acts outside read-only inspection subcommands. */
function opensslWrites(args: string[]): boolean {
  const sub = args[0]
  if (sub === undefined) return true
  if (HELP_FLAGS.has(sub)) return false
  if (!OPENSSL_READ_SUBCOMMANDS.has(sub)) return true
  return args.slice(1).some(
    (arg) =>
      OPENSSL_WRITE_FLAGS.has(arg) ||
      arg.startsWith("-out=") ||
      arg.startsWith("-keyout=") ||
      arg.startsWith("-signkey="),
  )
}

/** Read-only subcommands of tracehound; install-skill, remove-skill, uninstall, and unknown subcommands write. */
const TRACEHOUND_READ_SUBCOMMANDS = new Set([
  "runs", "session", "trace", "problems", "summary", "export-diagnostics", "check-skill", "help", "version",
])

/** Strictly read-only top-level subcommands of `rizzstructions`. */
const RIZZSTRUCTIONS_READ_SUBCOMMANDS = new Set([
  "onboard", "validate", "doctor", "packs", "trace", "version", "help",
])

/** Strictly read-only `<group> <verb>` subcommands of `rizzstructions` (`rizzplays list` compiles and stays a write). */
const RIZZSTRUCTIONS_READ_GROUP_VERBS: Record<string, Set<string>> = {
  targets: new Set(["list", "test", "describe"]),
  reminder: new Set(["list"]),
  domain: new Set(["list"]),
  skill: new Set(["list"]),
  rizzplays: new Set(["show"]),
}

/** Value-taking flags on read-only `rizzstructions` invocations that consume the following token. */
const RIZZSTRUCTIONS_VALUE_FLAGS = new Set([
  "--config", "--id", "--dir", "--path", "--repo", "--text", "--file", "--session", "--tail", "--log", "--surface",
])

/** Whether a `rizzstructions` CLI invocation writes or runs an unknown subcommand. */
function rizzstructionsWrites(args: string[]): boolean {
  if (args.some((arg) => HELP_FLAGS.has(arg))) return false
  const positionals: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (RIZZSTRUCTIONS_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith("-")) continue
    positionals.push(arg)
    if (positionals.length >= 2) break
  }
  const sub = positionals[0]
  if (sub === undefined) return true
  if (RIZZSTRUCTIONS_READ_SUBCOMMANDS.has(sub)) return false
  const readVerbs = RIZZSTRUCTIONS_READ_GROUP_VERBS[sub]
  if (!readVerbs) return true
  const verb = positionals[1]
  return verb === undefined || !readVerbs.has(verb)
}

/** Strictly read-only top-level subcommands of `ide-adapter`. */
const IDE_ADAPTER_READ_SUBCOMMANDS = new Set(["doctor", "version", "help"])

/** Strictly read-only `<group> <verb>` subcommands of `ide-adapter`. */
const IDE_ADAPTER_READ_GROUP_VERBS: Record<string, Set<string>> = {
  tools: new Set(["status", "list"]),
  mcp: new Set(["status", "list"]),
  hooks: new Set(["status", "list"]),
  permissions: new Set(["status", "list"]),
}

/** Value-taking flags on read-only `ide-adapter` invocations. */
const IDE_ADAPTER_VALUE_FLAGS = new Set(["--ide", "--config", "--dir", "--repo", "--home"])

/** Whether an `ide-adapter` CLI invocation writes or runs an unknown subcommand. */
function ideAdapterWrites(args: string[]): boolean {
  if (args.some((arg) => HELP_FLAGS.has(arg))) return false
  const positionals: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (IDE_ADAPTER_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith("-")) continue
    positionals.push(arg)
    if (positionals.length >= 2) break
  }
  const sub = positionals[0]
  if (sub === undefined) return true
  if (IDE_ADAPTER_READ_SUBCOMMANDS.has(sub)) return false
  const readVerbs = IDE_ADAPTER_READ_GROUP_VERBS[sub]
  if (!readVerbs) return true
  const verb = positionals[1]
  return verb === undefined || !readVerbs.has(verb)
}

/** Flags that strictly query version or help without executing or compiling code. */
const VERSION_OR_HELP_FLAGS = new Set(["--version", "-v", "-V", "--help", "-h"])

/** Well-known local dev binaries safe to probe with a sole version/help flag via `npx`. */
const NPX_VERSION_PROBE_TOOLS = new Set([
  "tsc", "mocha", "karma", "jest", "vitest", "eslint", "prettier", "biome", "oxlint",
  "babel", "rollup", "webpack", "vite", "esbuild", "tsx", "ts-node", "playwright",
])

/** Whether `tsc` does anything beyond a single version/help probe. */
function tscWrites(args: string[]): boolean {
  return !(args.length === 1 && VERSION_OR_HELP_FLAGS.has(args[0]))
}

/**
 * Whether `npx` does anything beyond `npx --version/--help` or `npx [--no-install] <known-tool> --version/--help`.
 * Rejects `-y`/`--yes`, unknown packages (which npx could download), and any extra flags or files.
 */
function npxWrites(args: string[]): boolean {
  if (args.length === 1 && VERSION_OR_HELP_FLAGS.has(args[0])) return false
  let idx = 0
  if (args[idx] === "--no-install" || args[idx] === "--no") idx += 1
  if (args.length - idx !== 2) return true
  const tool = args[idx]
  const flag = args[idx + 1]
  return !(NPX_VERSION_PROBE_TOOLS.has(tool) && VERSION_OR_HELP_FLAGS.has(flag))
}

export const COMMAND_WRITE_FORMS: Record<string, (args: string[]) => boolean> = {
  tracehound: (args) => {
    const sub = args[0]
    if (sub === undefined) return true
    if (HELP_FLAGS.has(sub)) return false
    return !TRACEHOUND_READ_SUBCOMMANDS.has(sub)
  },
  rizzstructions: rizzstructionsWrites,
  "ide-adapter": ideAdapterWrites,
  tsc: tscWrites,
  npx: npxWrites,
  find: (args) => args.some((arg) => MUTATING_FIND_FLAGS.has(arg)),
  sort: (args) =>
    args.some((arg) => arg === "--output" || arg.startsWith("--output=") || /^-[^-]*o/.test(arg)),
  "ssh-keygen": sshKeygenWrites,
  openssl: opensslWrites,
  date: (args) => args.some((arg) => arg === "-s" || arg === "--set"),
  journalctl: (args) => args.some((arg) => JOURNALCTL_WRITE_FLAGS.has(arg.split("=")[0])),
  // A bare call lists the units; a subcommand the check does not know as a read acts on them.
  systemctl: (args) => {
    const sub = systemctlSubcommand(args)
    return sub !== undefined && !SYSTEMCTL_READ_SUBCOMMANDS.has(sub)
  },
  ip: (args) =>
    args.some((arg) => ["add", "append", "change", "del", "delete", "flush", "replace", "set"].includes(arg)),
  // A package query reads; a package change writes.
  dpkg: (args) =>
    args.some((arg) => ["-i", "--install", "-r", "--remove", "-P", "--purge", "-A", "--auto-remove"].includes(arg)),
  // wotter status and check only inspect; update, serve, and unknown subcommands write.
  wotter: (args) => {
    let sub: string | undefined
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      if (arg === "--config" || arg === "-c") {
        i += 1
        continue
      }
      if (arg.startsWith("-")) continue
      sub = arg
      break
    }
    if (sub === undefined) return !args.some((arg) => HELP_FLAGS.has(arg))
    if (sub === "help") return false
    return sub !== "status" && sub !== "check"
  },
}
