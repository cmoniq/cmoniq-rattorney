#!/usr/bin/env node
import { realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { withSessionContext } from "../logging/context.js"
import { getLogger } from "../logging/logger.js"
import { loadConfig, loadFeatures } from "../charter/config.js"
import type { FeaturesConfig } from "../charter/features.js"
import { isReqcoonActive } from "../charter/reqcoon-registry.js"
import { RequestContractEngine } from "../core/engine.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { runRattorneyMcpServer } from "../adapters/mcp-server.js"
import { MCP_INITIALIZED_ENV } from "../adapters/mcp-self-reload.js"
import { sessionWorktreeNoteFor } from "../adapters/request-tool-core.js"
import { createStoreFromConfig } from "../store/factory.js"
import { MemoryStore } from "../store/memory.js"
import type { Store } from "../store/types.js"
import { WorkEngine } from "../core/work-engine.js"
import { MemoryEngine } from "../core/memory-engine.js"
import { parseArgs, reportStrayArguments, strFlag } from "./args.js"
import { asksForUsage, levelUsage, resolveLevel, tokenize, unknownFlagOf, unknownWordRefusal } from "./levels.js"
import { RATTORNEY_LEVELS, RATTORNEY_VALUE_FLAGS } from "./level-tree.js"
import { runCharterCommand } from "./charter-commands.js"
import { runCommitCommand } from "./commit-commands.js"
import { runConfigCommand } from "./config-commands.js"
import { runCommitMsgCommand, runHookCommand } from "./hook-commands.js"
import { runOfflineCommand } from "./offline-commands.js"
import { VERSION } from "./help.js"
import { printRootHelp } from "./help-compact.js"
import { runIncidentCommand } from "./incident-commands.js"
import { runLandCommand } from "./land-commands.js"
import { runLifecycleCommand } from "./lifecycle-commands.js"
import { runFeedbackCommand, runTelemetryCommand } from "./telemetry-commands.js"
import { finalizeRattorneyCliTelemetry } from "../lifecycle/telemetry.js"
import { runMemoryCommand } from "./memory-commands.js"
import { runReqflectCommand } from "./reqflect-command.js"
import { runRequestCommand } from "./request-commands.js"
import { runServeCommand } from "./serve-command.js"
import { runSkillsCommand } from "./skills-commands.js"
import { fillRattorneySkills } from "../skills/sync.js"
import { runStoreCommand } from "./store-commands.js"
import { runTaskCommand } from "./task-commands.js"
import { maybeRunWorkTokenCli } from "./task-work-mode.js"
import { runWorktreeCommand } from "./worktree-commands.js"
import { runPrimaryCommand } from "./primary-commands.js"
import { refuseDisabledFeature } from "./feature-refusal.js"
import { printResult, reportRefusal, reportWarning, causeOf } from "../logging/output.js"
import { endCallLine, endFailedCallLine, openCallLine } from "../logging/outcome-line.js"
import { failedRefusal, refusalMessage, warningMessage } from "../logging/refusal-message.js"
import { CLI_REFUSED, MCP_INIT_WARNED, MCP_WARNED, SKILLS_WARNED } from "../logging/events.js"
import { agentSessionOf } from "@cmoniq/cmoniq-ide-adapter"

/** Session the MCP server falls back to when neither the caller nor the environment names one. */
const DEFAULT_MCP_SESSION = "antigravity"

/**
 * Fill the skills of rattorney before a command runs.
 *
 * The skills of a tool follow the tool (SRQ-RZL-004): every command of rattorney fills them
 * through the rizzler. A failure of the fill is a warning and not a refusal: the command the
 * developer asked for is the work of the moment.
 */
function fillSkillsOfRattorney(): void {
  try {
    fillRattorneySkills()
  } catch (err) {
    reportWarning(
      warningMessage(
        "the skills of rattorney were not filled",
        `${causeOf(err)}\nWrite them again with: rattorney skills sync`,
      ),
      SKILLS_WARNED,
      causeOf(err),
    )
  }
}

const SANDBOX_STORE_ERROR_CODES = new Set(["ENOENT", "EACCES", "EROFS", "EPERM", "ENOTDIR"])

function formatStoreOpenRefusal(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (!code || !SANDBOX_STORE_ERROR_CODES.has(code)) return undefined
  const detail = err instanceof Error ? err.message : String(err)
  return refusalMessage({
    verdict: "REFUSED: rattorney could not open its local store directory.",
    cause: detail,
    wayOut: [
      "  1. If this command ran inside an IDE sandbox that hides ~/.config and ~/.local/state, retry outside the sandbox.",
      "  2. Or point to a writable path with XDG_STATE_HOME=<dir> or RATTORNEY_SQLITE_PATH=<file>.",
    ].join("\n"),
  })
}

function createStore(): Store {
  return createStoreFromConfig(loadConfig())
}

function resolveMcpStore(): Store {
  if (process.env.RATTORNEY_STORE === "memory") return new MemoryStore()
  return createStore()
}

export async function runCli(argv: string[], storeOverride?: Store): Promise<number> {
  return withSessionContext(
    agentSessionOf() || undefined,
    () => {
      getLogger()
      const call = openCallLine(commandNameOf(argv), "cli")
      return runCliInSession(argv, storeOverride).then(
        (code) => {
          endCallLine(call, code)
          finalizeRattorneyCliTelemetry(argv, code)
          return code
        },
        (err: unknown) => {
          endFailedCallLine(call, causeOf(err))
          throw err
        },
      )
    },
  )
}

/**
 * The name of the command of the command line: the words that led to the level.
 *
 * A word that the level tree does not know belongs to the command too: the call was made,
 * and the line of the call names what was asked for.
 */
function commandNameOf(argv: readonly string[]): string {
  const tokens = tokenize(argv, RATTORNEY_VALUE_FLAGS)
  const { path, unknownCommand } = resolveLevel(RATTORNEY_LEVELS, tokens)
  const words = unknownCommand === undefined ? path : [...path, unknownCommand]
  return words.length > 0 ? words.join(" ") : "rattorney"
}

/** The command line, inside the context of the session that runs it. */
async function runCliInSession(argv: string[], storeOverride?: Store): Promise<number> {
  if (argv[0] === "ide" && argv[1] !== "--help" && argv[1] !== "-h") {
    const { runIdeAdapterCli } = await import("@cmoniq/cmoniq-ide-adapter")
    return runIdeAdapterCli(argv.slice(1))
  }
  const tokens = tokenize(argv, RATTORNEY_VALUE_FLAGS)
  const { path, level, unknownCommand } = resolveLevel(RATTORNEY_LEVELS, tokens)
  if (unknownCommand !== undefined) {
    reportRefusal(unknownWordRefusal("rattorney", path, level, unknownCommand, "command"), CLI_REFUSED)
    return 2
  }
  if (asksForUsage(tokens)) {
    if (path.length === 0) printRootHelp(tokens)
    else printResult(levelUsage("rattorney", path, level))
    return 0
  }
  const unknownFlag = unknownFlagOf(level, tokens)
  if (unknownFlag !== undefined) {
    reportRefusal(unknownWordRefusal("rattorney", path, level, unknownFlag, "flag"), CLI_REFUSED)
    return 2
  }
  const [group, sub, ...rest] = argv
  if (!group || group === "help") {
    printRootHelp(tokens)
    return 0
  }
  if (group === "--version" || group === "-v") {
    printResult(VERSION)
    return 0
  }
  if (reportStrayArguments(group, sub, rest)) return 2

  // The skills of rattorney follow the tool: every command fills them (SRQ-RZL-004).
  // A self-reloaded MCP server already ran startup in its initial process; skip redundant disk sync.
  if (!(group === "mcp" && process.env[MCP_INITIALIZED_ENV] === "1")) {
    fillSkillsOfRattorney()
  }

  // Local-only commands that do not require the database store.
  if (group === "config") {
    return runConfigCommand(sub, rest)
  }
  if (group === "charter") {
    return runCharterCommand(sub, rest)
  }
  if (group === "skills") {
    return runSkillsCommand(sub, rest)
  }
  // The lifecycle of the tool: the install, the update, the doctor and the uninstall.
  // The word after the command is a flag of the command, so it belongs to its arguments.
  if (group === "init" || group === "update" || group === "doctor" || group === "uninstall") {
    return await runLifecycleCommand(group, sub === undefined ? rest : [sub, ...rest])
  }
  if (group === "telemetry") return runTelemetryCommand(sub, rest)
  if (group === "feedback") return await runFeedbackCommand(sub === undefined ? rest : [sub, ...rest])
  if (group === "hook" && sub === "commit-msg") {
    return runCommitMsgCommand(rest)
  }
  // The bootstrap, the creation and the listing of a worktree need no records of the tasks.
  if (group === "worktree" && (sub === "bootstrap" || sub === "create" || sub === "list")) {
    return await runWorktreeCommand(sub, rest)
  }
  // The realignment of the primary checkout needs no records either.
  if (group === "primary") {
    return await runPrimaryCommand(sub, rest)
  }

  let features: FeaturesConfig
  try {
    features = loadFeatures()
  } catch (err) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: could not load rattorney feature configuration.",
        cause: err instanceof Error ? err.message : String(err),
      }),
      CLI_REFUSED,
    )
    return 1
  }

  if (storeOverride === undefined) {
    const workModeCode = await maybeRunWorkTokenCli({
      group,
      sub,
      rest,
      argv,
      features,
      defaultMcpSession: DEFAULT_MCP_SESSION,
    })
    if (workModeCode !== undefined) return workModeCode
  }

  if (group === "mcp") {
    const { flags } = parseArgs(argv.slice(1))
    const store = storeOverride ?? resolveMcpStore()
    const session =
      strFlag(flags, "session") || process.env.RATTORNEY_SESSION_ID || DEFAULT_MCP_SESSION
    const repoRoot = strFlag(flags, "repo") || process.cwd()
    const work = new WorkEngine(store)
    const engine = new RequestContractEngine(
      store,
      work,
      isReqcoonActive(features) ? requirementProjectsFor(repoRoot) : undefined,
    )

    try {
      await store.init()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      reportWarning(warningMessage("the MCP server did not come up (init, fail-open)", message), MCP_INIT_WARNED, causeOf(err))
    }

    await runRattorneyMcpServer({
      engine,
      store,
      work,
      defaultSession: session,
      requireSession: flags["require-session"] === true,
      repoRoot,
      ensureSessionWorktree: sessionWorktreeNoteFor(repoRoot),
      features,
      warn: (message) => reportWarning(message, MCP_WARNED),
    })
    return 0
  }

  if (group === "serve") {
    return await runServeCommand(argv.slice(1), {
      ...(storeOverride ? { store: storeOverride } : {}),
      defaultSession:
        process.env.RATTORNEY_SESSION_ID || process.env.OPENCODE_SESSION_ID || DEFAULT_MCP_SESSION,
    })
  }

  if (group === "ui") {
    if (!features.tasks) return refuseDisabledFeature("ui", "tasks")
    const { runUiCommand } = await import("./ui-command.js")
    return await runUiCommand(argv.slice(1), {
      ...(storeOverride ? { store: storeOverride } : {}),
    })
  }

  if (group === "land") {
    // Probe the remote before opening the local SQLite store so sandboxed runs report the
    // remote-unreachable refusal instead of failing earlier on hidden ~/.local/state.
    try {
      return await runLandCommand(argv.slice(1), storeOverride ?? createStore)
    } catch (err) {
      const refusal = formatStoreOpenRefusal(err)
      if (refusal !== undefined) {
        reportRefusal(refusal, CLI_REFUSED, causeOf(err))
        return 1
      }
      throw err
    }
  }

  let store: Store
  try {
    store = storeOverride ?? createStore()
  } catch (err) {
    const refusal = formatStoreOpenRefusal(err)
    if (refusal !== undefined) {
      reportRefusal(refusal, CLI_REFUSED, causeOf(err))
      return 1
    }
    throw err
  }
  const work = new WorkEngine(store)
  const engine = new RequestContractEngine(
    store,
    work,
    isReqcoonActive(features) ? requirementProjectsFor(process.cwd()) : undefined,
  )

  if (group === "task") {
    if (!features.tasks) return refuseDisabledFeature("task", "tasks")
    return await runTaskCommand(sub, rest, {
      engine: work,
      store,
      session: agentSessionOf() || undefined,
    })
  }

  if (group === "incident") {
    if (!features.incidents) return refuseDisabledFeature("incident", "incidents")
    return await runIncidentCommand(sub, rest, { engine: work, store })
  }

  if (group === "memory") {
    if (!features.memories) return refuseDisabledFeature("memory", "memories")
    return await runMemoryCommand(sub, rest, { engine: new MemoryEngine(store) })
  }

  if (group === "store") {
    return await runStoreCommand(sub, { store })
  }

  // The clean of the worktrees reads the claims of the tasks; the landing reads the ledger.
  if (group === "worktree") {
    return await runWorktreeCommand(sub, rest, store)
  }

  if (group === "reqflect") {
    const command = sub ? [sub, ...rest] : []
    return await runReqflectCommand(command, { runCommand: (args) => runCli(args, store) })
  }

  if (group === "sync") {
    return await runOfflineCommand(group, undefined, argv.slice(1), store)
  }

  if (group === "conflict") {
    return await runOfflineCommand(group, sub, rest, store)
  }

  if (group === "request") {
    if (!features.requests) return refuseDisabledFeature("request", "requests")
    return await runRequestCommand(sub, rest, { engine, store })
  }

  if (group === "commit") {
    return await runCommitCommand(sub, rest, { store })
  }

  if (group === "hook") {
    return await runHookCommand(sub, rest, { store, engine })
  }

  return 2
}

async function exitAfterFlush(code: number): Promise<void> {
  await Promise.all([
    new Promise<void>((resolve) => process.stdout.write("", () => resolve())),
    new Promise<void>((resolve) => process.stderr.write("", () => resolve())),
  ])
  process.exit(code)
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href
  } catch {
    return false
  }
}

if (isDirectEntrypoint()) {
  const argv = process.argv.slice(2)
  const isMcp = argv[0] === "mcp"
  runCli(argv)
    .then(async (code) => {
      if (isMcp) process.exitCode = code
      else await exitAfterFlush(code)
    })
    .catch(async (err) => {
      reportRefusal(failedRefusal("running the command", err instanceof Error ? err.message : String(err)), CLI_REFUSED, causeOf(err))
      await exitAfterFlush(1)
    })
}
