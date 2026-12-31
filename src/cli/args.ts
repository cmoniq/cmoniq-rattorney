/**
 * The argument parser of the CLI.
 *
 * It lives in its own module because the command groups need it too: one parser means one
 * answer to "what does `--flag value` mean" across the whole CLI.
 */
import { readFileSync } from "node:fs"
import { reportRefusal } from "../logging/output.js"
import { CLI_REFUSED } from "../logging/events.js"
import { MESSAGE_VIEW_OPTIONS } from "../core/message-view.js"
import { isJsonValueCommand, splitJsonFlag } from "./json-flag.js"

/** Flags that take no value. Every other flag consumes the next argument. */
export const BOOLEAN_FLAGS = new Set([
  // The options of the messages of a session (SRQ-RAT-178).
  ...MESSAGE_VIEW_OPTIONS,
  "force",
  "short",
  "stdin",
  "local",
  "no-seed",
  "commit-msg",
  "no-commit-msg",
  "print-conclusion",
  "md",
  "ignore-room-plan",
  "batch",
  // Boolean flags that would otherwise swallow the next path as their value:
  // `approve --allow-unvalidated file.txt` would approve the whole index.
  "allow-unvalidated",
  "all",
  "staged",
  // The switches of the memory group: they stand on their own.
  "dry-run",
  "include-readme",
  "include-superseded",
  "as-json",
  // `task update --clear-chain <id>` would take the id as the value of the switch.
  "clear-chain",
  // The same for the predecessors, tags, and wake-up triggers: the switches stand on their own.
  "clear-blocked-by",
  "clear-conflicts-with",
  "clear-tags",
  "clear-wake-up",
  "clear-handoff",
  "clear",
  "ignore-handoff",
  "parallel",
  // `task show --diff <id>` would take the id as the value of the switch.
  "diff",
  // The switches of the worktree group and of the landing: they stand on their own.
  "apply",
  "finish",
  "keep-worktree",
  "no-ff-base",
  "isolated-no-hooks",
  // The switch of the maintenance of the projects: it stands on its own.
  "create",
  // The switches of the lifecycle and telemetry commands: they stand on their own.
  "yes",
  "purge",
  "require-session",
  "send",
  "no-open",
])

export interface ParsedArgs {
  flags: Record<string, string | boolean>
  multi: Record<string, string[]>
  positional: string[]
  /**
   * For each positional argument, the flag whose value comes right before it - so a refusal
   * can say `--paths a b c` was meant as one list. `undefined` after a switch or after `--`.
   */
  follows: (string | undefined)[]
}

/** Split the arguments into flags, repeatable flags and positional arguments. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {}
  const multi: Record<string, string[]> = {}
  const positional: string[] = []
  const follows: (string | undefined)[] = []
  let lastValueFlag: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--") {
      const rest = argv.slice(i + 1)
      positional.push(...rest)
      follows.push(...rest.map(() => undefined))
      break
    }
    if (arg.startsWith("--")) {
      lastValueFlag = undefined
      const eq = arg.indexOf("=")
      if (eq > 0) {
        const key = arg.slice(2, eq)
        const val = arg.slice(eq + 1)
        flags[key] = val
        ;(multi[key] ??= []).push(val)
        lastValueFlag = key
      } else {
        const key = arg.slice(2)
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true
        } else {
          const next = argv[i + 1]
          if (next !== undefined && !next.startsWith("--")) {
            flags[key] = next
            ;(multi[key] ??= []).push(next)
            lastValueFlag = key
            i++
          } else {
            flags[key] = true
          }
        }
      }
    } else {
      positional.push(arg)
      follows.push(lastValueFlag)
    }
  }
  return { flags, multi, positional, follows }
}

/**
 * The positional arguments each subcommand takes, by group - the names, in order.
 *
 * A subcommand named here takes these and no more: an extra argument is refused, never
 * dropped. `--paths a b c` used to bind `a` and lose the rest without a word, and the commit
 * that followed was refused for paths the caller believed approved. A group or subcommand
 * that is not named here is not checked: the path lists of `commit`, the query of
 * `memory search`, the body handling of `memory add`, the hooks git calls, and the groups
 * whose first argument may already be a flag (`mcp`, `serve`).
 */
