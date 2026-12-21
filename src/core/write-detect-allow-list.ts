/**
 * The tables that tell a command that reads from a command that writes.
 *
 * The lists name the commands of the ecosystem of the gate (rattorney, reqcoon, git) and the
 * commands that write whatever they are asked to write. Everything the tables do not name
 * stays a write: the check fails closed on what it cannot see into.
 */

export const READ_ONLY_COMMANDS = new Set([
  "cd", "ls", "cat", "head", "tail", "grep", "rg", "egrep", "fgrep", "fd", "wc", "stat",
  "file", "du", "df", "tree", "pwd", "which", "whereis", "echo", "date", "whoami", "id",
  "basename", "dirname", "realpath", "readlink", "jq", "sort", "uniq", "cut", "tr", "diff",
  "cmp", "md5sum", "sha256sum", "ps", "uptime", "uname", "hostname", "ip", "ss", "ping",
  "dig", "host", "nslookup", "getent", "true", "false",
])

export const READ_ONLY_REQCOON = new Set(["search", "show", "ontology", "list", "report", "help", "version"])

export const READ_ONLY_GIT = new Set([
  "status", "log", "show", "ls-files", "blame", "rev-parse", "describe", "shortlog",
  "cat-file", "grep", "whatchanged", "merge-base", "rev-list",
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
  "dd", "truncate", "shred", "ln", "npm", "npx", "pnpm", "yarn", "pip", "pip3", "uv",
  "apt", "apt-get", "brew", "docker", "podman", "systemctl", "service", "ssh", "scp",
  "rsync", "sftp", "curl", "wget", "python", "python3", "node", "nodejs", "bun", "deno",
  "kill", "pkill", "killall", "tar", "unzip", "zip", "gzip", "gunzip", "make", "cmake",
  "tsc", "pytest", "cargo", "go", "mvn", "gradle",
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
}

const MUTATING_FIND_FLAGS = new Set([
  "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fls", "-fprint", "-fprint0", "-fprintf",
])

export const COMMAND_WRITE_FORMS: Record<string, (args: string[]) => boolean> = {
  find: (args) => args.some((arg) => MUTATING_FIND_FLAGS.has(arg)),
  date: (args) => args.some((arg) => arg === "-s" || arg === "--set"),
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