const POSITIONAL_ARGUMENTS: Record<string, Record<string, readonly string[]>> = {
  request: {
    ...Object.fromEntries(
      ["prompt", "reading", "clarify", "question", "validation", "response", "status", "session", "open", "close"]
        .map((sub) => [sub, []]),
    ),
    thread: ["<id>"],
  },
  task: {
    ...Object.fromEntries(["create", "list", "ready", "export"].map((sub) => [sub, []])),
    ...Object.fromEntries(
      ["show", "history", "supersede-attempt", "delivery", "confirm-delivery", "record-merge", "claim", "renew", "release", "handoff", "update", "snooze", "plan", "verify", "rename-check", "focus-step", "note", "edit", "close"]
        .map((sub) => [sub, ["<id>"]]),
    ),
  },
  incident: { open: [], list: [], show: ["<id>"], update: ["<id>"] },
  memory: { list: [], show: ["<id>"], import: [], export: [] },
  config: { show: [], set: ["<key>", "<value>"], feature: ["<name>", "<true|false>"], migrate: [] },
  charter: { init: [], validate: [], show: [], render: [], audit: [] },
}

/** How many stray arguments a refusal lists before it counts the rest. */
const SHOWN_STRAYS = 5

/**
 * The refusal of the positional arguments a subcommand does not take, or `undefined` when
 * every argument has its place.
 */
export function strayArgumentsMessage(group: string | undefined, sub: string | undefined, argv: string[]): string | undefined {
  const names = POSITIONAL_ARGUMENTS[group ?? ""]?.[sub ?? ""]
  if (!names) return undefined
  const effectiveArgv = isJsonValueCommand(group, sub) ? argv : splitJsonFlag(argv).argv
  const { positional, follows } = parseArgs(effectiveArgv)
  if (positional.length <= names.length) return undefined
  const strays = positional.slice(names.length)
  const takes =
    names.length === 0
      ? "takes no positional arguments"
      : `takes ${names.length} positional argument${names.length === 1 ? "" : "s"} (${names.join(" ")})`
  const lines = [`ERROR: rattorney ${group} ${sub} ${takes}, but got ${strays.length} extra:`]
  for (const stray of strays.slice(0, SHOWN_STRAYS)) lines.push(`  ${stray}`)
  if (strays.length > SHOWN_STRAYS) lines.push(`  … (${strays.length - SHOWN_STRAYS} more)`)
  const flag = follows[names.length]
  lines.push(
    flag
      ? `${strays.length === 1 ? "It follows" : "The first follows"} --${flag}, which takes one value: ` +
          `join a list with commas (--${flag} a,b,c) and quote a value that holds spaces.`
      : `Give every other value to its flag (--flag value) and quote a value that holds spaces. Usage: rattorney --help`,
  )
  return lines.join("\n")
}

/** Print the refusal of stray arguments; `true` when there was one and the command must stop. */
export function reportStrayArguments(group: string | undefined, sub: string | undefined, argv: string[]): boolean {
  const message = strayArgumentsMessage(group, sub, argv)
  if (message) reportRefusal(message, CLI_REFUSED)
  return message !== undefined
}

/** The value of a flag, when it carries one. */
export function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key]
  return typeof val === "string" ? val : undefined
}

/** Whether a flag was given without a value. */
export function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true
}

/** Split a comma-separated list flag into its values. */
export function listFlag(flags: Record<string, string | boolean>, key: string): string[] {
  const raw = strFlag(flags, key)
  if (raw === undefined) return []
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/** Read stdin - empty when the command runs on a terminal. */
export function readStdin(): string {
  if (process.stdin.isTTY) return ""
  return readFileSync(0, "utf8")
}
